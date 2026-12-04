#!/usr/bin/env node
// Release staging and publication. All CLI arguments are passed without a shell;
// GitHub/SignPath credentials remain in the process environment or action inputs.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync, appendFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { buildReleaseNotes } from "./release-notes.mjs";

const SIGNING_KEYS = ["SIGNPATH_API_TOKEN", "SIGNPATH_ORGANIZATION_ID", "SIGNPATH_PROJECT_SLUG", "SIGNPATH_SIGNING_POLICY_SLUG"];
export function signingConfigured(env) {
  const present = SIGNING_KEYS.filter((key) => env[key]?.trim());
  if (present.length && present.length !== SIGNING_KEYS.length) {
    throw new Error(`Incomplete SignPath configuration: missing ${SIGNING_KEYS.filter((key) => !present.includes(key)).join(", ")}`);
  }
  return present.length === SIGNING_KEYS.length;
}

export function assetNames(version) {
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) throw new Error("Invalid release version");
  return [`WinCleaner_${version}_x64_en-US.msi`, `WinCleaner_${version}_x64-setup.exe`, `WinCleaner_${version}_x64-portable.exe`];
}

export function assertDraft(release, tag) {
  if (release && (release.tag_name !== tag || release.draft !== true)) {
    throw new Error(`Refusing to modify an already published or mismatched release: ${tag}`);
  }
}

function regularFile(path) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size === 0) throw new Error(`Missing, empty or non-regular artifact: ${path}`);
}
const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");

export function stageArtifacts(root, destination, version) {
  const names = assetNames(version);
  const sources = [join(root, "bundle/msi", names[0]), join(root, "bundle/nsis", names[1]), join(root, "wincleaner.exe")];
  sources.forEach(regularFile); // Check every input before copying any of them.
  mkdirSync(destination, { recursive: true });
  sources.forEach((source, index) => copyFileSync(source, join(destination, names[index])));
}

export function stageSignedInstallers(source, destination, version) {
  const expected = assetNames(version).slice(0, 2);
  const files = [];
  function visit(directory) {
    for (const name of readdirSync(directory)) {
      const path = join(directory, name);
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) throw new Error(`Refusing a link in signed artifacts: ${name}`);
      if (stat.isDirectory()) visit(path);
      else if (/\.(msi|exe)$/i.test(name)) files.push(path);
    }
  }
  visit(source);
  if (files.length !== 2 || expected.some((name) => files.filter((path) => basename(path) === name).length !== 1)) {
    throw new Error("SignPath must return exactly the expected MSI and NSIS installers");
  }
  files.forEach(regularFile);
  files.forEach((path) => copyFileSync(path, join(destination, basename(path))));
}

export function writeChecksums(directory, version) {
  const names = assetNames(version);
  names.forEach((name) => regularFile(join(directory, name)));
  writeFileSync(join(directory, "SHA256SUMS.txt"), names.map((name) => `${sha256(join(directory, name))}  ${name}\n`).join(""));
}

export function verifyAssets(directory, version, expectedDirectory = directory) {
  const names = [...assetNames(version), "SHA256SUMS.txt"].sort();
  const actual = readdirSync(directory).sort();
  if (JSON.stringify(names) !== JSON.stringify(actual)) throw new Error("Release must contain exactly the three binaries and SHA256SUMS.txt");
  for (const name of names) {
    regularFile(join(directory, name));
    if (sha256(join(directory, name)) !== sha256(join(expectedDirectory, name))) throw new Error(`Release artifact hash mismatch: ${name}`);
  }
  const expectedSums = assetNames(version).map((name) => `${sha256(join(directory, name))}  ${name}\n`).join("");
  if (readFileSync(join(directory, "SHA256SUMS.txt"), "utf8") !== expectedSums) throw new Error("Release checksum manifest does not match the binaries");
}

