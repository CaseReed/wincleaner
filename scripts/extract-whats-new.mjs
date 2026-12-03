#!/usr/bin/env node
// Extracts the CHANGELOG.md section of the version declared in package.json
// into `src/generated/whats-new.json`, which the Settings screen imports.
// Build-time only: the application itself never reads CHANGELOG.md, and never
// reaches the network. Node only, no dependencies.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

/// Escapes what would otherwise be regular-expression syntax: a version string
/// carrying `.` or `|` must match literally, not as a pattern.
function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/// Follows fenced code blocks line by line, the CommonMark way: a fence opens
/// on three or more backticks or tildes indented at most three spaces (a
/// backtick fence's info string holds no backtick), and closes on a line
/// holding only a run of the same character at least as long. The returned
/// function says whether the line it is given belongs to a fence, delimiters
/// included; it must see every line, in order.
function fenceTracker() {
  let open = null;
  return (line) => {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (open) {
      if (
        marker &&
        marker[1][0] === open[0] &&
        marker[1].length >= open.length &&
        marker[2].trim() === ""
      ) {
        open = null;
      }
      return true;
    }
    if (marker && !(marker[1][0] === "`" && marker[2].includes("`"))) {
      open = marker[1];
      return true;
    }
    return false;
  };
}

/// Returns `{ version, date, body }` for `## [<version>] - <date>` in the given
/// changelog text, a suffix such as `[YANKED]` after the date allowed. `body`
/// is the section without its heading, trimmed, with the trailing link
/// definitions of the last section removed. A `## ` line inside a code fence
/// is part of the section, not the start of the next one. Throws with a clear
/// message when the section is missing or empty.
export function extractSection(changelog, version) {
  // A checkout with `core.autocrlf` on carries \r\n: normalise once, so the
  // generated JSON never depends on how the repository was cloned.
  const text = changelog.replace(/\r\n/g, "\n");
  const heading = new RegExp(
    String.raw`^## \[${escapeRegExp(version)}\][ \t]*(?:-[ \t]*(\S+))?(?:[ \t]+\S.*?)?[ \t]*$`,
  );
  const inFence = fenceTracker();
  let match = null;
  const lines = [];
  for (const line of text.split("\n")) {
    const fenced = inFence(line);
    if (!match) {
      if (!fenced) match = line.match(heading);
      continue;
    }
    if (fenced) {
      lines.push(line);
      continue;
    }
    if (line.startsWith("## ")) break;
    // The link definitions closing the file belong to no section: without
    // this they would land in the body of the oldest version.
    if (/^\[[^\]]+\]:\s/.test(line)) continue;
    lines.push(line);
  }
  if (!match) {
    throw new Error(
      `CHANGELOG.md has no "## [${version}]" section. Add one before releasing ${version}.`,
    );
  }

  const body = lines.join("\n").trim();
  if (body === "") {
    throw new Error(`The "## [${version}]" section of CHANGELOG.md is empty.`);
  }

  return { version, date: match[1] ?? "", body };
}

/// Strips inline markdown syntax from a fragment of text: `[text](url)` links
/// (the URL is dropped — bare URLs are left untouched), inline code
/// backticks, and `**bold**`/`*italic*` markers. Code spans are set aside
/// first and come back verbatim, so `*.log` inside one keeps its asterisk.
/// An asterisk counts as emphasis only when it flanks the text it marks, as
/// in CommonMark: `*.log and *.tmp` has no closing marker and is left alone.
/// Bold is stripped before italic so `**x**` never gets mistaken for a
/// leftover `*x*`.
function stripInlineMarkdown(text) {
  const spans = [];
  const masked = text.replace(/(?<!`)(`+)(?!`)(.+?)(?<!`)\1(?!`)/g, (_, _ticks, content) => {
    // CommonMark drops one space on each side, so `` `x` `` can hold a backtick.
    const inner = /^ .*[^ ].* $/.test(content) ? content.slice(1, -1) : content;
    spans.push(inner);
    return `\u0000${spans.length - 1}\u0000`;
  });
  return masked
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1")
    .replace(/\*\*(?=\S)([^*]*?\S)\*\*/g, "$1")
    .replace(/\*(?=\S)([^*]*?\S)\*/g, "$1")
    .replace(/\u0000(\d+)\u0000/g, (_, index) => spans[Number(index)]);
}

/// Renders a CHANGELOG section body as plain text, for display with no
/// markdown renderer and no HTML: `### `/`#### ` headings become an
/// upper-case line (blank line before, unless it opens the text), `- `/`* `
/// list markers become `• ` while keeping a continuation line's own
/// indentation untouched, inline markdown syntax is stripped per
/// `stripInlineMarkdown`, and runs of 3+ blank lines collapse to 2. Fenced
/// code blocks are copied verbatim. Nothing else — numbers and punctuation
/// are left exactly as written.
export function toPlainText(markdown) {
  const out = [];
  const inFence = fenceTracker();
  for (const rawLine of markdown.split("\n")) {
    if (inFence(rawLine)) {
      out.push(rawLine);
      continue;
    }
    const heading = rawLine.match(/^#{3,4}[ \t]+(.*)$/);
    if (heading) {
      if (out.length > 0) out.push("");
      out.push(stripInlineMarkdown(heading[1]).toUpperCase());
      continue;
    }
    const listItem = rawLine.match(/^(\s*)[-*][ \t]+(.*)$/);
    out.push(
      listItem
        ? `${listItem[1]}• ${stripInlineMarkdown(listItem[2])}`
        : stripInlineMarkdown(rawLine),
    );
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

function main() {
  const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
  const changelog = readFileSync(join(root, "CHANGELOG.md"), "utf8");

  let section;
  try {
    section = extractSection(changelog, version);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }

  const out = join(root, "src", "generated", "whats-new.json");
  mkdirSync(dirname(out), { recursive: true });
  const payload = { ...section, body: toPlainText(section.body) };
  writeFileSync(out, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  console.log(`What's new written for ${version}: src/generated/whats-new.json`);
}

// Only when run as a script: importing this file (tests, check-version.mjs)
// must not write anything.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
