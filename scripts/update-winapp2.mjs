#!/usr/bin/env node
// Downloads the upstream Winapp2 rule base into src-tauri/third_party/winapp2/.
// Developer tool, run by hand: the application itself never touches the
// network — the ini is embedded in the binary with include_str!.
// Node only, no dependencies.
//
// The file comes from a third-party repository and ends up compiled into the
// application: it is fetched by commit, never from a moving branch, and the
// commit and a SHA-256 of what was written are recorded in the NOTICE. The
// sections added, removed and changed are printed for review.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";

const REPOSITORY = "MoscaDotTo/Winapp2";
const BRANCH = "master";
const INI_PATH = "Non-CCleaner/Winapp2.ini";
const COMMIT_URL = `https://api.github.com/repos/${REPOSITORY}/commits/${BRANCH}`;
const LICENSE_URL = "https://creativecommons.org/licenses/by-sa/4.0/legalcode.txt";

/// The raw file at one commit. A branch name is refused: what is fetched must
/// be what the NOTICE records.
export function iniUrl(commit) {
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(`Not a full commit SHA: ${commit}`);
  return `https://raw.githubusercontent.com/${REPOSITORY}/${commit}/${INI_PATH}`;
}

/// The commit SHA out of the GitHub API's answer for `commits/<branch>`.
export function commitFromApi(body) {
  const sha = body?.sha;
  if (typeof sha !== "string" || !/^[0-9a-f]{40}$/.test(sha)) {
    throw new Error("The GitHub API did not answer with a commit SHA");
  }
  return sha;
}

/// The text as written to disk: no BOM (it would end up as the first character
/// of the include_str! literal and break the first section header) and LF line
/// endings, which is what git stores, so the recorded SHA-256 can be checked
/// against `git show HEAD:<path>` on any machine.
export function normalizeIni(text) {
  return text.replace(/^﻿/, "").replace(/\r\n/g, "\n");
}

export function sha256(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/// Section name → its lines, the header excluded. Comments before the first
/// section belong to no section and are ignored.
export function parseSections(text) {
  const sections = new Map();
  let current = null;
  for (const line of normalizeIni(text).split("\n")) {
    const header = line.match(/^\[(.+)\]\s*$/);
    if (header) {
      current = header[1];
      sections.set(current, []);
    } else if (current !== null) {
      sections.get(current).push(line);
    }
  }
  return new Map([...sections].map(([name, lines]) => [name, lines.join("\n").trim()]));
}

export function diffSections(before, after) {
  const added = [...after.keys()].filter((name) => !before.has(name)).sort();
  const removed = [...before.keys()].filter((name) => !after.has(name)).sort();
  const changed = [...after.keys()]
    .filter((name) => before.has(name) && before.get(name) !== after.get(name))
    .sort();
  return { added, removed, changed };
}

export function formatSummary({ added, removed, changed }) {
  const lines = [`Sections: ${added.length} added, ${removed.length} removed, ${changed.length} changed.`];
  for (const [label, names] of [["Added", added], ["Removed", removed], ["Changed", changed]]) {
    for (const name of names) lines.push(`  ${label}: [${name}]`);
  }
  return lines.join("\n");
}

export function noticeText({ commit, sha256: digest, date }) {
  return `Winapp2.ini — community-maintained cleaning rule base

Source: https://github.com/${REPOSITORY} (${INI_PATH})
Commit: ${commit}
        https://github.com/${REPOSITORY}/blob/${commit}/${INI_PATH}
SHA-256: ${digest}
         of Winapp2.ini as stored in git (LF line endings, no BOM):
         git show HEAD:src-tauri/third_party/winapp2/Winapp2.ini | sha256sum
Downloaded: ${date}
License: Creative Commons Attribution-ShareAlike 4.0 International (CC-BY-SA-4.0)
         Full text in the LICENSE file next to this notice, also at
         https://creativecommons.org/licenses/by-sa/4.0/legalcode.txt

WinCleaner converts these entries into its own cleaning rules at startup. The
converted rules are data under CC-BY-SA-4.0; the WinCleaner application code
stays MIT.
`;
}

async function download(url, headers = {}) {
  const response = await fetch(url, { headers });
  if (!response.ok) throw new Error(`GET ${url} failed: ${response.status} ${response.statusText}`);
  return response;
}

async function main() {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const dir = join(root, "src-tauri", "third_party", "winapp2");
  const iniFile = join(dir, "Winapp2.ini");

  const commit = commitFromApi(
    await (await download(COMMIT_URL, { Accept: "application/vnd.github+json" })).json(),
  );
  const url = iniUrl(commit);
  const ini = normalizeIni(await (await download(url)).text());
  const sections = parseSections(ini);
  if (ini.length < 500_000 || sections.size === 0) {
    throw new Error(`Refusing to write: ${url} returned ${ini.length} bytes and ${sections.size} sections.`);
  }

  const previous = existsSync(iniFile) ? readFileSync(iniFile, "utf8") : "";
  console.log(formatSummary(diffSections(parseSections(previous), sections)));

  mkdirSync(dir, { recursive: true });
  writeFileSync(iniFile, ini);
  // The licence text never changes: fetched once, then left alone.
  const licensePath = join(dir, "LICENSE");
  if (!existsSync(licensePath)) {
    writeFileSync(licensePath, await (await download(LICENSE_URL)).text());
  }
  const date = new Date().toISOString().slice(0, 10);
  writeFileSync(join(dir, "NOTICE"), noticeText({ commit, sha256: sha256(ini), date }));

  console.log(`Winapp2.ini updated to ${REPOSITORY}@${commit}: ${ini.length} bytes, snapshot ${date}.`);
  console.log("Review the sections above in the diff, then add a line under [Unreleased] in CHANGELOG.md recording that snapshot.");
}

// Only when run as a script: the tests import the functions above.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
