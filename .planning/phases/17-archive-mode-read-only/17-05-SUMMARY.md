---
phase: 17-archive-mode-read-only
plan: 05
subsystem: api
tags: [archive, read-only, route-classification, soap]
requires: ["17-01", "17-02"]
provides:
  - "ROUTE_CLASSES, routeKey, registeredRoutes, RouteClass (@orglet/api)"
  - "fail-closed onRequest guard registered only for archive orgs"
  - "ApiOptions.orgMode / ApiContext.orgMode, checked against engine.mode"
  - "SOAP write-operation refusal (403, sf:UnexpectedErrorFault)"
affects: [17-06 cli wiring (must pass orgMode to createApiServer)]
tech-stack:
  added: []
  patterns: ["one classification table per non-GET route, route-table test fails on unclassified routes"]
key-files:
  created:
    - packages/api/src/readonly.ts
    - packages/api/src/readonly.test.ts
    - packages/api/src/soap-readonly.test.ts
  modified:
    - packages/api/src/server.ts
    - packages/api/src/index.ts
    - packages/api/src/routes/login.ts
key-decisions:
  - "A-3: SOAP write faults answer HTTP 403 in archive orgs (login fault keeps 500)"
  - "A-4: four-segment SOAP route /services/Soap/:api/:version/:orgId is registered only in archive orgs; other bodies get callNotFound (same JSON 404 as live)"
  - "A-9: SOAP write fault detail element is sf:UnexpectedErrorFault"
  - "Unclassified non-GET routes are refused at runtime in archive orgs (fail closed)"
requirements-completed: []
duration: 25min
completed: 2026-11-21
---

# Phase 17 Plan 05: API read-only refusal Summary

An archive org refuses every classified REST write route (sobjects, collections, tree, Bulk ingest) with HTTP 403 `INSERT_UPDATE_DELETE_NOT_ALLOWED_DURING_MAINTENANCE` before any handler, ingest job row or trigger executor runs, and SOAP write operations answer the same code as a SOAP fault; live orgs register no hook and no extra route.

## Commits
- 9ae7b46 feat(17-05): route table, guard, orgMode (Task 1)
- 18e9a83 feat(17-05): SOAP write fault and archive-only advertised-serverUrl route (Task 2)

## Verification
- `pnpm exec vitest run packages/api` (pglite, after Task 1): 11 files, 167 passed, 2 skipped (pre-existing), 0 failed.
- After Task 2: `soap-readonly.test.ts` (3), `readonly.test.ts` (7), `api.test.ts` (30) all pass; full `packages/api` was not re-run after Task 2 (login.ts change is covered by api.test.ts SOAP login tests).
- eslint on the touched api files and (after Task 1) all of `packages/api/src`: clean.
- NOT run: `pnpm build` (forbidden in this parallel run), full-repo lint; type checking only via vitest and type-aware eslint.

## Deviations from Plan
None of substance. The plan's route-table test was committed in Task 1 with the archive-only SOAP key excluded from the stale-entry check (that route lands in Task 2); Task 2 removed the exclusion.

## Requirements
ARCH-02 left open: the CLI must still pass `orgMode` to `createApiServer` (plan 17-06) and SOQL/file paths are other plans; confirmed end to end only at API level.

## Known Stubs
None.

## Self-Check: PASSED
