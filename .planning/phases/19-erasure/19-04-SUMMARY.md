---
phase: 19-erasure
plan: 04
subsystem: api, cli
tags: [erasure, status, check, visibility]
requires:
  - phase: 19-01
    provides: countErasures, ledger, OrgMode.sourceOrgId
provides:
  - "GET /orglet/status carries erased (number or null), read per request"
  - "orglet check --json orgMode.erased; text line 'N records erased' when N > 0"
affects: [19-07, 20]
key-files:
  modified:
    - packages/api/src/routes/misc.ts
    - packages/api/src/status.test.ts
    - packages/cli/src/main.ts
    - packages/cli/src/archive-cli.test.ts
key-decisions:
  - "erased is null for live orgs and archives without a recorded source org Id; a read failure also gives null and never fails the route or check"
  - "check text line is unchanged for orgs with zero erasures"
requirements-completed: [ERASE-02]
duration: 10min
completed: 2026-12-07
---

# Phase 19 Plan 04: Erased count in status and check Summary

`/orglet/status` and `orglet check` now expose how many records an archive org has had erased, as a count only, never an Id.

## Commits
- 53b1c49 feat(19-04): report the erased record count on /orglet/status
- 75d1659 feat(19-04): report the erased record count in orglet check

## Verification run
- `pnpm exec vitest run packages/api/src/status.test.ts packages/cli/src/archive-cli.test.ts packages/cli/src/main.test.ts`: 3 files, 47 passed (pglite)
- `tsc -p packages/api/tsconfig.json --noEmit` and `tsc -p packages/cli/tsconfig.json --noEmit`: clean
- `eslint` on the four changed files: clean
- Not run: `pnpm build`, full `pnpm lint` (forbidden/avoided in parallel mode), Postgres leg.

## Deviations from Plan
- [Rule 3] The plan's `pnpm build && pnpm lint` verify was replaced by scoped tsc and eslint because of the parallel-executor constraint.
- `roadmap update-plan-progress` clobbered the backlog 999.8 "Plans: 10/10 plans complete" line; restored. It did not tick the 19-04 line, so that was ticked by hand.

## Known Stubs
None.

## Self-Check: PASSED
- FOUND commits 53b1c49, 75d1659; the four modified files contain the planned markers.
