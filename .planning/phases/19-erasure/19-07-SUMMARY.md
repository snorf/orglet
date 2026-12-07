---
phase: 19-erasure
plan: 07
subsystem: cli
tags: [erasure, cli, dry-run, output-hygiene]
requires: ["19-04", "19-05"]
provides:
  - "orglet archive erase subcommand (dry run by default)"
  - "formatEraseReport, summariseEraseReport, formatEraseSummary (counts-only report)"
affects: [19-08]
tech-stack:
  added: []
  patterns: ["pure report formatter mirroring load-report.ts", "sanitised catch-all so no stack or message reaches index.ts"]
key-files:
  created:
    - packages/cli/src/erase-report.ts
    - packages/cli/src/erase-report.test.ts
    - packages/cli/src/archive-erase.test.ts
  modified:
    - packages/cli/src/main.ts
key-decisions:
  - "Real run iff --confirm-erase and not --dry-run; an explicit --dry-run always wins"
  - "Exit 0 for planned and erased, 1 for refused and failed"
  - "archiveErase wraps everything in a catch that prints only the error name, so a stack or a value-quoting message never reaches index.ts"
  - "--org-id is reused; for erase it is only needed for archives loaded before Phase 19"
requirements-completed: []
duration: 25min
completed: 2026-12-07
---

# Phase 19 Plan 07: archive erase CLI Summary

`orglet archive erase` exposes the erase engine with dry run as the default, mandatory `--reason`/`--operator` for a real run, `--id`/`--ids-file` input and counts-only output in default, `--summary` and `--json` modes.

## Commits
- 2cd8cb4 feat(19-07): add the pure erase report formatter
- 69f8c9f feat(19-07): add the orglet archive erase subcommand
- 4e539a1 test(19-07): prove the archive erase CLI contract and output hygiene

## Usage
`orglet archive erase (--id <id>)... [--ids-file <file>] [--cascade] [--dry-run] [--confirm-erase --reason <ref> --operator <name>] [--org-id <id>] [--project <dir>] [--db <url>] [--org-schema <name>] [--summary] [--json]`

## Verification run (pglite, no Docker)
- `pnpm vitest run packages/cli/src/erase-report.test.ts` : 4 passed
- `pnpm vitest run packages/cli/src/archive-erase.test.ts` : 9 passed
- `pnpm vitest run packages/cli` : 10 files, 122 passed
- `pnpm lint` clean; `pnpm exec tsc -p packages/cli/tsconfig.json --noEmit` clean
- `pnpm build` NOT run (parallel executor shares dist); typecheck went through the existing @orglet/archive dist.
- Postgres (docker) leg not run.

## Deviations from Plan
- **Test assertion adjusted:** the plan's reload test asserted the area name `archive-ledger-skipped` in load output; the formatter prints only the info message, so the test asserts `Contact: 1 records in the backup not loaded` only.
- The `__mdt` refusal test goes through the CLI with `--project conformance/cmdt-check/project` and `--org-id` (acme has no custom metadata type).
- `roadmap update-plan-progress` clobbered the backlog 999.8 line; it was reverted and 19-07 plus the progress row were edited by hand.
- REQUIREMENTS.md not touched (orchestrator reconciles ERASE-01/02).

## Known Stubs
None.

## Self-Check: PASSED
- FOUND: packages/cli/src/erase-report.ts, erase-report.test.ts, archive-erase.test.ts, main.ts change
- FOUND commits: 2cd8cb4, 69f8c9f, 4e539a1
