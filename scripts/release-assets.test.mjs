// @vitest-environment node
import { afterEach, describe, expect, it } from "vitest";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { LISTING_DELAYS_MS, assetNames, assertDraft, assertOnMain, assertTagAt, createTag, planTag, publishRelease, readExpectedDraft, readRelease, releaseNames, signUpdater, signingConfigured, stageArtifacts, stageSignedInstallers, tagCommit, updaterConfigured, updaterNames, updaterPublicKey, verifyAssets, verifyMinisign, verifyUpdater, writeChecksums } from "./release-assets.mjs";

const version = "1.2.3";
const tag = `v${version}`;
const directories = [];
function temporaryDirectory() {
  const directory = mkdtempSync(join(tmpdir(), "wincleaner-release-test-"));
  directories.push(directory);
  return directory;
}
afterEach(() => directories.splice(0).forEach((directory) => rmSync(directory, { recursive: true, force: true })));
function fixtures() {
  const directory = temporaryDirectory();
  for (const name of assetNames(version)) writeFileSync(join(directory, name), `binary fixture ${name}`);
  writeChecksums(directory, version);
  return directory;
}

describe("release preflight", () => {
  it("allows no signing secrets or all four, and refuses every partial configuration without printing values", () => {
    const keys = ["SIGNPATH_API_TOKEN", "SIGNPATH_ORGANIZATION_ID", "SIGNPATH_PROJECT_SLUG", "SIGNPATH_SIGNING_POLICY_SLUG"];
    for (let mask = 0; mask < 16; mask++) {
      const env = Object.fromEntries(keys.filter((_, index) => mask & (1 << index)).map((key) => [key, "secret-with-$(code)-and-'quotes'"]));
      if (mask === 0 || mask === 15) expect(signingConfigured(env)).toBe(mask === 15);
      else {
        expect(() => signingConfigured(env)).toThrow(/Incomplete SignPath configuration/);
        try { signingConfigured(env); } catch (error) { expect(error.message).not.toContain("secret-with"); }
      }
    }
  });

  it("does not treat missing or malformed release state as a published draft", () => {
    expect(() => assertDraft(null, tag)).not.toThrow();
    expect(() => assertDraft({ draft: true, tag_name: tag }, tag)).not.toThrow();
    for (const release of [{ draft: false, tag_name: tag }, { tag_name: tag }, { draft: true, tag_name: "v9.9.9" }]) {
      expect(() => assertDraft(release, tag)).toThrow(/Refusing to modify/);
    }
  });

  it("finds a draft or published release in the paginated listing, and reports none as null", () => {
    const draft = { draft: true, tag_name: tag };
    const listing = (pages) => () => JSON.stringify(pages);
    expect(readRelease("owner/repo", tag, listing([[{ draft: false, tag_name: "v1.0.0" }], [draft]]))).toEqual(draft);
    expect(readRelease("owner/repo", tag, listing([[{ draft: false, tag_name: "v1.0.0" }]]))).toBeNull();
    expect(readRelease("owner/repo", tag, listing([[]]))).toBeNull();
    let args;
    readRelease("owner/repo", tag, (...call) => { args = call; return "[[]]"; });
    expect(args).toEqual(["api", "--paginate", "--slurp", "repos/owner/repo/releases?per_page=100"]);
  });

  it("never reads a failure, an odd answer or a duplicate tag as permission to create a release", () => {
    expect(() => readRelease("owner/repo", tag, () => { throw { stdout: "HTTP/2.0 401 Unauthorized\n\n{}" }; })).toThrow(/Could not inspect/);
    expect(() => readRelease("owner/repo", tag, () => { throw new Error("network error"); })).toThrow(/Could not inspect/);
    expect(() => readRelease("owner/repo", tag, () => "not json")).toThrow(/Unexpected/);
    expect(() => readRelease("owner/repo", tag, () => JSON.stringify({ message: "Not Found" }))).toThrow(/Unexpected/);
    const twice = JSON.stringify([[{ draft: true, tag_name: tag }, { draft: true, tag_name: tag }]]);
    expect(() => readRelease("owner/repo", tag, () => twice)).toThrow(/Several releases/);
  });

  it("refuses a tagged commit that main does not contain", () => {
    expect(() => assertOnMain(() => "")).not.toThrow();
    let args;
    assertOnMain((...call) => { args = call; return ""; });
    expect(args).toEqual(["merge-base", "--is-ancestor", "HEAD", "refs/remotes/origin/main"]);
    expect(() => assertOnMain(() => { throw Object.assign(new Error("exit 1"), { status: 1 }); })).toThrow(/not on main/);
    expect(() => assertOnMain(() => { throw Object.assign(new Error("bad ref"), { status: 128 }); })).toThrow(/Could not check/);
  });

  it("releases only the commit its tag points to", () => {
    const commit = "a".repeat(40);
    let args;
    expect(tagCommit(tag, (...call) => { args = call; return `${commit}\n`; })).toBe(commit);
    expect(args).toEqual(["rev-parse", "--quiet", "--verify", `refs/tags/${tag}^{commit}`]);
    expect(tagCommit(tag, () => { throw Object.assign(new Error("exit 1"), { status: 1 }); })).toBeNull();
    expect(() => tagCommit(tag, () => { throw Object.assign(new Error("not a repository"), { status: 128 }); })).toThrow(/Could not read the tag/);
    expect(() => assertTagAt(tag, commit, () => commit)).not.toThrow();
    expect(() => assertTagAt(tag, commit, () => "b".repeat(40))).toThrow(/does not point to the commit/);
    expect(() => assertTagAt(tag, commit, () => { throw Object.assign(new Error("exit 1"), { status: 1 }); })).toThrow(/does not point to the commit/);
  });
});