function gh(...args) {
  return execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

/// The release carrying `tag`, draft or published, or null when there is none.
/// `releases/tags/{tag}` only returns a published release: the draft this
/// helper creates would read as missing, and a rerun would create a second
/// one. The listing includes drafts for a token with push access (the publish
/// job); a read-only token still sees every published release, which is what
/// the preflight refuses. Any failure throws: an authentication or network
/// error must never be mistaken for permission to create a release.
export function readRelease(repository, tag, run = gh) {
  let output;
  try {
    output = run("api", "--paginate", "--slurp", `repos/${repository}/releases?per_page=100`);
  } catch (error) {
    throw new Error("Could not inspect the GitHub releases", { cause: error });
  }
  let pages;
  try {
    pages = JSON.parse(output);
  } catch {
    throw new Error("Unexpected GitHub releases response");
  }
  if (!Array.isArray(pages) || !pages.every(Array.isArray)) throw new Error("Unexpected GitHub releases response");
  const matches = pages.flat().filter((release) => release?.tag_name === tag);
  if (matches.length > 1) throw new Error(`Several releases carry ${tag}: remove the extra drafts by hand`);
  return matches[0] ?? null;
}

/// Releases are cut from main: a tag on a commit main does not contain is
/// refused before anything is built. Reads `refs/remotes/origin/main`, which
/// the release checkout fetches (`fetch-depth: 0`).
export function assertOnMain(run = git) {
  try {
    run("merge-base", "--is-ancestor", "HEAD", "refs/remotes/origin/main");
  } catch (error) {
    // `--is-ancestor` exits 1 for "no"; anything else is a failure to tell.
    if (error?.status === 1) throw new Error("The tagged commit is not on main");
    throw new Error("Could not check that the tagged commit is on main", { cause: error });
  }
}

/// Waits between lookups of a draft that should exist: about 30 seconds in all.
export const LISTING_DELAYS_MS = [1000, 2000, 4000, 8000, 15000];

function pause(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/// The draft this run created or resumed. The release listing lags behind a
/// create by a few seconds (the first v0.11.0 run created its draft, listed
/// the releases two seconds later and did not find it), so a missing draft is
/// looked up again before it is declared gone. A published or mismatched
/// release still throws at once, before any mutation.
export function readExpectedDraft(read, tag, wait = pause, delays = LISTING_DELAYS_MS) {
  for (const delay of [0, ...delays]) {
    if (delay) wait(delay);
    const release = read();
    if (release) {
      assertDraft(release, tag);
      return release;
    }
  }
  throw new Error("Release draft disappeared");
}

export function publishRelease({ repository, tag, version, directory, notesFile, run = gh, getRelease = readRelease, downloadDirectory, wait = pause }) {
  verifyAssets(directory, version);
  let release = getRelease(repository, tag, run);
  assertDraft(release, tag);
  if (!release) {
    run("release", "create", tag, "--repo", repository, "--draft", "--verify-tag", "--title", `WinCleaner ${tag}`, "--notes-file", notesFile, ...(version.includes("-") ? ["--prerelease"] : []));
  }
  const draft = () => readExpectedDraft(() => getRelease(repository, tag, run), tag, wait);
  for (const name of [...assetNames(version), "SHA256SUMS.txt"]) {
    release = draft();
    run("release", "upload", tag, join(directory, name), "--repo", repository, "--clobber");
  }
  release = draft();
  run("release", "edit", tag, "--repo", repository, "--notes-file", notesFile);
  const downloaded = downloadDirectory ?? mkdtempSync(join(tmpdir(), "wincleaner-release-"));
  run("release", "download", tag, "--repo", repository, "--dir", downloaded);
  verifyAssets(downloaded, version, directory);
  // Publication is deliberately the final mutation, after a fresh draft check
  // and downloading every uploaded byte to verify it against the local build.
  release = draft();
  const expected = [...assetNames(version), "SHA256SUMS.txt"].sort();
  if (JSON.stringify(release.assets.map((asset) => asset.name).sort()) !== JSON.stringify(expected) || release.assets.some((asset) => asset.state !== "uploaded" || asset.size <= 0)) {
    throw new Error("GitHub release assets are incomplete or unexpected");
  }
  run("release", "edit", tag, "--repo", repository, `--prerelease=${version.includes("-")}`, "--draft=false", `--latest=${!version.includes("-")}`);
}

function main() {
  const command = process.argv[2];
  if (command === "check-signing") {
    const configured = signingConfigured(process.env);
    if (!process.env.GITHUB_OUTPUT) throw new Error("Missing GITHUB_OUTPUT");
    appendFileSync(process.env.GITHUB_OUTPUT, `configured=${configured}\n`);
    return;
  }
  const version = JSON.parse(readFileSync("package.json", "utf8")).version;
  assetNames(version);
  const directory = resolve(process.env.RELEASE_DIR ?? "release-artifacts");
  if (command === "stage") return stageArtifacts("src-tauri/target/release", directory, version);
  if (command === "stage-signed") return stageSignedInstallers("signed-installers", directory, version);
  if (command === "checksums") return writeChecksums(directory, version);
  if (command === "verify") return verifyAssets(directory, version);
  if (command === "preflight" || command === "publish") {
    const repository = process.env.GITHUB_REPOSITORY;
    const tag = process.env.GITHUB_REF_NAME;
    if (!/^[\w.-]+\/[\w.-]+$/.test(repository ?? "")) throw new Error("Invalid GITHUB_REPOSITORY");
    if (tag !== `v${version}`) throw new Error("Tag does not match package version");
    const head = git("rev-parse", "HEAD").trim();
    if (head !== process.env.GITHUB_SHA) throw new Error("Checkout does not match the tagged commit");
    if (command === "preflight") {
      assertOnMain();
      return assertDraft(readRelease(repository, tag), tag);
    }
    const notesFile = resolve("release-notes.md");
    writeFileSync(notesFile, buildReleaseNotes(readFileSync("CHANGELOG.md", "utf8"), version, process.env.SIGNED_INSTALLERS === "true"));
    return publishRelease({ repository, tag, version, directory, notesFile });
  }
  throw new Error("Usage: release-assets.mjs <check-signing|preflight|stage|stage-signed|checksums|verify|publish>");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main(); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
