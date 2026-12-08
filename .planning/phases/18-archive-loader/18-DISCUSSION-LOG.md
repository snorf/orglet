# Phase 18: Archive Loader - Discussion Log

> **Audit trail only.** Do not use as input to planning, research, or execution agents.
> Decisions are captured in CONTEXT.md — this log preserves the alternatives considered.

**Date:** 2026-11-26
**Phase:** 18-archive-loader
**Areas discussed:** Command contract and sources, Abort and restart, Values that do not fit, Loader internals

---

## Command contract and sources

| Question | Option | Description | Selected |
|----------|--------|-------------|----------|
| Non-empty target | Always refuse | Command creates the org in an empty schema; otherwise points at `reset --confirm-archive-reset` | ✓ |
| | `--replace` flag | Empties the target first when the flag is given | |
| Object store option | One `--store` | Directory or `s3://bucket/prefix`, plus `--s3-endpoint` | ✓ |
| | Separate flags | `--store-dir` or `--s3-bucket`/`--s3-prefix`/`--s3-endpoint` | |
| S3 credentials | AWS default chain only | Environment and profile; never flags, never persisted | ✓ |
| | Own `ORGLET_` variables | Separate from other AWS configuration | |
| Blob check | Yes, by listing | List `files/` once, real resolved/missing counts, missing never aborts | ✓ |
| | Yes, with `--no-blob-check` | Same, can be switched off | |
| | No, index only | Missing blobs surface as 404 at download | |

**User's choice:** the recommended option in all four.
**Notes:** `--project`, `--db`, `--org-schema` as in `up` and index URL as flag or environment variable were stated as assumptions and not objected to.

---

## Abort and restart

| Question | Option | Description | Selected |
|----------|--------|-------------|----------|
| Transaction | Commit per object | Mode row marked loaded only at the very end | ✓ |
| | One transaction | All or nothing, hour-long transaction | |
| Restart | Reset and reload | No resume; same input always gives the same tables | ✓ |
| | `--resume` | Bookkeeping of finished objects | |
| `up` on a half-loaded org | Refuse | New `loading` state; never-loaded empty archive org still starts | ✓ |
| | Start with a warning | Banner says `load incomplete` | |
| Unreadable or missing CSV | Abort | Non-zero exit, object and key named, org stays incomplete | ✓ |
| | Count and continue | `UNSUPPORTED:archive-csv-unreadable`, org marked loaded | |
| | Abort, with `--skip-unreadable` | Flag turns abort into count | |

**User's choice:** the recommended option in all four.

---

## Values that do not fit

| Question | Option | Description | Selected |
|----------|--------|-------------|----------|
| Uncoercible cell | NULL and counted | Row loaded, cell NULL, counted per object and field | ✓ |
| | Raw value in a side table | Nothing lost in orglet, but personal data outside modelled tables | |
| | Abort | First bad cell stops the load | |
| Metadata breach (picklist, length, required) | Store, count as info | Separate info level, no effect on exit code | ✓ |
| | Store without counting | | |
| | Store, count as warning | Alongside uncoercible cells | |
| CSV column the retrieve lacks | Skip and count | Per object and field name with affected rows | ✓ |
| | Create a text column | Preserved in Postgres, invisible to describe/SOQL | |
| | Abort unless flag | `--allow-unknown-columns` | |
| Object the retrieve does not model | Skip and count | Listed with the index's record count | ✓ |
| | Abort unless flag | `--allow-unmodelled` | |

**User's choice:** the recommended option in all four.

---

## Loader internals

| Question | Option | Description | Selected |
|----------|--------|-------------|----------|
| CSV parser | `csv-parse` | New MIT dependency, differential test against `parseBulkCsv` | ✓ |
| | Own streaming parser | Extend `parseBulkCsv` | |
| | You decide | | |
| Write path | Selection in the index, direct write | One SQL query picks winners; each CSV read once | ✓ |
| | Stage-then-merge | Unlogged text staging, typed `INSERT ... SELECT DISTINCT ON` | |
| | You decide after the spike | | |
| Coercer | Dedicated `archiveCoerce` | Shares only datetime and Id normalisation with the engine | ✓ |
| | Reuse `coerceValue` | With relaxed field definitions | |
| Tie order | Deleted wins | version, deleted before active, period, csv_id, row | ✓ |
| | Pure LOAD-01 order | period, version, csv_id, row | |

**User's choice:** the recommended option in all four.
**Notes:** The `COPY`-on-pglite sink question was not asked; it is settled by the day-1 spike.

---

## Claude's Discretion

`--as-of` format and time zone, index URL flag and variable names, an index with several org Ids, disagreement between index and CSV, diagnostic area names, report shape, load-state representation, batch size and index timing, unit cases for archive periods, S3 test strategy. The user chose "Write CONTEXT.md" over exploring these.

## Deferred Ideas

`--resume`, `--replace`, raw-value side table, text columns for unknown CSV fields, skip flags, version pointer table (LOAD-09). The pending UI todo was reviewed and left for Phase 20.
