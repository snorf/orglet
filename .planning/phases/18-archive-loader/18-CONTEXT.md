# Phase 18: Archive Loader - Context

**Gathered:** 2026-11-26
**Status:** Ready for planning

<domain>
## Phase Boundary

`orglet archive load` reads a Heimdall index (Postgres tables `objects`, `csvfiles`, `backup_runs`)
plus an object store (local directory or S3-compatible) and fills an empty archive org with the
latest version of every record of every object the retrieve models, optionally as of a date,
without losing or inventing data. It owns LOAD-01..08 and closes ARCH-01 (the loader becomes the
writer of the org mode). Erasure (Phase 19), record browsing UI (Phase 20) and the acceptance
legs (Phase 21) are not part of this phase.

</domain>

<decisions>
## Implementation Decisions

### Carried forward (locked in earlier phases, do not reopen)
- No foreign keys and no stub rows in archive DDL; a reference to an absent record keeps its Id
  and is counted by a post-load anti-join census as `UNSUPPORTED:archive-dangling-reference`
  (Phase 17 D-08, D-09). Load order between objects therefore does not matter.
- Archive tables never reject historical data: primary key on `Id` only, no `NOT NULL`, no unique
  indexes, no length limits (Phase 17 D-11). `ContentVersion.ContentDocumentId` is nullable (D-10).
- The loader lives in `@orglet/archive` and creates the org through `createArchiveOrg`
  (Phase 17 D-16, Phase 16 D-14). `__mdt` rows are seeded there, once (D-17).
- The loader follows `objects.csv_id -> csvfiles.s3path` and never derives a path from a file
  name; one object can have several CSVs in a period (Phase 16 D-06, D-11).
- Version retention is latest-only; the pointer side table is LOAD-09 (v2) (research D5).
- The S3-compatible object store and `@aws-sdk/client-s3` arrive in this phase (Phase 17 D-21).
- Sinks: a narrow sink interface with a `COPY` implementation for Postgres and a portable batched
  `INSERT` implementation for pglite is the agreed design. The planner's first task is the day-1
  spike re-probing `COPY` on the pglite version in use; if it works over the harness connection
  the second sink may be dropped, otherwise both stay with the identical-tables test (research D3).

### Command contract and sources
- **D-01:** `archive load` creates the archive org itself in an empty target schema. A target
  schema that already holds tables or data is always refused with a pointer to
  `orglet reset --confirm-archive-reset`. The loader has no destructive path and no `--replace`.
- **D-02:** One `--store` option names the object store: a local directory mirroring the bucket
  root, or `s3://bucket/prefix`. `--s3-endpoint <url>` selects an S3-compatible endpoint.
- **D-03:** S3 credentials come only from the AWS SDK default credential chain (environment,
  profile). Never a flag, never stored in `_orglet.org_mode`, never printed. `up` on the archive
  org needs the same environment to serve `VersionData`.
- **D-04:** The loader verifies blobs by listing the store's `files/` prefix once and comparing
  it with the `Checksum`/extension of the loaded ContentVersion rows. The report carries real
  resolved/missing counts; a missing blob is counted and never aborts the load.
- **D-05:** `--project`, `--db` and `--org-schema` behave as in `up`. The index connection URL is
  a flag with an environment-variable alternative (so credentials need not appear in the process
  list); the connection is used read-only.

### Abort, commit and restart
- **D-06:** Commit per object, not one transaction for the whole load. The mode row is marked
  loaded only after everything, including the dangling-reference census and the blob check, has
  finished.
- **D-07:** The mode row gains a state that distinguishes "load in progress or failed" from
  "created, never loaded" and from "loaded". `orglet up` refuses an org in the in-progress/failed
  state and says how to reset it. A freshly created, never-loaded archive org still starts as
  today, so the Phase 17 tests and UAT stay valid. `/orglet/status` and `check` report the state.
- **D-08:** No resume. After an interrupted or failed load the path is
  `orglet reset --confirm-archive-reset` followed by a full load. "Loading twice produces
  identical table contents" (success criterion 1) is proved as load, reset, load.
- **D-09:** A CSV the index points at that is missing from the store, or that cannot be read to
  its end, aborts the load with a non-zero exit code. The message names the object and the key,
  never a cell value; the org stays in the failed state. No skip flag.
- **D-10:** A key-prefix conflict aborts before any row is written (LOAD-04, unchanged).

### Rows and values that do not fit
- **D-11:** A cell that cannot be interpreted as its column's type (invalid date, text in a
  number) is stored as NULL, the row is loaded, and the cell is counted per object and field as
  an `UNSUPPORTED:archive-*` diagnostic. No side table keeps the raw value; the backup remains
  the source of truth for it.