describe("release request", () => {
  const sha = "c".repeat(40);
  /// A fake git: `onMain`, the version package.json carries at the commit,
  /// and the commit the tag points to (null for none). Records every call.
  function fakeGit({ onMain = true, carried = version, tagged = null } = {}) {
    const calls = [];
    const run = (...args) => {
      calls.push(args);
      if (args[0] === "merge-base") {
        if (!onMain) throw Object.assign(new Error("exit 1"), { status: 1 });
        return "";
      }
      if (args[0] === "show") return JSON.stringify({ version: carried });
      if (args[0] === "rev-parse") {
        if (!tagged) throw Object.assign(new Error("exit 1"), { status: 1 });
        return `${tagged}\n`;
      }
      throw new Error(`unexpected git ${args.join(" ")}`);
    };
    return { run, calls };
  }

  it("tags a commit on main that carries the requested version, reading it without checking it out", () => {
    const git = fakeGit();
    expect(planTag({ version, sha, run: git.run })).toEqual({ tag, create: true });
    expect(git.calls).toEqual([
      ["merge-base", "--is-ancestor", sha, "refs/remotes/origin/main"],
      ["show", `${sha}:package.json`],
      ["rev-parse", "--quiet", "--verify", `refs/tags/${tag}^{commit}`],
    ]);
  });

  it("resumes a failed release whose tag already points to that commit", () => {
    expect(planTag({ version, sha, run: fakeGit({ tagged: sha }).run })).toEqual({ tag, create: false });
  });

  it("refuses malformed requests before running git", () => {
    for (const request of [
      { version: "1.2", sha },
      { version: "v1.2.3", sha },
      { version: "1.2.3; rm -rf /", sha },
      { version: undefined, sha },
      { version, sha: "c".repeat(39) },
      { version, sha: "C".repeat(40) },
      { version, sha: `${"c".repeat(40)}\nmain` },
      { version, sha: "main" },
      { version, sha: undefined },
    ]) {
      const git = fakeGit();
      expect(() => planTag({ ...request, run: git.run })).toThrow(/Invalid release/);
      expect(git.calls).toEqual([]);
    }
  });

  it("refuses a commit off main, another version, an unreadable package.json and a tag elsewhere", () => {
    expect(() => planTag({ version, sha, run: fakeGit({ onMain: false }).run })).toThrow(/not on main/);
    expect(() => planTag({ version, sha, run: fakeGit({ carried: "1.2.2" }).run })).toThrow(/carries version 1.2.2, not 1.2.3/);
    const unreadable = (...args) => {
      if (args[0] === "show") throw Object.assign(new Error("bad object"), { status: 128 });
      return "";
    };
    expect(() => planTag({ version, sha, run: unreadable })).toThrow(/Could not read package.json/);
    const git = fakeGit({ tagged: "d".repeat(40) });
    expect(() => planTag({ version, sha, run: git.run })).toThrow(/already points to another commit/);
  });

  it("creates an annotated tag object, then the ref pointing to it", () => {
    const object = "e".repeat(40);
    const calls = [];
    createTag({ repository: "owner/repo", tag, sha, message: "v1.2.3\n\nRequested", run: (...args) => {
      calls.push(args);
      return args[3].endsWith("/git/tags") ? JSON.stringify({ sha: object }) : "{}";
    } });
    expect(calls).toEqual([
      ["api", "-X", "POST", "repos/owner/repo/git/tags", "-f", `tag=${tag}`, "-f", "message=v1.2.3\n\nRequested", "-f", `object=${sha}`, "-f", "type=commit"],
      ["api", "-X", "POST", "repos/owner/repo/git/refs", "-f", `ref=refs/tags/${tag}`, "-f", `sha=${object}`],
    ]);
  });

  it("stops when GitHub refuses either step or answers oddly", () => {
    const request = { repository: "owner/repo", tag, sha, message: tag };
    expect(() => createTag({ ...request, run: () => { throw new Error("HTTP 403"); } })).toThrow(/Could not create the tag object/);
    expect(() => createTag({ ...request, run: () => "{}" })).toThrow(/Unexpected GitHub tag response/);
    let refs = 0;
    const refused = (...args) => {
      if (args[3].endsWith("/git/tags")) return JSON.stringify({ sha: "e".repeat(40) });
      refs++;
      throw new Error("HTTP 422 Reference already exists");
    };
    expect(() => createTag({ ...request, run: refused })).toThrow(`Could not create the tag ${tag}`);
    expect(refs).toBe(1);
  });
});

