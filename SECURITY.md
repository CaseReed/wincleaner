# Security policy

WinCleaner deletes files. A bug that makes it touch something outside what a
rule describes, outside the user profile, or without the confirmation before
Clean is a security issue, even when no attacker is involved.

## Reporting a vulnerability

Please report it privately through GitHub's
[private vulnerability reporting](https://github.com/CaseReed/wincleaner/security/advisories/new)
rather than in a public issue. Include the WinCleaner version (Settings →
About), the Windows version, and the steps or the file layout that triggers
it — a `mklink /J` command line is often the whole reproduction.

You should get an answer within a week. Fixes ship in a patch release, with
the report credited in `CHANGELOG.md` unless you prefer otherwise.

## Supported versions

Only the latest release receives fixes.

## Scope

The guarantees WinCleaner makes are listed in
[`docs/engineering.md`](docs/engineering.md) and proven by the safety harness
(`docs/safety-harness.md`). A way to break one of them is in scope. Known,
accepted limitations — such as hard links, which no path check can tell apart
from a regular file — are listed there too.

## What the confirmation does and does not protect

The confirmation before Clean is drawn by the web front end. It protects a
user from a misclick; it is not a boundary the native side enforces, and no
native dialog stands behind it. A front end that runs hostile script (a
compromised dependency, for instance) can skip it, because every command it
may call is reachable without it. Such a script **can**:

- clean any rule of the built-in catalogue, in either mode, including
  permanent deletion;
- remove exclusions, or add one for a path the last analysis listed;
- enable or disable `HKCU` startup entries (`Run` and the Startup folder);
- end the background processes of Edge, Chrome or Firefox that belong to
  this user's session (never one with a visible window);
- create and remove the disposable sandbox under `%TEMP%`, open Explorer on a
  measured Space row, and run the manual update check against the fixed
  GitHub URL.

It **cannot**:

- name a path: commands take rule ids, row indices and enums, never a path,
  so nothing outside what a catalogue rule describes can be deleted, and
  every path a rule yields still passes the deletion guards;
- reach `HKLM`, the `RunOnce` key, or any registry key outside the startup
  entries above;
- fetch from or navigate to another host: the CSP and the navigation policy
  keep the webview on the application's own origin;
- open a native dialog, start a program other than Explorer, or read the
  contents of a file.

A report showing that a script in the front end can do something from the
second list is in scope. One that only skips the confirmation is not, until
a native confirmation exists.