- **D-12:** Values valid as a type but in breach of metadata (picklist value outside the value
  set, text longer than the declared length, empty required field) are stored unchanged and
  counted per object and field at a separate info level that does not affect the exit code and
  is kept apart from the `UNSUPPORTED:archive-*` warnings.
- **D-13:** A CSV column the retrieve lacks is not loaded and is counted per object and field
  name with the number of affected rows as an `UNSUPPORTED:archive-*` diagnostic. No column is
  created outside the retrieve's schema.
- **D-14:** An object in the index that the retrieve does not model is skipped without reading
  its CSVs and listed per object name with the index's record count as an `UNSUPPORTED:archive-*`
  diagnostic. References to its records are counted as dangling.
- **D-15:** No diagnostic, error or report line ever contains a cell value or a record Id from
  the data (object names, field names, store keys and counts only), in every output mode.

### Loader internals
- **D-16:** CSV parsing uses `csv-parse` (MIT) as a new dependency of `@orglet/archive`, in
  streaming mode. The Bulk ingest parser in `packages/api/src/bulk/csv.ts` is not touched. A
  differential test keeps `csv-parse`'s configuration equal to `parseBulkCsv` on the fixture and
  on the edge cases `parseBulkCsv` already names (BOM, quoting, ragged rows, line endings).
- **D-17:** Version selection happens in the index: one SQL query over `objects` picks the
  winning (Id, csv_id) per record (with the as-of bound when `--as-of` is given). Each CSV is
  then read once and only winning rows are coerced and written straight to the target table. No
  staging table, no stage-then-merge.
- **D-18:** Coercion is a dedicated lenient `archiveCoerce` in `@orglet/archive` that returns the
  value plus value-free diagnostics and shares only `normalizeDatetime` and Id normalisation
  with the engine. `coerceValue` in the engine stays strict and unchanged. Restricted-picklist
  and length checks never reject (D-12).
- **D-19:** Total order for version ties: version, then deleted before active (a `_deleted` row
  wins over an active row with the same version), then period, `csv_id`, row. The order is
  documented in the README and resolved ties are counted in the report.

### Decided during plan verification (2026-11-26)
User decisions on three research open questions, taken after the plan checker flagged them. They
replace the planner's assumptions A-8, A-6 and A-3 in 18-08-PLAN.md.
- **D-20:** (was A-8) A winning index row whose `csv_id` is NULL aborts the load like D-09: the
  index promises a record that cannot be read. Non-zero exit, load state `failed`; the message
  names the object and the count only (no Id, no value). It is not a counted-and-continue warning
  and there is no `archive-index-no-csv` area.
- **D-21:** (was A-6) A CSV without a `SystemModstamp` column that holds more than one row for a
  winning Id aborts the load (the version cannot be verified; the loader refuses to guess). Same
  abort semantics as D-09; the message names the object, the store key and the count. A CSV
  without `SystemModstamp` that holds exactly one row per winning Id still loads, with the info
  line `archive-no-modstamp`.
- **D-22:** (was A-3, confirmed as planned) A winning row whose Id is not a valid 15- or
  18-character Id is not loaded; it is counted per object as the warning
  `UNSUPPORTED:archive-row-rejected`, the load continues, and `--strict` exits non-zero.

### Claude's Discretion
- Exact flag and environment-variable names for the index URL, the precise form of `--as-of`
  (ISO date versus datetime; a bare date means end of that day in UTC unless research finds a
  reason otherwise) and how the as-of bound maps to `objects.version` epoch seconds.
- What to do when the index holds more than one org Id (expected: require an explicit option and
  refuse to guess) and how the source description stored in the mode row is worded (no
  credentials, no bucket secrets).
- What happens when the index and a CSV disagree (a winning row the index promises is absent
  from the file): expected to be treated like D-09, an abort, since records would otherwise be
  missing silently.
- Names of the individual `UNSUPPORTED:archive-*` areas and of the info-level counters; the
  shape of the report beyond LOAD-08 (`--summary` and `--json` follow `check`).
- Representation of the load state in `_orglet.org_mode` (new column versus reuse of
  `loaded_at`), batch size, back-pressure, when indexes are built relative to the data, and
  `ANALYZE` at the end.
- Whether the `Archive-yyyyMM` (negative period) and same-second cross-period tie cases are
  covered by unit tests with hand-built index rows (the fixture does not contain them, Phase 16
  D-08).
- How the S3 store is tested (in-process stub, never MinIO in CI, per research).

</decisions>

<canonical_refs>
## Canonical References

**Downstream agents MUST read these before planning or implementing.**

### Requirements and roadmap
- `.planning/ROADMAP.md` § "Phase 18: Archive Loader" — goal, five success criteria, day-1 spike note
- `.planning/REQUIREMENTS.md` § "Archive loader" (LOAD-01..08) and ARCH-01 with its Phase 17 note
- `.planning/PROJECT.md` — constraints (public docs only, Level 1 data, `UNSUPPORTED:<area>`)