describe("release artifacts", () => {
  it("requires MSI, NSIS and portable build outputs before staging", () => {
    const source = temporaryDirectory();
    const destination = join(temporaryDirectory(), "stage");
    const names = assetNames(version);
    mkdirSync(join(source, "bundle/msi"), { recursive: true });
    mkdirSync(join(source, "bundle/nsis"), { recursive: true });
    writeFileSync(join(source, "bundle/msi", names[0]), "msi");
    writeFileSync(join(source, "bundle/nsis", names[1]), "nsis");
    expect(() => stageArtifacts(source, destination, version)).toThrow();
    writeFileSync(join(source, "wincleaner.exe"), "");
    expect(() => stageArtifacts(source, destination, version)).toThrow(/empty/);
    writeFileSync(join(source, "wincleaner.exe"), "portable");
    stageArtifacts(source, destination, version);
    expect(readFileSync(join(destination, names[2]), "utf8")).toBe("portable");
  });

  it("accepts nested SignPath output but requires both expected installers exactly once", () => {
    const source = temporaryDirectory();
    const destination = fixtures();
    const names = assetNames(version);
    mkdirSync(join(source, "msi"));
    mkdirSync(join(source, "nsis"));
    writeFileSync(join(source, "msi", names[0]), "signed msi");
    expect(() => stageSignedInstallers(source, destination, version)).toThrow(/exactly/);
    writeFileSync(join(source, "nsis", names[1]), "signed nsis");
    stageSignedInstallers(source, destination, version);
    expect(readFileSync(join(destination, names[0]), "utf8")).toBe("signed msi");
    expect(readFileSync(join(destination, names[2]), "utf8")).toContain("binary fixture");
    writeFileSync(join(source, names[0]), "duplicate");
    expect(() => stageSignedInstallers(source, destination, version)).toThrow(/exactly/);
  });

  it("rejects a missing asset, an extra asset, or bytes inconsistent with the manifest", () => {
    const directory = fixtures();
    expect(() => verifyAssets(directory, version)).not.toThrow();
    writeFileSync(join(directory, "unexpected.exe"), "extra");
    expect(() => verifyAssets(directory, version)).toThrow(/exactly/);
    rmSync(join(directory, "unexpected.exe"));
    writeFileSync(join(directory, assetNames(version)[0]), "tampered");
    expect(() => verifyAssets(directory, version)).toThrow(/checksum/);
    rmSync(join(directory, assetNames(version)[0]));
    expect(() => verifyAssets(directory, version)).toThrow(/exactly/);
  });

  it.skipIf(process.platform !== "win32")("Authenticode verification refuses unsigned installer bytes", () => {
    const directory = temporaryDirectory();
    const packageVersion = JSON.parse(readFileSync("package.json", "utf8")).version;
    for (const name of assetNames(packageVersion).slice(0, 2)) writeFileSync(join(directory, name), "unsigned test fixture");
    // CI runners have PowerShell 7; a Windows machine may only have Windows
    // PowerShell 5.1, which runs the script the same way.
    const shell = spawnSync("pwsh", ["-NoProfile", "-Command", "exit 0"]).error ? "powershell.exe" : "pwsh";
    const result = spawnSync(shell, ["-NoProfile", "-File", "scripts/verify-signatures.ps1", "-Directory", directory], { encoding: "utf8" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("does not have a valid trusted Authenticode signature");
  });
});

function publication({ published = false, existingDraft = false, publishDuringUpload = false, corrupt = false, extraAsset = false } = {}) {
  const directory = fixtures();
  const downloadDirectory = temporaryDirectory();
  const calls = [];
  let release = published ? { draft: false, tag_name: tag } : existingDraft ? { draft: true, tag_name: tag, assets: [] } : null;
  const run = (...args) => {
    calls.push(args);
    if (args[1] === "create") release = { draft: true, tag_name: tag, assets: [] };
    if (args[1] === "upload") {
      release.assets.push({ name: args[3].split(/[\\/]/).pop(), size: 10, state: "uploaded" });
      if (publishDuringUpload) release.draft = false;
    }
    if (args[1] === "download") {
      for (const name of [...assetNames(version), "SHA256SUMS.txt"]) copyFileSync(join(directory, name), join(downloadDirectory, name));
      if (corrupt) writeFileSync(join(downloadDirectory, assetNames(version)[2]), "corrupt download");
      if (extraAsset) writeFileSync(join(downloadDirectory, "old.exe"), "extra");
    }
    return "";
  };
  const invoke = () => publishRelease({ repository: "owner/repo", tag, version, directory, notesFile: "notes.md", run, getRelease: () => release, downloadDirectory });
  return { calls, invoke };
}

describe("publication ordering", () => {
  /// GitHub as `gh` sees it with a push token: the listing includes drafts,
  /// `releases/tags/{tag}` would not. The helper must find the draft it has
  /// just created, through its own `readRelease`.
  it("finds the draft it created through the release listing, then publishes it", () => {
    const directory = fixtures();
    const downloadDirectory = temporaryDirectory();
    const releases = [{ draft: false, tag_name: "v1.0.0", assets: [] }];
    const calls = [];
    const run = (...args) => {
      calls.push(args);
      const [command, action] = args;
      if (command === "api") {
        // What `gh api --include` prints for a tag whose release is a draft.
        if (args.some((arg) => arg.includes("/releases/tags/"))) throw { stdout: 'HTTP/2.0 404 Not Found\r\n\r\n{"message":"Not Found"}' };
        return JSON.stringify([releases]);
      }
      const draft = releases.find((release) => release.tag_name === tag);
      if (action === "create") releases.push({ draft: true, tag_name: tag, assets: [] });
      if (action === "upload") draft.assets.push({ name: args[3].split(/[\\/]/).pop(), size: 10, state: "uploaded" });
      if (action === "download") {
        for (const name of [...assetNames(version), "SHA256SUMS.txt"]) copyFileSync(join(directory, name), join(downloadDirectory, name));
      }
      if (action === "edit" && args.includes("--draft=false")) draft.draft = false;
      return "";
    };
    publishRelease({ repository: "owner/repo", tag, version, directory, notesFile: "notes.md", run, downloadDirectory });
    expect(calls.filter((call) => call[1] === "create")).toHaveLength(1);
    expect(releases.filter((release) => release.tag_name === tag)).toEqual([
      expect.objectContaining({ draft: false }),
    ]);
  });

  /// The first v0.11.0 run: the draft was created, then missing from the
  /// listing two seconds later, and the run stopped with "Release draft
  /// disappeared" before uploading anything.
  it("waits for a draft the listing does not show yet after creating it", () => {
    const directory = fixtures();
    const downloadDirectory = temporaryDirectory();
    const releases = [];
    let hiddenReads = 2;
    const waits = [];
    const run = (...args) => {
      const [command, action] = args;
      if (command === "api") {
        const listed = releases.filter((release) => !(release.tag_name === tag && release.draft && hiddenReads-- > 0));
        return JSON.stringify([listed]);
      }
      const draft = releases.find((release) => release.tag_name === tag);
      if (action === "create") releases.push({ draft: true, tag_name: tag, assets: [] });
      if (action === "upload") draft.assets.push({ name: args[3].split(/[\\/]/).pop(), size: 10, state: "uploaded" });
      if (action === "download") {
        for (const name of [...assetNames(version), "SHA256SUMS.txt"]) copyFileSync(join(directory, name), join(downloadDirectory, name));
      }
      if (action === "edit" && args.includes("--draft=false")) draft.draft = false;
      return "";
    };
    publishRelease({ repository: "owner/repo", tag, version, directory, notesFile: "notes.md", run, downloadDirectory, wait: (ms) => waits.push(ms) });
    expect(waits).toEqual(LISTING_DELAYS_MS.slice(0, 2));
    expect(releases).toEqual([expect.objectContaining({ draft: false, tag_name: tag })]);
  });

  it("gives up on a draft that never shows, without uploading anything", () => {
    const waits = [];
    expect(() => readExpectedDraft(() => null, tag, (ms) => waits.push(ms))).toThrow("Release draft disappeared");
    expect(waits).toEqual(LISTING_DELAYS_MS);
    const directory = fixtures();
    const calls = [];
    const run = (...args) => { calls.push(args); return args[0] === "api" ? "[[]]" : ""; };
    expect(() => publishRelease({ repository: "owner/repo", tag, version, directory, notesFile: "notes.md", run, wait: () => {} })).toThrow("Release draft disappeared");
    expect(calls.filter((call) => call[0] === "release").map((call) => call[1])).toEqual(["create"]);
  });

  it("still refuses a published release found while waiting", () => {
    let reads = 0;
    const read = () => (++reads < 3 ? null : { draft: false, tag_name: tag, assets: [] });
    expect(() => readExpectedDraft(read, tag, () => {})).toThrow(/already published/);
  });

  it("performs no mutation when the release has already been published", () => {
    const test = publication({ published: true });
    expect(test.invoke).toThrow(/already published/);
    expect(test.calls).toHaveLength(0);
  });
  it("creates a draft, attaches all artifacts, downloads them and only then publishes", () => {
    const test = publication();
    test.invoke();
    expect(test.calls[0]).toContain("--draft");
    expect(test.calls.filter((call) => call[1] === "upload")).toHaveLength(4);
    expect(test.calls.at(-2)[1]).toBe("download");
    expect(test.calls.at(-1)).toContain("--draft=false");
  });
  it("resumes a failed draft without recreating the release", () => {
    const test = publication({ existingDraft: true });
    test.invoke();
    expect(test.calls.some((call) => call[1] === "create")).toBe(false);
    expect(test.calls.at(-1)).toContain("--draft=false");
  });
  it("stops further mutations if the draft is published by someone else mid-run", () => {
    const test = publication({ publishDuringUpload: true });
    expect(test.invoke).toThrow(/already published/);
    expect(test.calls.filter((call) => call[1] === "upload")).toHaveLength(1);
    expect(test.calls.some((call) => call[1] === "edit")).toBe(false);
  });
  it.each([{ corrupt: true }, { extraAsset: true }])("leaves the draft unpublished when download verification fails: %j", (options) => {
    const test = publication(options);
    expect(test.invoke).toThrow(/hash mismatch|exactly/);
    expect(test.calls.some((call) => call.includes("--draft=false"))).toBe(false);
  });
});

/// The real Tauri CLI, as the release runs it: a disposable key pair per test
/// file, never the project's key.
const CLI = join("node_modules", "@tauri-apps", "cli", "tauri.js");
function keyPair(password = "test-password") {
  const directory = temporaryDirectory();
  const path = join(directory, "updater.key");
  execFileSync(process.execPath, [CLI, "signer", "generate", "--ci", "-p", password, "-w", path], { stdio: "ignore" });
  const privateKey = readFileSync(path, "utf8");
  const pubkey = readFileSync(`${path}.pub`, "utf8");
  const sign = (...args) => execFileSync(process.execPath, [CLI, ...args], {
    stdio: "ignore",
    env: { ...process.env, TAURI_SIGNING_PRIVATE_KEY: privateKey, TAURI_SIGNING_PRIVATE_KEY_PASSWORD: password },
  });
  return { pubkey, sign };
}
const changelog = `# Changelog\n\n## [${version}] - 2026-12-04\n\n### Added\n\n- In-app updates.\n`;
function signedRelease(keys = keyPair()) {
  const directory = fixtures();
  signUpdater({ directory, version, repository: "owner/repo", pubkey: keys.pubkey, changelog, now: new Date("2026-12-04T06:00:00Z"), sign: keys.sign });
  return { directory, keys };
}

describe("in-app updater files", () => {
  it("needs the private key, never just its password", () => {
    expect(updaterConfigured({})).toBe(false);
    expect(updaterConfigured({ TAURI_SIGNING_PRIVATE_KEY: " " })).toBe(false);
    expect(updaterConfigured({ TAURI_SIGNING_PRIVATE_KEY: "key" })).toBe(true);
    expect(updaterConfigured({ TAURI_SIGNING_PRIVATE_KEY: "key", TAURI_SIGNING_PRIVATE_KEY_PASSWORD: "pw" })).toBe(true);
    expect(() => updaterConfigured({ TAURI_SIGNING_PRIVATE_KEY_PASSWORD: "secret-value" })).toThrow(/missing TAURI_SIGNING_PRIVATE_KEY$/);
  });

  it("refuses to sign for an application that has no public key", () => {
    expect(() => updaterPublicKey({})).toThrow(/no updater public key/);
    expect(() => updaterPublicKey({ plugins: { updater: { pubkey: " " } } })).toThrow(/no updater public key/);
    expect(updaterPublicKey({ plugins: { updater: { pubkey: "abc\n" } } })).toBe("abc");
  });

  it("signs both installers for this version and writes a manifest pointing at this release", () => {
    const { directory } = signedRelease();
    expect(releaseNames(directory, version)).toEqual([...assetNames(version), "SHA256SUMS.txt", ...updaterNames(version)].sort());
    expect(() => verifyAssets(directory, version)).not.toThrow();
    const manifest = JSON.parse(readFileSync(join(directory, "latest.json"), "utf8"));
    expect(manifest).toEqual({
      version,
      notes: "### Added\n\n- In-app updates.",
      pub_date: "2026-12-04T06:00:00.000Z",
      platforms: {
        "windows-x86_64-nsis": {
          signature: readFileSync(join(directory, `${assetNames(version)[1]}.sig`), "utf8"),
          url: `https://github.com/owner/repo/releases/download/${tag}/${assetNames(version)[1]}`,
        },
        "windows-x86_64-msi": {
          signature: readFileSync(join(directory, `${assetNames(version)[0]}.sig`), "utf8"),
          url: `https://github.com/owner/repo/releases/download/${tag}/${assetNames(version)[0]}`,
        },
      },
    });
  });

  it("verifies a signature as the plugin does, and rejects altered bytes or another key", () => {
    const { directory, keys } = signedRelease();
    const nsis = assetNames(version)[1];
    const signature = readFileSync(join(directory, `${nsis}.sig`), "utf8");
    expect(verifyMinisign(keys.pubkey, signature, readFileSync(join(directory, nsis)))).toMatch(new RegExp(`\\tfile:${nsis.replace(/\./g, "\\.")}\\tversion:${version.replace(/\./g, "\\.")}$`));
    expect(() => verifyMinisign(keys.pubkey, signature, Buffer.from("tampered"))).toThrow(/does not match/);
    expect(() => verifyMinisign(keyPair("other").pubkey, signature, readFileSync(join(directory, nsis)))).toThrow(/another key/);
    const lines = Buffer.from(signature, "base64").toString("utf8").split("\n");
    lines[2] = lines[2].replace(`version:${version}`, "version:9.9.9");
    expect(() => verifyMinisign(keys.pubkey, Buffer.from(lines.join("\n")).toString("base64"), readFileSync(join(directory, nsis)))).toThrow(/trusted comment/);
  });

  it("refuses a manifest that announces, points at or signs anything else", () => {
    const { directory, keys } = signedRelease();
    const path = join(directory, "latest.json");
    const original = readFileSync(path, "utf8");
    const edit = (change) => {
      const manifest = JSON.parse(original);
      change(manifest);
      writeFileSync(path, JSON.stringify(manifest));
      return () => verifyUpdater(directory, version, "owner/repo", keys.pubkey);
    };
    expect(edit(() => {})).not.toThrow();
    expect(edit((m) => { m.version = "9.9.9"; })).toThrow(/another version/);
    expect(edit((m) => { m.platforms["windows-x86_64"] = m.platforms["windows-x86_64-nsis"]; })).toThrow(/exactly/);
    expect(edit((m) => { m.platforms["windows-x86_64-nsis"].url = "https://example.com/setup.exe"; })).toThrow(/elsewhere/);
    expect(edit((m) => { m.platforms["windows-x86_64-nsis"].signature = m.platforms["windows-x86_64-msi"].signature; })).toThrow(/another signature/);
    expect(() => verifyUpdater(directory, version, "someone/else", keys.pubkey)).toThrow(/elsewhere/);
  });

  it("refuses a signature that is not bound to the release's version", () => {
    const keys = keyPair();
    const directory = fixtures();
    const unbound = (...args) => keys.sign(...args.filter((arg, index) => arg !== "--app-version" && args[index - 1] !== "--app-version"));
    expect(() => signUpdater({ directory, version, repository: "owner/repo", pubkey: keys.pubkey, changelog, sign: unbound })).toThrow(/not bound to version/);
  });

  it("requires all three updater files or none", () => {
    const directory = fixtures();
    writeFileSync(join(directory, "latest.json"), "{}");
    expect(() => releaseNames(directory, version)).toThrow(/all three updater files or none/);
  });

  it("uploads the updater files with the binaries and checks them after download", () => {
    const { directory } = signedRelease();
    const downloadDirectory = temporaryDirectory();
    let release = null;
    const calls = [];
    const run = (...args) => {
      calls.push(args);
      if (args[1] === "create") release = { draft: true, tag_name: tag, assets: [] };
      if (args[1] === "upload") release.assets.push({ name: args[3].split(/[\\/]/).pop(), size: 10, state: "uploaded" });
      if (args[1] === "download") {
        for (const name of releaseNames(directory, version)) copyFileSync(join(directory, name), join(downloadDirectory, name));
      }
      if (args.includes("--draft=false")) release.draft = false;
      return "";
    };
    publishRelease({ repository: "owner/repo", tag, version, directory, notesFile: "notes.md", run, getRelease: () => release, downloadDirectory });
    expect(calls.filter((call) => call[1] === "upload").map((call) => call[3].split(/[\\/]/).pop()).sort()).toEqual(releaseNames(directory, version));
    expect(release.draft).toBe(false);
  });
});
