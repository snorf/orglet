---
phase: 18-archive-loader
plan: 06
subsystem: archive
tags: [object-store, s3, blobs, archive]
requires: [18-01]
provides:
  - ObjectStore abstraction (filesystem and S3-compatible) for CSVs and blobs
  - S3BlobStore so `up` serves VersionData from S3
  - BlobStoreConfig fs|s3 union
  - test/s3stub.ts in-process S3 stub
affects: [18-07, 18-08, 18-09]
tech-stack:
  added: []
  patterns: [lazy SDK import, default credential chain only, key confinement to store root]
key-files:
  created:
    - packages/archive/src/objectstore.ts
    - packages/archive/src/objectstore.test.ts
    - packages/archive/src/s3blobs.ts
    - packages/archive/src/s3store.test.ts
    - test/s3stub.ts
  modified:
    - packages/schema/src/modes.ts
    - packages/schema/src/modes.test.ts
    - packages/archive/src/fsblobs.ts
    - packages/archive/src/index.ts
    - packages/cli/src/main.ts
    - test/archive.ts
key-decisions:
  - "S3ObjectStore exposes openWithSize so S3BlobStore reuses one client construction path"
  - "Persisted s3 blob config copies only bucket/prefix/endpoint; extra keys are dropped on read"
requirements-completed: [LOAD-01]
duration: 20min
completed: 2026-11-27
---

# Phase 18 Plan 06: Object store and S3 blobs Summary

Directory and S3-compatible object stores behind one `ObjectStore` interface, with `S3BlobStore` wired into `up`; credentials only from the AWS SDK default chain.

## Tasks
1. ObjectStore, FsObjectStore, normalizeS3Path, parseStoreOption (refuses credentialed endpoints without echoing them), blobStoreConfigFor, s3 BlobStoreConfig - 14a061e
2. S3ObjectStore, S3BlobStore/openBlobStore, test/s3stub.ts, index exports, prepareUp swap - 27aec83

## Verification
vitest: objectstore, s3store, fsblobs, modes, archive-up, archive-api all green; eslint clean on touched files; tsc (tsconfig.test.json) shows no errors in touched files. `pnpm build` not run (shared dist, per instructions).

## Deviations from Plan
- [Rule 3 - Blocking] `test/archive.ts` FIXTURE_STORE type narrowed to the fs variant, because BlobStoreConfig became a union and FsBlobStore now takes the fs variant. Committed with task 1.
- Task 2 verify step lists `pnpm build`; skipped by orchestrator instruction. Tests run against source.
- Task 1 initially left the s3 branch of openObjectStore as a throwing placeholder (replaced in task 2) so the first commit stayed green.

## Known Stubs
None.

## Notes
`git diff` showed `packages/archive/src/csv.ts` modified by another executor; not touched here.

## Self-Check: PASSED
