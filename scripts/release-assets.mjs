#!/usr/bin/env node
// Release staging and publication. All CLI arguments are passed without a shell;
// GitHub/SignPath credentials remain in the process environment or action inputs.
import { createHash, createPublicKey, verify as verifyEd25519 } from "node:crypto";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync, appendFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildReleaseNotes } from "./release-notes.mjs";
import { extractSection } from "./extract-whats-new.mjs";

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

/// The in-app updater's files: one minisign signature per installer, and the
/// manifest the application reads from `releases/latest/download/latest.json`.
export function updaterNames(version) {
  const [msi, nsis] = assetNames(version);
  return [`${nsis}.sig`, `${msi}.sig`, "latest.json"];
}

/// Everything a release carries: the three binaries and their checksums, plus
/// the updater files when the updater key is configured. All three updater
/// files or none: a manifest without its signatures, or the reverse, is a
/// broken release.
export function releaseNames(directory, version) {
  const base = [...assetNames(version), "SHA256SUMS.txt"];
  const updater = updaterNames(version);
  const present = updater.filter((name) => existsSync(join(directory, name)));
  if (present.length && present.length !== updater.length) throw new Error("Release must carry all three updater files or none");
  return [...base, ...(present.length ? updater : [])].sort();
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
  const names = releaseNames(expectedDirectory, version);
  const actual = readdirSync(directory).sort();
  if (JSON.stringify(names) !== JSON.stringify(actual)) throw new Error("Release must contain exactly the three binaries, SHA256SUMS.txt and, when configured, the three updater files");
  for (const name of names) {
    regularFile(join(directory, name));
    if (sha256(join(directory, name)) !== sha256(join(expectedDirectory, name))) throw new Error(`Release artifact hash mismatch: ${name}`);
  }
  const expectedSums = assetNames(version).map((name) => `${sha256(join(directory, name))}  ${name}\n`).join("");
  if (readFileSync(join(directory, "SHA256SUMS.txt"), "utf8") !== expectedSums) throw new Error("Release checksum manifest does not match the binaries");
}

// ---------------------------------------------------------------------------
// In-app updater (docs/design-updater.md). The installers are signed with the
// Tauri CLI's minisign key after Authenticode signing, so the signature covers
// the exact bytes published, and `latest.json` names them. The key is read by
// the Tauri CLI from TAURI_SIGNING_PRIVATE_KEY(_PASSWORD) in its own process
// environment; nothing here prints or stores it.
// ---------------------------------------------------------------------------

const UPDATER_KEYS = ["TAURI_SIGNING_PRIVATE_KEY", "TAURI_SIGNING_PRIVATE_KEY_PASSWORD"];

/// No key means a release without in-app updates, as before; a password
/// without its key is a mistake worth stopping for. A key without a password
/// is allowed: the Tauri CLI then reads it as unencrypted.
export function updaterConfigured(env) {
  const [key, password] = UPDATER_KEYS.map((name) => Boolean(env[name]?.trim()));
  if (password && !key) throw new Error("Incomplete updater configuration: missing TAURI_SIGNING_PRIVATE_KEY");
  return key;
}

/// The public key the shipped application verifies updates with.
export function updaterPublicKey(tauriConf) {
  const pubkey = tauriConf?.plugins?.updater?.pubkey;
  if (typeof pubkey !== "string" || !pubkey.trim()) throw new Error("tauri.conf.json has no updater public key (plugins.updater.pubkey)");
  return pubkey.trim();
}

/// Tauri stores a minisign key or signature as base64 of the minisign text
/// file. Returns its lines.
function minisignLines(base64, what) {
  const text = Buffer.from(base64.trim(), "base64").toString("utf8");
  const lines = text.split(/\r?\n/);
  if (!lines[0]?.startsWith("untrusted comment:")) throw new Error(`Malformed updater ${what}`);
  return lines;
}

