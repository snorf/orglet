---
phase: 17-archive-mode-read-only
plan: 10
subsystem: conformance
tags: [archive, conformance, jsforce, simple-salesforce, readme]
requires: ["17-09"]
provides:
  - "conformance/archive-readonly (prepare.mjs, jsforce.mjs, sf_readonly.py)"
  - "run-all.sh third server on an archive org (PORT+2)"
  - "README section: Archive mode (read-only)"
affects: [phase 18 loader, verifier]
tech-stack:
  added: []
  patterns: ["counting proxy (jsforce) / counting session (simple-salesforce) to prove one request per refused call"]
key-files:
  created:
    - conformance/archive-readonly/prepare.mjs
    - conformance/archive-readonly/jsforce.mjs
    - conformance/archive-readonly/sf_readonly.py
    - conformance/archive-readonly/README.md
  modified:
    - conformance/run-all.sh
    - conformance/README.md
    - README.md
key-decisions:
  - "prepare.mjs refuses an empty ORG_SCHEMA or the default org schema; it drops and recreates only the schema it is given"
  - "Archived Account Id 001000000000001AAA verified with toCaseSafeId before use"
  - "simple-salesforce posts creates with a trailing slash; the request counter strips it"
requirements-completed: [ARCH-02]
duration: 30min
completed: 2026-11-21
---
# Phase 17 Plan 10: SDK read-only conformance and README Summary
jsforce and simple-salesforce both surface `INSERT_UPDATE_DELETE_NOT_ALLOWED_DURING_MAINTENANCE` on create, update and delete in an archive org with exactly one HTTP request per refused call, while query and describe keep working; archive mode is documented in the README.
## Commits
- 3024aa9 test(17-10): archive-readonly conformance leg
- (docs) README archive-mode section; conformance table hash
## Verification (actual)
- Local `conformance/run-all.sh` with `ORG_SCHEMA=conformance_p17b PORT=8193` on a fresh schema: all 14 legs PASS (jsforce subset 51/0/60 excluded and Bulk 12/0/5 excluded, simple-salesforce 29/29, describe-check 33/33 each, poly 5/5, rollup 5/5, files 7/7 and 5/5, cmdt 8/8, archive-readonly jsforce 5/5 and simple-salesforce 5/5).
- `pnpm build` clean, `pnpm lint` clean, `pnpm test` (pglite): 85 files, 1206 passed, 4 skipped, 0 failed.
## Deviations from Plan
- [Rule 1 - Bug] The first run showed `create_refused` failing in the Python leg: simple-salesforce posts to `.../sobjects/Account/` with a trailing slash, so the request counter saw 0. Fixed by stripping the trailing slash in the counter.
- Schema `conformance_p17` was used for the first two runs; the second run reused it (the script requires a fresh schema), so `simple-salesforce` failed from stale data. The third run used a fresh name (`conformance_p17b`) and is the reported result. A cleanup via `orglet reset` was denied by the permission system and not retried.
- Plan used `conformance_local`; the task constraints required prefix `conformance_p17`.
## Not verified
- ARCH-02 ticked: both SDK legs ran and passed locally. ARCH-01 untouched.
- The CI `conformance` job was not run.
## Schemas left in the local database
conformance_p17, conformance_p17_cmdt, conformance_p17_archive, conformance_p17b, conformance_p17b_cmdt, conformance_p17b_archive (plus matching `_orglet` rows).
## Known Stubs
None.
## Self-Check: PASSED