### Backup format
- `.planning/research/HEIMDALL-FORMAT.md` §1 storage layout, §2 record format, §3 index database,
  §4 files/blobs, "Consequences for orglet's archive loader"
- `examples/acme-archive/README.md` and `examples/acme-archive/index.sql` — the fixture the
  success criteria are measured against

### Research
- `.planning/research/SUMMARY.md` § D2, D3, D5, "Further disagreements" (CSV parser, lenient
  coercion), "Gaps to Address"
- `.planning/research/PITFALLS.md` § P1-P8, P11, P12, P19, P20, P22 — loader pitfalls; P20's
  resume checkpoint is rejected by D-08, the rest of P20 (streaming, batching, index timing) holds
- `.planning/research/STACK.md` — `csv-parse`, `pg-copy-streams`, `@aws-sdk/client-s3` versions
  and licences, the pglite `COPY` probe
- `.planning/research/ARCHITECTURE.md` — `IndexSource`, `ObjectStore`, sink and column-plan sketch

### Prior phase decisions
- `.planning/phases/17-archive-mode-read-only/17-CONTEXT.md` — D-08..D-18, D-21
- `.planning/phases/16-archive-fixture-generator/16-CONTEXT.md` — D-05..D-11, D-14
- `.planning/phases/15-files-model/15-CONTEXT.md` — blob store contract, `blobKey`, MD5 `Checksum`

</canonical_refs>

<code_context>
## Existing Code Insights

### Reusable Assets
- `packages/archive/src/org.ts` — `createArchiveOrg`, `readArchiveIdentity`; the loader's entry
  to an empty archive org
- `packages/archive/src/keys.ts`, `columns.ts`, `indexsql.ts` — key builders, period formatting,
  Heimdall column rule, index DDL and row types (`CsvFileRow`, `ObjectRow`, `BackupRunRow`)
- `packages/archive/src/csv.ts` — `parseBulkCsv` and `ArchiveCsvError` reasons; the reference for
  the differential test (D-16)
- `packages/archive/src/fsblobs.ts` — `FsBlobStore`, the read-only filesystem blob store; the S3
  store implements the same `BlobStore` interface
- `packages/schema` — `readOrgMode`/`writeOrgMode`/`markArchiveLoaded`/`dropOrgMode`,
  `BlobStoreConfig`, archive DDL planner, `planKeyPrefixes`/`reconcileKeyPrefixes`
  (`packages/schema/src/prefixes.ts`), `toCaseSafeId`
- `packages/engine/src/coerce.ts` — `normalizeDatetime` (shared by `archiveCoerce`, D-18)
- `test/archive.ts` (repo root), `TestDb.url` — test helpers from Phase 17

### Established Patterns
- CLI: `packages/cli/src/main.ts` holds `up`/`check`/`reset`; `check` has `--summary`/`--json`
  and warning lines prefixed `warning: `; `archive load` is the first two-word subcommand
- Tests run on pglite when `ORGLET_DATABASE_URL` is unset; Postgres-only tests use a skip with a
  printed reason
- Diagnostics are collected as warning strings with `UNSUPPORTED:<area>`; counts per area exist
  in `check`'s summary

### Integration Points
- `_orglet.org_mode` gains the load state (D-07); `prepareUp` in the CLI must refuse the failed
  state; `GET /orglet/status` and `check` report it
- `readonly.ts` `ROUTE_CLASSES` and the engine guard are untouched: the loader writes through its
  own sink with SQL, never through `DmlEngine` or HTTP
- README "## Archive mode (read-only)" gets the `archive load` usage, the tie order (D-19) and
  the reset-then-reload rule (D-08)

</code_context>

<specifics>
## Specific Ideas

- Every question was answered with the conservative option: refuse rather than replace, abort
  rather than skip, count rather than hide. When a detail is undecided, prefer the choice that
  can never silently lose or invent a record.
- Real-backup runs are made only by Johan in his own shell; nothing from a real backup enters the
  repo, tests or planning documents (P22).

</specifics>

<deferred>
## Deferred Ideas

- `--resume` with a per-file checkpoint table — rejected for v1.2 (D-08); revisit if real
  backups make full reloads impractical.
- `--replace` on a non-empty target — rejected (D-01).
- A side table preserving raw uncoercible values — rejected (D-11); it would hold personal data
  outside the modelled tables.
- Text columns for CSV fields the retrieve lacks — rejected (D-13).
- Skip flags for unreadable CSVs and a `--no-blob-check` switch — not built.
- Version pointer side table — LOAD-09 (v2).

### Reviewed Todos (not folded)
- "Archive UI shows the typed admin username instead of the archive reader" — UI work, belongs
  to Phase 20; matched on keywords only.

</deferred>

---

*Phase: 18-archive-loader*
*Context gathered: 2026-11-26*
