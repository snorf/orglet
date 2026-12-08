---
status: partial
phase: 17-archive-mode-read-only
source: [17-VERIFICATION.md]
started: 2026-11-21T16:05:33Z
updated: 2026-11-21T16:40:00Z
---

## Current Test

[test 3 awaits the CI conformance job on the pushed branch]

## Tests

### 1. Built-in UI shows the org mode
expected: Opening the built-in page against a running archive org shows "archive, as of <date>" in the login view and the header; a live org shows "live org".
result: passed (2026-11-21, Chrome against localhost: archive org shows "archive, as of 2026-02-28, not loaded" in the login view and header; live org shows "live org" in both; no console errors)

### 2. Real `orglet up` process on an archive org
expected: Starting `orglet up` twice on an archive org prints the listen line and banner, shuts down cleanly on Ctrl-C, and leaves every table's row count unchanged.
result: passed (2026-11-21, two real `orglet up` runs on a throwaway archive schema in Postgres 16: banner with mode and reader lines, exit 0 on SIGINT, 0 change(s) applied, identical row counts over all 65 tables before, between and after)

### 3. Independent re-run of the archive-readonly conformance legs
expected: `archive-readonly-jsforce` 5/5 and `archive-readonly-python` 5/5, exactly one request per refused call (the CI `conformance` job on the pushed branch counts as this re-run).
result: [pending]

## Summary

total: 3
passed: 2
issues: 0
pending: 1
skipped: 0
blocked: 0

## Gaps