/// Verifies a Tauri updater signature the way `tauri-plugin-updater` does
/// (minisign: Ed25519 over the BLAKE2b-512 hash of the file, then over the
/// signature and its trusted comment) and returns the trusted comment. Used
/// to prove, before publishing, that the repository secret matches the public
/// key compiled into the application and signed these exact bytes.
export function verifyMinisign(pubkeyBase64, signatureBase64, data) {
  const key = Buffer.from(minisignLines(pubkeyBase64, "public key")[1] ?? "", "base64");
  if (key.length !== 42 || key.subarray(0, 2).toString("latin1") !== "Ed") throw new Error("Malformed updater public key");
  const publicKey = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: key.subarray(10).toString("base64url") }, format: "jwk" });

  const lines = minisignLines(signatureBase64, "signature");
  const signature = Buffer.from(lines[1] ?? "", "base64");
  if (signature.length !== 74) throw new Error("Malformed updater signature");
  if (!signature.subarray(2, 10).equals(key.subarray(2, 10))) throw new Error("Updater signature made with another key than tauri.conf.json's");
  const algorithm = signature.subarray(0, 2).toString("latin1");
  if (algorithm !== "ED" && algorithm !== "Ed") throw new Error("Unknown updater signature algorithm");
  const signed = algorithm === "ED" ? createHash("blake2b512").update(data).digest() : data;
  if (!verifyEd25519(null, signed, publicKey, signature.subarray(10))) throw new Error("Updater signature does not match the file");

  const prefix = "trusted comment: ";
  if (!lines[2]?.startsWith(prefix)) throw new Error("Malformed updater signature");
  const trusted = lines[2].slice(prefix.length);
  const global = Buffer.from(lines[3] ?? "", "base64");
  if (global.length !== 64 || !verifyEd25519(null, Buffer.concat([signature.subarray(10), Buffer.from(trusted, "utf8")]), publicKey, global)) {
    throw new Error("Updater signature's trusted comment was altered");
  }
  return trusted;
}

/// Where each installer is downloaded from: the release's own asset URL, not
/// the REST API's asset endpoint, which counts against the 60 requests/hour
/// unauthenticated limit.
export function updaterManifest({ repository, version, notes, pubDate, signatures }) {
  const [msi, nsis] = assetNames(version);
  const url = (name) => `https://github.com/${repository}/releases/download/v${version}/${name}`;
  return {
    version,
    notes,
    pub_date: pubDate,
    platforms: {
      "windows-x86_64-nsis": { signature: signatures.nsis, url: url(nsis) },
      "windows-x86_64-msi": { signature: signatures.msi, url: url(msi) },
    },
  };
}

/// Checks the updater files against the installers and the public key: the
/// manifest announces this version, points at this release's installers, and
/// carries the very signatures beside them, each valid for the installer's
/// bytes and bound to this version (`requireSignedVersion`). There is
/// deliberately no `windows-x86_64` entry: a copy that is neither NSIS- nor
/// MSI-installed (the portable executable) must find nothing to install.
export function verifyUpdater(directory, version, repository, pubkey) {
  const [msi, nsis] = assetNames(version);
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(join(directory, "latest.json"), "utf8"));
  } catch {
    throw new Error("latest.json is not valid JSON");
  }
  if (manifest.version !== version) throw new Error("latest.json announces another version");
  if (JSON.stringify(Object.keys(manifest.platforms ?? {}).sort()) !== JSON.stringify(["windows-x86_64-msi", "windows-x86_64-nsis"])) {
    throw new Error("latest.json must list exactly the NSIS and MSI installers");
  }
  for (const [platform, name] of [["windows-x86_64-nsis", nsis], ["windows-x86_64-msi", msi]]) {
    const entry = manifest.platforms[platform];
    const signature = readFileSync(join(directory, `${name}.sig`), "utf8");
    if (entry.url !== `https://github.com/${repository}/releases/download/v${version}/${name}`) throw new Error(`latest.json points ${platform} elsewhere`);
    if (entry.signature !== signature) throw new Error(`latest.json carries another signature for ${platform}`);
    const trusted = verifyMinisign(pubkey, signature, readFileSync(join(directory, name)));
    if (!trusted.split("\t").includes(`version:${version}`)) throw new Error(`The ${platform} signature is not bound to version ${version}`);
  }
}

