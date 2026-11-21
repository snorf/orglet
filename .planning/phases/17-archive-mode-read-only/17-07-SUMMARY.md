---
phase: 17-archive-mode-read-only
plan: 07
subsystem: api
tags: [archive, session, status, ui]
requires: ["17-01", "17-05"]
provides:
  - "SessionStore archive mode: synthetic reader identity for every login grant"
  - "GET /orglet/status (no session): { mode, asOf, source, loadedAt, loaded }"
  - "mode and as-of indicator in the built-in UI"
affects: [17-06 cli wiring, phase 20 banner]
tech-stack:
  added: []
  patterns: ["status endpoint outside /services so Salesforce-shaped answers stay untouched"]
key-files:
  created:
    - packages/api/src/archive-session.test.ts
    - packages/api/src/status.test.ts
  modified:
    - packages/api/src/auth.ts
    - packages/api/src/server.ts
    - packages/api/src/routes/misc.ts
    - packages/api/ui/index.html
key-decisions:
  - "A-5: /orglet/status needs no session and never returns the blob-store configuration; source is free text and visible unauthenticated"
  - "Synthetic identity comes from ARCHIVE_READER, not the typed username; loginAs short-circuits in archive mode, so password rules (list mode) are unchanged"
requirements-completed: []
duration: 15min
completed: 2026-11-21
---

# Phase 17 Plan 07: Synthetic session and status endpoint Summary

Archive orgs log everyone in as the synthetic reader 005000000000000AAA ("Archive Viewer") without reading or writing a User row, and `GET /orglet/status` plus a UI header/login indicator expose mode and as-of.

## Commits
- cd023dd feat(17-07): synthetic archive reader session
- 724cdab feat(17-07): GET /orglet/status and UI mode indicator

## Verification
- `pnpm exec vitest run packages/api` (pglite) after the last code change: 14 files, 178 passed, 2 skipped (pre-existing), 0 failed. New: archive-session.test.ts (4), status.test.ts (4).
- `pnpm exec eslint packages/api/src`: clean.
- NOT run: `pnpm build` and full-repo lint (forbidden in this parallel run); type checking only via vitest/type-aware eslint. The UI JavaScript was only checked as served text (grep for `fetch("/orglet/status")` and "as of"), not executed in a browser.

## Deviations from Plan
None. `GET /orglet/status` needed no entry in the route classification table (only non-GET routes are classified); readonly.test.ts still passes.

## Requirements
ARCH-01 and ARCH-03 left open: the CLI must pass orgMode (and loadedAt) to createApiServer (17-06 wiring/17-08) and the end-to-end path is not yet verified.

## Known Stubs
None.

## Self-Check: PASSED
