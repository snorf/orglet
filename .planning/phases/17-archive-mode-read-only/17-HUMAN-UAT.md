---
status: partial
phase: 17-archive-mode-read-only
source: [17-VERIFICATION.md]
started: 2026-11-21T16:05:33Z
updated: 2026-11-21T16:05:33Z
---

## Current Test

[awaiting human testing]

## Tests

### 1. Built-in UI shows the org mode
expected: Opening the built-in page against a running archive org shows "archive, as of <date>" in the login view and the header; a live org shows "live org".
result: [pending]

### 2. Real `orglet up` process on an archive org
expected: Starting `orglet up` twice on an archive org prints the listen line and banner, shuts down cleanly on Ctrl-C, and leaves every table's row count unchanged.
result: [pending]

### 3. Independent re-run of the archive-readonly conformance legs
expected: `archive-readonly-jsforce` 5/5 and `archive-readonly-python` 5/5, exactly one request per refused call (the CI `conformance` job on the pushed branch counts as this re-run).
result: [pending]

## Summary

total: 3
passed: 0
issues: 0
pending: 3
skipped: 0
blocked: 0

## Gaps
