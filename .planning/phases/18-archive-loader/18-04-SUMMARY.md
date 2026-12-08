---
phase: 18-archive-loader
plan: 04
subsystem: archive
tags: [archive, census, blobs, audit]
requires: []
provides:
  - danglingReferenceCensus (per object/field counts via NOT EXISTS anti-join)
  - checkBlobs (merge-join of a sorted store listing with ContentVersion keys)
affects: [18-loader report (LOAD-08)]
tech-stack:
  added: []
  patterns: [read-only post-load audits returning names and counts only]
key-files:
  created:
    - packages/archive/src/census.ts
    - packages/archive/src/census.test.ts
    - packages/archive/src/blobcheck.ts
    - packages/archive/src/blobcheck.test.ts
  modified: []
key-decisions:
  - "Census iterates OrgSchema.objects (the interface has no list(); the plan's interface note was inaccurate)"
  - "Blob check wraps the GROUP BY in a subquery so ORDER BY can use the computed key"
requirements-completed: [LOAD-06, LOAD-08]
duration: 15min
completed: 2026-11-27
---

# Phase 18 Plan 04: Census and blob check Summary

Two read-only post-load audits: dangling-reference counts per object and field (anti-join, values never touched) and a blob check that merge-joins one sorted `files/` listing with ContentVersion keys.

## Deviations from Plan

**1. [Rule 3 - Blocking] `schema.list()` is not on the `OrgSchema` interface** (only on `OrgSchemaImpl`); typecheck failed. Used `[...schema.objects.values()]` sorted by name instead. Tests stub schemas via `objects`/`getObject`.

**2. [Rule 1 - Bug] ORDER BY on ungrouped columns** failed in Postgres; the grouped query is now a subquery ordered by the key expression (COLLATE "C").

No acme field has only unmodelled targets, so the all-unmodelled test hides `Account` from `getObject` on a wrapper schema and asserts Contact.AccountId.

## Notes
- Group rows are fetched in one query (distinct checksum/extension groups); the listing side streams. Paging the SQL side is a possible later refinement.
- `packages/archive/src/index.ts` was not touched (not in this plan's files); exports are for the loader plan to wire.
- `pnpm lint` on the four files is clean; whole-repo lint not run (parallel executors).

## Tests
`pnpm exec vitest run packages/archive/src/census.test.ts packages/archive/src/blobcheck.test.ts`: 7 passed.

## Commits
- 02d53dd census (Task 1)
- 46b62f4 blob check (Task 2) plus census OrgSchema fix

## Self-Check: PASSED
