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

The guarantees WinCleaner makes are listed in `CLAUDE.md` ("Invariants not to
break") and proven by the safety harness (`docs/safety-harness.md`). A way to
break one of them is in scope. Known, accepted limitations — such as hard
links, which no path check can tell apart from a regular file — are listed
there too.
