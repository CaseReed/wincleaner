---
name: wincleaner-rule
description: Add or change a native WinCleaner cleaning rule together with its junk fixtures and preserved-data sentinels. Use for rule paths, exclusions, risk, or defaults; not UI-only edits or Winapp2 imports.
---

# Native cleaning rules

Keep changes in the existing declarative rule pipeline. Paths below are relative
to the repository root; Markdown links resolve from this skill directory.

Use [engineering constraints](../../../docs/engineering.md#rules-and-deletion-guards)
for allowed variables, containment, defaults, and confirmation requirements.
Read [Adding a rule](../../../docs/safety-harness.md#adding-a-rule) and the harness's
[limits](../../../docs/safety-harness.md#what-it-does-not-prove) for fixture coverage.

- Edit `src-tauri/rules.toml` with a stable ID and narrowly scoped patterns.
  Check existing rules for overlap so the same file is not counted twice.
  Keep irreversible or hand-curated targets unchecked; record a useful warning
  and French label/description/category where appropriate.
- Add representative junk for each new or changed pattern in
  `Fixture::populate_junk` in `src-tauri/src/sandbox.rs`, using the rule ID.
  Preserve nearby valuable data with `Fixture::populate_sentinels` and a concrete
  reason. For exclusions, place matching and excluded files in the same fixture
  so a regression can expose both missed cleanup and data loss.
- Use the existing `rules::Rule`, scan, and clean paths. The shared fixture
  also powers interactive Sandbox mode; do not create a second deletion path
  or test against real user data.
- Update the README's cleaning table or warnings when user-visible behavior
  changes. Update the relevant manual scenario only if the change needs native
  Windows evidence beyond the automated harness.

Follow the rules/safety verification row in [AGENTS.md](../../../AGENTS.md#verification-by-change).
The full Rust suite includes the safety harness; do not rerun it separately after
that suite passes without a new reason. A harness failure saying a rule matched
no junk means its fixture is missing or its pattern is wrong, not that the check
should be skipped. Report the cleanup scope, protected data, actual test result,
and any unverified native behavior.
