---
phase: 17-archive-mode-read-only
plan: 06
subsystem: cli
tags: [archive, check, reset, org-mode]
requires: ["17-01"]
provides:
  - "orglet check prints mode and as-of (text, --summary, orgMode in --json) and freezes archive schemas"
  - "orglet reset refuses an archive org without --confirm-archive-reset and drops the mode row on a confirmed reset"
  - "TestDb.url for tests that need a --db URL"
affects: [17-09 up wiring]
tech-stack:
  added: []
  patterns: ["best-effort capped DB read for a no-database command"]
key-files:
  created: [packages/cli/src/archive-cli.test.ts]
  modified: [packages/cli/src/main.ts, packages/cli/src/main.test.ts, packages/cli/src/__snapshots__/check-acme.txt, packages/cli/src/__snapshots__/check-acme-summary.txt, test/db.ts]
key-decisions:
  - "Reset confirmation flag is --confirm-archive-reset (A-6c)"
  - "check reads the mode best-effort with a 2 s cap; unreachable DB prints 'mode: unknown (no database reachable)', never a warning"
requirements-completed: []
duration: 15min
completed: 2026-11-21
---

# Phase 17 Plan 06: CLI check mode line and reset guard Summary

`orglet check` now reports the persisted org mode and as-of date in every output mode, and `orglet reset` refuses to wipe an archive org unless `--confirm-archive-reset` is given.

## Commits
- 683f7f5 feat(17-06): orglet check reports org mode and as-of date
- 4a3a901 feat(17-06): orglet reset refuses an archive org without --confirm-archive-reset

## Snapshot diff (reviewed, as planned)
Each of `check-acme.txt` and `check-acme-summary.txt` gained exactly one line, `mode: unknown (no database reachable)`, directly after the census line. Snapshot tests pass `--db postgres://orglet:orglet@127.0.0.1:1/orglet`.

## Verification
- `pnpm exec vitest run packages/cli` (pglite, ORGLET_DATABASE_URL unset): 4 files, 75 tests passed (4 new in archive-cli.test.ts, 2 new in main.test.ts).
- Sample of other packages after the `test/db.ts` change: `packages/schema/src/migrate.test.ts` and `packages/engine/src/engine.test.ts`: 51 passed.
- `pnpm exec eslint packages/cli/src test`: clean.
- NOT run: `pnpm build` (forbidden in this parallel run) and full-repo `pnpm lint`; type-checking only via vitest and type-aware eslint.

## Deviations from Plan
None of substance. Task 1 left the `dropOrgMode` import out of main.ts (unused until Task 2, lint) and Task 2 added it.

## Notes
- Existing `check` tests that pass no `--db` now probe the default local URL (localhost:5433) for the mode; output of those tests does not depend on the result, but with a local Docker Postgres up the line would read `mode: live` instead of unknown.
- `up` wiring (mode-aware startup) is plan 09, not touched.

## Requirements
ARCH-01 and ARCH-03 are not ticked: this plan covers only check/reset reporting; the rest of both requirements lives in later plans.

## Known Stubs
None.

## Self-Check: PASSED
