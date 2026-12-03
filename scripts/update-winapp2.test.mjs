// @vitest-environment node
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import {
  commitFromApi,
  diffSections,
  formatSummary,
  iniUrl,
  noticeText,
  normalizeIni,
  parseSections,
  sha256,
} from "./update-winapp2.mjs";

const COMMIT = "b8fa0bd9cc5e59f17a34fe71c5464c7450180a37";

describe("fetching by commit", () => {
  it("builds the raw URL of one commit and refuses anything else", () => {
    expect(iniUrl(COMMIT)).toBe(
      `https://raw.githubusercontent.com/MoscaDotTo/Winapp2/${COMMIT}/Non-CCleaner/Winapp2.ini`,
    );
    for (const ref of ["master", "b8fa0bd", `${COMMIT}/../master`, COMMIT.toUpperCase()]) {
      expect(() => iniUrl(ref)).toThrow(/full commit SHA/);
    }
  });

  it("takes the commit SHA from the API answer and nothing else", () => {
    expect(commitFromApi({ sha: COMMIT, commit: {} })).toBe(COMMIT);
    for (const body of [{}, { sha: "master" }, { message: "Not Found" }, null]) {
      expect(() => commitFromApi(body)).toThrow(/commit SHA/);
    }
  });
});

describe("what is written and recorded", () => {
  it("drops the BOM and stores LF line endings", () => {
    expect(normalizeIni("﻿; header\r\n[A]\r\nFile1=x\r\n")).toBe("; header\n[A]\nFile1=x\n");
  });

  it("records the commit and a SHA-256 the committed file can be checked against", () => {
    const notice = noticeText({ commit: COMMIT, sha256: sha256("[A]\n"), date: "2026-12-04" });
    expect(notice).toContain(`Commit: ${COMMIT}`);
    expect(notice).toContain(`SHA-256: ${sha256("[A]\n")}`);
    expect(notice).toContain("Downloaded: 2026-12-04");
    expect(notice).toContain("https://github.com/MoscaDotTo/Winapp2");
    expect(sha256("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });

  /// The NOTICE next to the ini must describe that very file. A checkout may
  /// have turned its line endings into CRLF; git stores LF, which is what the
  /// recorded hash covers.
  it("matches the vendored snapshot", () => {
    const notice = readFileSync("src-tauri/third_party/winapp2/NOTICE", "utf8");
    const stored = normalizeIni(readFileSync("src-tauri/third_party/winapp2/Winapp2.ini", "utf8"));
    expect(notice).toMatch(/^Commit: [0-9a-f]{40}$/m);
    expect(notice).toContain(`SHA-256: ${sha256(stored)}`);
  });
});

describe("the review summary", () => {
  const before = `; preamble
[Kept]
File1=a
[Edited]
File1=old
[Dropped]
File1=gone
`;
  const after = `; new preamble
[Kept]
File1=a
[Edited]
File1=new
[Arrived]
File1=fresh
`;

  it("names the sections added, removed and changed, ignoring the preamble", () => {
    expect(diffSections(parseSections(before), parseSections(after))).toEqual({
      added: ["Arrived"],
      removed: ["Dropped"],
      changed: ["Edited"],
    });
  });

  it("does not count a line-ending change as a change", () => {
    const crlf = before.replace(/\n/g, "\r\n");
    expect(diffSections(parseSections(before), parseSections(crlf))).toEqual({ added: [], removed: [], changed: [] });
  });

  it("treats every section as added on a first download", () => {
    expect(diffSections(parseSections(""), parseSections(after)).added).toEqual(["Arrived", "Edited", "Kept"]);
  });

  it("prints the counts, then each section by kind", () => {
    expect(formatSummary({ added: ["Arrived"], removed: ["Dropped"], changed: ["Edited"] })).toBe(
      [
        "Sections: 1 added, 1 removed, 1 changed.",
        "  Added: [Arrived]",
        "  Removed: [Dropped]",
        "  Changed: [Edited]",
      ].join("\n"),
    );
  });
});