/// The installed `@tauri-apps/cli`, run directly: no shell, no `npx` lookup.
function tauriCli(...args) {
  const cli = join(dirname(fileURLToPath(import.meta.url)), "..", "node_modules", "@tauri-apps", "cli", "tauri.js");
  return execFileSync(process.execPath, [cli, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

/// Signs both installers with the updater key and writes `latest.json`. The
/// notes are the version's CHANGELOG section; the application shows the
/// release body from GitHub, so they only matter to other readers.
export function signUpdater({ directory, version, repository, pubkey, changelog, now = new Date(), sign = tauriCli }) {
  verifyAssets(directory, version);
  const [msi, nsis] = assetNames(version);
  for (const name of [nsis, msi]) sign("signer", "sign", "--app-version", version, join(directory, name));
  const signatures = {
    nsis: readFileSync(join(directory, `${nsis}.sig`), "utf8"),
    msi: readFileSync(join(directory, `${msi}.sig`), "utf8"),
  };
  const manifest = updaterManifest({ repository, version, notes: extractSection(changelog, version).body, pubDate: now.toISOString(), signatures });
  writeFileSync(join(directory, "latest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  verifyUpdater(directory, version, repository, pubkey);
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
export function assertOnMain(run = git, commit = "HEAD") {
  try {
    run("merge-base", "--is-ancestor", commit, "refs/remotes/origin/main");
  } catch (error) {
    // `--is-ancestor` exits 1 for "no"; anything else is a failure to tell.
    if (error?.status === 1) throw new Error("The tagged commit is not on main");
    throw new Error("Could not check that the tagged commit is on main", { cause: error });
  }
}

/// The commit `tag` points to in the local clone, through an annotated tag
/// object if there is one, or null when the clone has no such tag.
export function tagCommit(tag, run = git) {
  try {
    return run("rev-parse", "--quiet", "--verify", `refs/tags/${tag}^{commit}`).trim();
  } catch (error) {
    // `--quiet --verify` exits 1, silently, for a missing ref.
    if (error?.status === 1) return null;
    throw new Error(`Could not read the tag ${tag}`, { cause: error });
  }
}

/// The release runs on the commit its tag names, never on another one: the
/// release request passes the tag and the commit separately.
export function assertTagAt(tag, commit, run = git) {
  if (tagCommit(tag, run) !== commit) throw new Error(`The tag ${tag} does not point to the commit being released`);
}

/// A release request (`.github/workflows/release-request.yml`) names a version
/// and the exact commit that carries it. The commit must be on main and its
/// package.json must hold that version. The tag is then created, or, when a
/// failed release is being retried, must already point to that same commit.
/// Runs from main's checkout: nothing from the requested commit is executed.
export function planTag({ version, sha, run = git }) {
  assetNames(version);
  if (!/^[0-9a-f]{40}$/.test(sha ?? "")) throw new Error("Invalid release commit: give the full 40-character SHA");
  assertOnMain(run, sha);
  let carried;
  try {
    carried = JSON.parse(run("show", `${sha}:package.json`)).version;
  } catch (error) {
    throw new Error("Could not read package.json at the release commit", { cause: error });
  }
  if (carried !== version) throw new Error(`The release commit carries version ${carried}, not ${version}`);
  const tag = `v${version}`;
  const existing = tagCommit(tag, run);
  if (existing && existing !== sha) throw new Error(`The tag ${tag} already points to another commit`);
  return { tag, create: !existing };
}

/// An annotated tag, like the ones cut by hand. Creating the ref fails if the
/// tag appeared meanwhile, so two requests can never both create it.
export function createTag({ repository, tag, sha, message, run = gh }) {
  let object;
  try {
    object = JSON.parse(run("api", "-X", "POST", `repos/${repository}/git/tags`, "-f", `tag=${tag}`, "-f", `message=${message}`, "-f", `object=${sha}`, "-f", "type=commit")).sha;
  } catch (error) {
    throw new Error(`Could not create the tag object for ${tag}`, { cause: error });
  }
  if (!/^[0-9a-f]{40}$/.test(object ?? "")) throw new Error("Unexpected GitHub tag response");
  try {
    run("api", "-X", "POST", `repos/${repository}/git/refs`, "-f", `ref=refs/tags/${tag}`, "-f", `sha=${object}`);
  } catch (error) {
    throw new Error(`Could not create the tag ${tag}`, { cause: error });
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
  const names = releaseNames(directory, version);
  for (const name of names) {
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
  if (JSON.stringify(release.assets.map((asset) => asset.name).sort()) !== JSON.stringify(names) || release.assets.some((asset) => asset.state !== "uploaded" || asset.size <= 0)) {
    throw new Error("GitHub release assets are incomplete or unexpected");
  }
  run("release", "edit", tag, "--repo", repository, `--prerelease=${version.includes("-")}`, "--draft=false", `--latest=${!version.includes("-")}`);
}

function main() {
  const command = process.argv[2];
  if (command === "check-signing" || command === "check-updater") {
    const configured = command === "check-signing" ? signingConfigured(process.env) : updaterConfigured(process.env);
    if (command === "check-updater") {
      // Fail before the key is ever used if the application could not verify
      // what it signs.
      if (configured) updaterPublicKey(JSON.parse(readFileSync("src-tauri/tauri.conf.json", "utf8")));
      else console.log("::warning::No updater key configured: this release will not offer an in-app update (docs/releasing.md)");
    }
    if (!process.env.GITHUB_OUTPUT) throw new Error("Missing GITHUB_OUTPUT");
    appendFileSync(process.env.GITHUB_OUTPUT, `configured=${configured}\n`);
    return;
  }
  if (command === "tag") {
    const repository = process.env.GITHUB_REPOSITORY;
    if (!/^[\w.-]+\/[\w.-]+$/.test(repository ?? "")) throw new Error("Invalid GITHUB_REPOSITORY");
    const sha = process.env.RELEASE_SHA;
    const { tag, create } = planTag({ version: process.env.RELEASE_VERSION, sha });
    if (create) {
      createTag({ repository, tag, sha, message: `${tag}\n\nRequested by ${process.env.GITHUB_ACTOR} through ${process.env.GITHUB_EVENT_NAME}.` });
      console.log(`Created ${tag} on ${sha}`);
    } else {
      console.log(`::notice::${tag} already points to ${sha}: retrying that release`);
    }
    if (!process.env.GITHUB_OUTPUT) throw new Error("Missing GITHUB_OUTPUT");
    appendFileSync(process.env.GITHUB_OUTPUT, `tag=${tag}\nsha=${sha}\n`);
    return;
  }
  const version = JSON.parse(readFileSync("package.json", "utf8")).version;
  assetNames(version);
  const directory = resolve(process.env.RELEASE_DIR ?? "release-artifacts");
  if (command === "stage") return stageArtifacts("src-tauri/target/release", directory, version);
  if (command === "stage-signed") return stageSignedInstallers("signed-installers", directory, version);
  if (command === "checksums") return writeChecksums(directory, version);
  const repository = process.env.GITHUB_REPOSITORY;
  const checkRepository = () => {
    if (!/^[\w.-]+\/[\w.-]+$/.test(repository ?? "")) throw new Error("Invalid GITHUB_REPOSITORY");
  };
  const pubkey = () => updaterPublicKey(JSON.parse(readFileSync("src-tauri/tauri.conf.json", "utf8")));
  /// The asset set, and the updater files whenever they are there. When the
  /// updater job reported a key, they must be there.
  const verifyRelease = () => {
    verifyAssets(directory, version);
    const withUpdater = releaseNames(directory, version).includes("latest.json");
    if (process.env.UPDATER_CONFIGURED === "true" && !withUpdater) throw new Error("The updater key is configured but the updater files are missing");
    if (withUpdater) {
      checkRepository();
      verifyUpdater(directory, version, repository, pubkey());
    }
  };
  if (command === "verify") return verifyRelease();
  if (command === "sign-updater") {
    checkRepository();
    if (!updaterConfigured(process.env)) throw new Error("No updater key to sign with");
    return signUpdater({ directory, version, repository, pubkey: pubkey(), changelog: readFileSync("CHANGELOG.md", "utf8") });
  }
  if (command === "preflight" || command === "publish") {
    // Set by release.yml from the pushed tag, or from the release request.
    const tag = process.env.RELEASE_TAG;
    checkRepository();
    if (tag !== `v${version}`) throw new Error("Tag does not match package version");
    const head = git("rev-parse", "HEAD").trim();
    if (head !== process.env.RELEASE_SHA) throw new Error("Checkout does not match the tagged commit");
    if (command === "preflight") {
      assertTagAt(tag, head);
      assertOnMain();
      return assertDraft(readRelease(repository, tag), tag);
    }
    verifyRelease();
    const notesFile = resolve("release-notes.md");
    writeFileSync(notesFile, buildReleaseNotes(readFileSync("CHANGELOG.md", "utf8"), version, process.env.SIGNED_INSTALLERS === "true"));
    return publishRelease({ repository, tag, version, directory, notesFile });
  }
  throw new Error("Usage: release-assets.mjs <check-signing|check-updater|tag|preflight|stage|stage-signed|checksums|sign-updater|verify|publish>");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main(); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
