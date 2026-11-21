---
phase: 17-archive-mode-read-only
plan: 01
subsystem: metadata, schema
tags: [archive, frozen-fields, org-mode]
requires: []
provides:
  - "FieldDef.frozen, isComputed, freezeSchema (@orglet/metadata)"
  - "frozen-aware isVirtual (@orglet/schema)"
  - "_orglet.org_mode helpers, OrgMode, BlobStoreConfig, ARCHIVE_READER, ARCHIVE_FALLBACK_ORG_ID (@orglet/schema)"
affects: [engine, soql, api, cli, archive]
tech-stack:
  added: []
  patterns: ["persisted per-org row in _orglet, read never creates the table"]
key-files:
  created:
    - packages/metadata/src/frozen.ts
    - packages/metadata/src/frozen.test.ts
    - packages/schema/src/modes.ts
    - packages/schema/src/modes.test.ts
  modified:
    - packages/metadata/src/types.ts
    - packages/metadata/src/index.ts
    - packages/schema/src/columns.ts
    - packages/schema/src/index.ts
key-decisions:
  - "Frozen storage is FieldDef.frozen plus one isComputed predicate (not a FieldStorage enum)"
  - "Mode table _orglet.org_mode; reader User Id 005000000000000AAA, Profile Id 00e000000000000AAA, fallback org Id 00D000000000000EAA"
requirements-completed: []
duration: 12min
completed: 2026-11-21
---

# Phase 17 Plan 01: Frozen fields and org mode foundations Summary

Frozen-storage vocabulary (`FieldDef.frozen`, `isComputed`, `freezeSchema`, frozen-aware `isVirtual`) and the persisted `_orglet.org_mode` table with the synthetic archive reader constant; live behaviour is unchanged because nothing sets `frozen` and no org has a mode row.

## Tasks

| Task | Commit | Notes |
| ---- | ------ | ----- |
| 1 Frozen fields | 3ebb18a | 6 tests in frozen.test.ts |
| 2 Org mode table | 5fc0c7f | 7 tests in modes.test.ts |

## Verification

- `pnpm vitest run packages/metadata packages/schema`: 20 files, 373 passed, 2 skipped (pre-existing skips), 0 failed.
- ddl.test.ts and compile.test.ts (soql) pass unchanged (104 tests across frozen, ddl, compile run).
- `eslint packages/metadata/src packages/schema/src`: clean.
- NOT run: `pnpm build` (forbidden in this parallel run, shared dist/) and the full-repo `pnpm lint`; type-checking was only via vitest and eslint type-aware rules. The plan's acceptance criterion "pnpm build exits 0" is therefore unverified.

## Deviations from Plan

**1. [Rule 1 - Bug] Fallback org Id checksum.** The plan specified `00D000000000000AAA`, but the 18-character Id checksum for that 15-character prefix is `EAA`, so `normalizeId` rejected it. Changed `ARCHIVE_FALLBACK_ORG_ID` to `00D000000000000EAA` (verified with `toCaseSafeId`). User and Profile Ids (`...AAA`) were already valid. Commit 5fc0c7f.

**2. Test addition.** The "never creates the table" test uses a dedicated `openPgliteDb()` instance (as the plan allowed) and also covers `dropOrgMode` and `markArchiveLoaded` on a missing table; `markArchiveLoaded` returns early when the table is absent.

## Requirements

ARCH-01 and ARCH-04 are not ticked: this plan lays only the foundations (mode persisted/readable helpers, stored-column predicate); DDL, engine, SOQL, CLI wiring come in later plans.

## Known Stubs

None.

## Self-Check: PASSED
