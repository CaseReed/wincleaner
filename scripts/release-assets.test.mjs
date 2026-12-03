// @vitest-environment node
import { afterEach, describe, expect, it } from "vitest";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { assetNames, assertDraft, publishRelease, readRelease, signingConfigured, stageArtifacts, stageSignedInstallers, verifyAssets, writeChecksums } from "./release-assets.mjs";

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

  it("distinguishes HTTP 404 from authentication or network failures", () => {
    expect(readRelease("owner/repo", tag, () => { throw { stdout: 'HTTP/2.0 404 Not Found\r\n\r\n{"message":"Not Found"}' }; })).toBeNull();
    expect(() => readRelease("owner/repo", tag, () => { throw { stdout: "HTTP/2.0 401 Unauthorized\n\n{}" }; })).toThrow(/Could not inspect/);
    expect(() => readRelease("owner/repo", tag, () => { throw new Error("network error"); })).toThrow(/Could not inspect/);
    expect(readRelease("owner/repo", tag, () => `HTTP/2.0 200 OK\r\ncontent-type: application/json\r\n\r\n${JSON.stringify({ draft: true })}`)).toEqual({ draft: true });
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
    const result = spawnSync("pwsh", ["-NoProfile", "-File", "scripts/verify-signatures.ps1", "-Directory", directory], { encoding: "utf8" });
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
