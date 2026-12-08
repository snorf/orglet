# Phase 18: Archive Loader - Research

**Researched:** 2026-11-26
**Domain:** streaming bulk load of a Heimdall backup (Postgres index + CSV object store) into an archive-mode orglet org
**Confidence:** HIGH for the spikes, the selection SQL, csv-parse and S3 stub behaviour (all run on 2026-11-26); MEDIUM for Heimdall-side semantics (read from the re-derived format notes, not re-verified against Heimdall source this session); LOW only where marked.

<user_constraints>
## User Constraints (from CONTEXT.md)

### Locked Decisions

#### Carried forward (locked in earlier phases, do not reopen)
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

#### Command contract and sources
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

#### Abort, commit and restart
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

#### Rows and values that do not fit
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

#### Loader internals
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

### Deferred Ideas (OUT OF SCOPE)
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
</user_constraints>

<phase_requirements>
## Phase Requirements

| ID | Description | Research Support |
|----|-------------|------------------|
| LOAD-01 | `orglet archive load` reads index + object store, loads latest version per record into an empty org, documented tie order, 15 -> 18 Ids | Selection SQL verified on the fixture (68 winners, 20 skipped); partition on `left(id,15)`; `normalizeId` at CSV boundary; store abstraction (fs + S3); CLI two-word subcommand |
| LOAD-02 | `--as-of` loads latest version with `SystemModstamp <= date`, persisted | `version <= floor(epoch(asOf))` (verified on fixture: as-of 1769000000 gives period-1 versions only); bare date = 23:59:59.999 UTC; persist via `OrgMode.asOf` |
| LOAD-03 | `_deleted` rows load as soft-deleted, only via `queryAll` | Winner rank puts `is_deleted` first among same-version rows; store `IsDeleted` from the CSV cell; fixture has 3 deleted winners |
| LOAD-04 | Custom-object key prefixes derived from Ids, reconciled before any row; conflict aborts | `SELECT object_name, left(id,3) ... GROUP BY` on the index; pure pre-flight with `planKeyPrefixes`/`parseKeyPrefixMapping`; pass `keyPrefixes` into `createArchiveOrg` (reorder suggestion below) |
| LOAD-05 | Lenient Bulk-CSV coercion; unfit rows, lacking columns counted, never echoed | `archiveCoerce` design, calendar-validity pitfall (`Date.parse("2026-02-31")` rolls over), numeric passes as text, csv-parse and pg error messages echo values (verified) |
| LOAD-06 | Dangling references counted per object and field | Post-load anti-join census (D2 = no FKs); per-field `NOT EXISTS` over modelled targets; `ANALYZE` first |
| LOAD-07 | Streaming, COPY sink + INSERT sink, identical-tables test, flat memory | COPY over pglite-socket fails on 0.5.15, 0.5.17 and 0.6.0 (verified) so both sinks stay; unnest INSERT sink verified; csv-parse heap flat at 5 MB for 400K x 80 columns |
| LOAD-08 | Per-object report, `--summary`/`--json`, non-zero exit on abort, no values | Report shape modelled on `check`; `Diagnostic`/`pushDiagnostic`; blob check by merge-join; sanitised error surface |
</phase_requirements>

## Summary

The phase is mostly orchestration over parts that already exist (`createArchiveOrg`, key builders, `FsBlobStore`, `normalizeId`, `normalizeDatetime`, `planKeyPrefixes`, the `Diagnostic` machinery). Four things had to be proved before planning and were run today in throwaway directories outside the repo: (1) COPY FROM STDIN still cannot work over pglite-socket (fails identically on pglite 0.5.15, 0.5.17 and 0.6.0 with `08P01 protocol synchronization was lost`), so the two-sink design stands and the identical-tables test is mandatory; (2) the winner-selection query from D-17 runs unchanged on pglite 0.5.15 and gives the expected fixture numbers; (3) `csv-parse` 7.0.3 streams in flat memory (5 MB heap at 400K rows x 80 columns, about 35K rows/s) but has three silent-corruption gaps relative to `parseBulkCsv` that the loader must close itself (CR kept in cells, missing final newline accepted, error messages echo cell content); (4) `@aws-sdk/client-s3` 3.1178.0 works against an in-process `node:http` stub (path-style, streaming `Body`, `ListObjectsV2`, `NoSuchKey` error name), so S3 needs no MinIO in CI.

The biggest planning trap found is a test-harness one: pglite-socket funnels all connections into one session, so an open index read transaction (the cursor D-17 needs) deadlocks any target-side transaction on the same pglite instance (verified: hang). The Heimdall index must therefore live in a second pglite instance in tests (`openPgliteDb()` twice), never as a second schema of the org's database. Production on real Postgres is unaffected.

**Primary recommendation:** Build `@orglet/archive` loader as: pre-flight (index sanity, org id, prefixes via the pure planner) -> `createArchiveOrg` with `loadState: 'loading'` -> one index cursor over the verified ranking query ordered by `(object_name, csv_id, id)` -> per object one target transaction, per CSV one streaming `csv-parse` pass with a guarded byte stream, `archiveCoerce`, and a `RowSink` (CopySink on Postgres, unnest InsertSink on pglite, chosen by a `version()` probe with `--sink` override) -> `ANALYZE` -> anti-join census -> merge-join blob check -> mark loaded.

## Project Constraints (from CLAUDE.md)

- TypeScript strict, Node 22, pnpm 10+ (`pnpm@12.6.0` pinned), Postgres 16, Fastify 5, vitest: no forked conventions. Note the interactive shell's default `node` is v18.20.8; Node 22 is at `~/.nvm/versions/node/v22.23.3/bin` (`.nvmrc` says 22). Prefix commands with that PATH.
- ESM `NodeNext`: relative imports carry `.js`; cross-package imports by `@orglet/*` name; each package has exactly one barrel `src/index.ts` with explicit named exports (values and types listed separately); `consistent-type-imports` is an error.
- Every source file opens with a `/** ... */` header explaining why it exists; comments explain Salesforce-specific reasoning only; tests co-located as `*.test.ts`; test names state the invariant (`test_refund_blocked_after_30_days` style).
- Errors: engine errors via the `Errors` factory; request-level `DmlError`; REST errors via `apiError`/`sendErrors`. For the loader: named `Error` subclass (pattern of `ArchiveOrgError`), diagnostics via `Diagnostic` + `pushDiagnostic` (`UNSUPPORTED:<area> <message>` strings). Warning lines printed as `warning: ...`; `console.error` for fatal; `--quiet` gates normal output (not errors, not `--json`).
- `UNSUPPORTED:<area>` convention is mandatory for anything not implemented; reuse an existing area where it is a variant. Existing archive areas: `archive-schema-kept`, `archive-cmdt-drift`.
- Legal/licensing: build from public docs and open-source SDK source only; every new dependency OSI-licensed (stated per candidate below); no behaviour diffing against a real org.
- Data: Level 1 only in repo and Claude context. The author runs real backups privately; nothing from a real backup enters repo, tests or planning docs (P22). Outbound requests carry only generic technical terms.
- Identity: repo-local git identity Johan Karlsteen <johan@karlsteen.com>; creating the GitHub repo and first push are confirmed with Johan (not relevant to this phase's code).
- GSD workflow: file edits go through a GSD command (`/gsd:execute-phase`).
- Existing conformance suites must stay green; Phase 17 tests and UAT stay valid (a never-loaded archive org still starts as today).

## Standard Stack

### Core (new dependencies of `@orglet/archive`)

| Library | Version (registry, 2026-11-26) | Licence | Purpose | Why standard |
|---------|--------------------------------|---------|---------|--------------|
| `csv-parse` | 7.0.3 | MIT | Streaming RFC 4180 parse (D-16) | ESM + bundled types; verified: flat heap, async-iterator back-pressure, strict errors with codes |
| `@aws-sdk/client-s3` | 3.1178.0 (STACK.md had 3.1161.0 on 11-03; use current) | Apache-2.0 (transitive tree sampled: 24 Apache-2.0, 1 MIT, 1 0BSD) | `GetObject`, `ListObjectsV2` | Default credential chain is the feature (D-03); Node >= 20; about 19 MB of `node_modules` (not 3.3 MB as STACK.md estimated) |
| `pg-copy-streams` | 7.0.0 | MIT | `COPY ... FROM STDIN` on real Postgres | Standard add-on to node-postgres; CJS with named and default ESM import both working (verified); no runtime dependencies |

### Dev dependencies

| Library | Version | Licence | Purpose |
|---------|---------|---------|---------|
| `@types/pg-copy-streams` | 1.2.5 | MIT | Types; compile under `NodeNext` + `verbatimModuleSyntax` is NOT yet verified (see Open Question 6) |

### Not added (and why)
- `pg-cursor`: the index cursor is plain SQL `DECLARE ... NO SCROLL CURSOR` / `FETCH n` over `pg`; one less dependency, works on pglite and Postgres.
- `@aws-sdk/lib-storage`, presigner, `aws-sdk-client-mock`, MinIO/LocalStack: reads only; the SDK is tested against an in-process `node:http` stub (verified).
- `csv-stringify`: the COPY sink writes CSV itself; the escaping rule is five lines (quote when the value contains `,`, `"`, `\n`, `\r`; never empty because empty means NULL).
- pglite bump: not required by this phase. The spike result is the same on 0.5.15, 0.5.17 and 0.6.0, so the repo may stay on 0.5.8 (a bump is the separate chore STACK.md describes; `pglite-socket` 0.2.18 pairs with 0.5.15, 0.2.20 with 0.5.17, 0.3.0 with 0.6.0).

### Alternatives considered

| Instead of | Could use | Tradeoff |
|------------|-----------|----------|
| `csv-parse` | extend `parseBulkCsv` to stream | Locked out by D-16; second hand-written state machine |
| Unnest INSERT sink | multi-row `VALUES` | 65,535-parameter ceiling (rows x columns; Contact-like tables have 90+ columns so about 700 rows per statement); `unnest` takes one array parameter per column with no row limit |
| Index cursor in one read transaction | keyset pages re-running the ranking | Ranking is a full window sort; re-running it per page is quadratic. Cursor is right; cost is the pglite constraint below |

**Installation (for the planner's task; not run by research):**
```bash
pnpm --filter @orglet/archive add csv-parse@7.0.3 @aws-sdk/client-s3@3.1178.0 pg-copy-streams@7.0.0
pnpm --filter @orglet/archive add -D @types/pg-copy-streams@1.2.5
```
Repo style uses carets for runtime libs; exact pins are also acceptable. Re-check `pnpm-lock.yaml` licences after install (all expected OSI).

**Version verification:** `npm view csv-parse version license` -> 7.0.3 MIT; `npm view pg-copy-streams` -> 7.0.0 MIT; `npm view @aws-sdk/client-s3` -> 3.1178.0 Apache-2.0; `npm view @types/pg-copy-streams version` -> 1.2.5; `@electric-sql/pglite` latest 0.6.0 (0.5.17 latest 0.5.x), `pglite-socket` 0.3.0. All on 2026-11-26.

## Day-1 spike result (D3): COPY on pglite

Run 2026-11-26 in throwaway directories under the session scratchpad, Node 22.23.3, `pg` 8.23.0, `pg-copy-streams` 7.0.0, pglite-socket paired with each pglite version, same shape as the repo harness (`PGLiteSocketServer({ db, port: 0, maxConnections: 10 })`, `pg` Pool/Client):

| pglite / socket | `COPY ... FROM STDIN (FORMAT csv)` via `pg-copy-streams` over the socket | In-process `COPY ... FROM '/dev/blob'` |
|-----------------|-------------------------------------------------------------|---------------------|
| 0.5.15 / 0.2.18 (PostgreSQL 18.6) | FAILS: `FATAL 08P01 terminating connection because protocol synchronization was lost`, even for 1 row; a 20,000-row run hung | works, 20,000 rows |
| 0.5.17 / 0.2.20 | same failure (1 row) | not run |
| 0.6.0 / 0.3.0 | same failure (1 row) | works, 20,000 rows |

**Conclusion (HIGH):** keep both sinks. The harness hands product code a `pg` connection over the socket, so the `/dev/blob` path is unreachable without forking product code for tests. The identical-tables test (LOAD-07) is therefore required, and it can only run in the Postgres CI job (`describe.skipIf(usingPglite)` with a printed skip reason, per the project's "skipped tests must be reported" rule).

Other facts from the same session:
- `SELECT version()` on pglite returns `PostgreSQL 18.6 (PGlite 0.5.15) on wasm32-unknown-emscripten ...`. Capability probe for sink selection: `/PGlite/.test(version)` -> InsertSink, else CopySink; plus `--sink auto|copy|insert` (and env var) override. This keeps `usingPglite` out of product code and does not crash a connection by trying COPY.
- Unnest INSERT with typed arrays (`$1::text[], $2::numeric[], $3::boolean[], $4::timestamptz[], $5::date[], $6::time[], $7::text[]`) loaded 100,000 rows in 0.74 s on in-process pglite; numeric `4999.123456789012345678` kept exactly (string in, string stored); text with quotes, newline and backslash round-tripped; NULL entries in arrays worked.
- **pglite-socket single session hazard (HIGH, verified by hang):** connection A in `BEGIN READ ONLY` with an open cursor, connection B issuing `BEGIN`/`INSERT` on the same pglite instance: B never returns. All connections share one backend session. Consequence: tests must put the Heimdall index in a second pglite instance (`openPgliteDb()` called twice; the fixture test already uses a separate `PGlite.create()` for `index.sql`). Real Postgres is unaffected (separate backends). The loader needs no pglite special-casing, but the README should say the index and target must be separate servers when the target is pglite.

## Architecture Patterns

### Recommended structure (all in `packages/archive/src`, one barrel)

```
packages/archive/src/
├── select.ts        # index source: org id check, prefix derivation, ranking cursor (SQL below)
├── objectstore.ts   # ObjectStore { open(key), list(prefix) }, FsObjectStore, S3ObjectStore (lazy SDK import)
├── s3blobs.ts       # S3BlobStore implements engine BlobStore (for `up`, D-03)
├── csvstream.ts     # guarded streaming reader (csv-parse + BOM/CR/final-newline/size guards, value-free errors)
├── coerce.ts        # archiveCoerce(field, cell) -> { value, diag? }, per-type, value-free
├── plan.ts          # per-CSV column plan: header -> matched | lacking | derived | duplicate
├── sink.ts          # RowSink interface, InsertSink (unnest), CopySink (pg-copy-streams), sink probe
├── blobcheck.ts     # merge-join of sorted store listing vs ContentVersion keys
├── census.ts        # dangling-reference anti-join census
├── load.ts          # orchestration, per-object transaction, state transitions, LoadReport
├── report.ts        # (or in cli) formatting; pure functions on LoadReport
└── *.test.ts
```
CLI: `packages/cli/src/main.ts` gains the two-word `archive load` branch (positionals `["archive","load"]` with the existing `parseArgs` options plus new ones); keep report formatting in `packages/cli/src/` beside `report.ts`, consuming a plain `LoadReport` object exported by `@orglet/archive`.

### Pattern 1: Winner selection in the index (D-17, D-19), verified

Partition key is `left(id, 15)`: the 15-character form is the case-sensitive identity of a record and is the prefix of every 18-character form, so no checksum logic is needed in SQL and a record present as 15 chars in one run and 18 in another still collapses to one group. Run on the fixture index with pglite 0.5.15 (68 winners, 3 deleted, 20 versions skipped, 88 index rows = 68 + 20, no ties):

```sql
-- Source: run 2026-11-26 against examples/acme-archive/index.sql on pglite 0.5.15
WITH ranked AS (
  SELECT o.object_name, o.id, o.csv_id, o.version, o.period,
         COALESCE(o.is_deleted, false) AS is_deleted,
         row_number() OVER (PARTITION BY o.object_name, left(o.id, 15)
           ORDER BY o.version DESC,
                    COALESCE(o.is_deleted, false) DESC,   -- D-19: deleted before active
                    (o.period < 0) ASC,                   -- live periods before Archive- runs
                    abs(o.period) DESC,                   -- later YYMM first
                    o.csv_id DESC NULLS LAST,
                    o.id DESC) AS rn,                     -- final key: makes the order total (15 vs 18 spelling)
         count(*) OVER (PARTITION BY o.object_name, left(o.id, 15)) AS versions,
         count(*) OVER (PARTITION BY o.object_name, left(o.id, 15), o.version) AS same_version
  FROM objects o
  WHERE o.org_id = $1 AND ($2::bigint IS NULL OR o.version <= $2)
)
SELECT object_name, csv_id, version, id, is_deleted, versions, same_version > 1 AS tied
FROM ranked WHERE rn = 1
ORDER BY object_name, csv_id, id
```
- `$2` is `floor(Date.parse(asOf)/1000)`; as-of applies at the index's 1-second resolution (SystemModstamp 12:00:00.700 has version 12:00:00). Document it.
- Skipped versions per record = `versions - 1`; resolved ties = winners with `tied`. Both come from this one query (no second scan).
- Rows with `csv_id IS NULL` cannot be read: count them as a diagnostic (`archive-index-no-csv`), do not abort; they rank last among equals.
- Stream it with `BEGIN READ ONLY ISOLATION LEVEL REPEATABLE READ; DECLARE c NO SCROLL CURSOR FOR <sql>; FETCH 20000 FROM c` until empty, on its own connection. REPEATABLE READ also gives a stable snapshot if Heimdall writes meanwhile. Needs a separate connection from the target writes (see the pglite hazard).
- Memory: per CSV the loader holds a `Map` of that file's winners (`id15|version` -> state), bounded by one file's record count (Heimdall: 50K-200K), not by the backup. Be honest in the test and docs about this bound.
- `period` ordering note: `YYMM` wraps in 2100; irrelevant now. The ordering treats negative periods (`Archive-yyyyMM`) as "after all live periods at equal version"; this is a documented choice, not a Heimdall fact (HEIMDALL-FORMAT section 1/3: negative = archive run).

### Pattern 2: Per-object flow with commit per object (D-06, D-09)

```
for each object in cursor order:
  modelled?  no -> tally winners as archive-object-unmodelled (name + count), do not read CSVs (D-14)
  BEGIN (target client)
    for each csv_id of the object with winners:
      open key = normalizeS3Path(csvfiles.s3path)          # missing -> abort naming object+key (D-09)
      stream rows -> match (id15, version) against the file's winner map -> archiveCoerce -> sink.write
      leftover winners after EOF -> abort (index promises a row the file lacks; same rule as D-09)
  COMMIT ; ANALYZE (cheap, per object)
after all objects: census, blob check, markLoaded(loadState 'loaded', loaded_at)
on any throw: ROLLBACK current object, set load_state 'failed' best-effort, exit 1
```
A winner match removes the key from the map. A second CSV row with the same `(id15, version)` is a within-file duplicate: keep the first, count it as a resolved tie (the "row" step of D-19; "later row wins" would need buffering and cannot be done with COPY).

### Pattern 3: Guarded CSV stream (D-16)

csv-parse alone is not equivalent to `parseBulkCsv`. Verified gaps and the guards to add (all in `csvstream.ts`):
1. `record_delimiter: "\n"` keeps `\r` inside cells (`"b\r"`): reject a CRLF file by checking the header's last cell for a trailing `\r` (-> `carriage-return`, same reason as `ArchiveCsvError`).
2. A file without final newline parses cleanly (`'a,b\n1,2'` -> OK), so a truncated upload that stops mid-last-field is silent corruption. Wrap the source in a pass-through that remembers the last byte; after the parser ends, require `0x0A` (-> `missing-final-newline`).
3. Empty input yields zero records, not an error: treat as `empty`.
4. Ragged row -> `CSV_RECORD_INCONSISTENT_FIELDS_LENGTH` (strict, matches `ragged-row`); unterminated quote at EOF -> `CSV_QUOTE_NOT_CLOSED` (matches `unterminated-quote`); a stray `"` mid-field -> `INVALID_OPENING_QUOTE` where `parseBulkCsv` keeps it literally (divergence: decide strict vs `relax_quotes` and pin it in the differential test; Salesforce never emits stray quotes, strict is safer).
5. **csv-parse error messages echo cell content** (`Invalid Opening Quote: ... value is "x"`): never print `err.message`; map `err.code` + line number to an `ArchiveCsvError` with a fixed reason (D-15).
6. `max_record_size` (for example 64 MiB) so an unterminated quote cannot eat memory (a long-text field can be 131,072 characters; 64 MiB leaves ample headroom).
7. Use array mode (`columns: false`) and map by header index yourself: one header can repeat per file or vary across periods, the plan is per CSV (cache by header string).
8. UTF-8: Node decoding replaces invalid bytes with U+FFFD silently (LOW confidence it matters; Salesforce text is valid UTF-8). Note it, do not build for it.

```ts
// Source: verified behaviour, csv-parse 7.0.3 (ESM), Node 22 — sketch, not final code
import { parse } from "csv-parse";
const parser = source.pipe(guard).pipe(parse({ bom: true, record_delimiter: "\n", relax_column_count: false, max_record_size: 64 * 1024 * 1024 }));
for await (const row of parser) { /* row: string[] ; first row is the header */ }
// afterwards: guard.lastByte === 0x0a else throw new ArchiveCsvError(line, "missing-final-newline")
```

### Pattern 4: RowSink with two implementations (D-03/research D3)

```ts
interface RowSink {
  /** Rows are already coerced: string | null per column, typed by the column plan. */
  write(client: PoolClient, table: string, columns: ColumnPlan[], rows: (string | null)[][]): Promise<void>;
  flush(): Promise<void>;
}
```
- **InsertSink:** `INSERT INTO t (cols) SELECT * FROM unnest($1::text[], $2::numeric[], ...)` with one array per column and the column's archive SQL type as the cast (`archiveSqlTypeFor`: text, boolean, numeric, date, timestamptz, time). Batch 2,000-5,000 rows (not parameter-limited). Values stay strings: numerics are validated by regex and passed as text, never via a JS number (kept `4999.123456789012345678` exactly).
- **CopySink:** `client.query(copy.from('COPY "t" ("c1",...) FROM STDIN WITH (FORMAT csv)'))` + `pipeline(Readable.from(csvLines), stream)` inside the object's transaction on the same checked-out client. Empty unquoted = NULL (every empty cell is NULL, so there is no empty-string ambiguity). Await `pipeline`, not `finish`. A COPY error aborts the statement, so coerce first.
- Both receive identical, already-coerced values; the only difference under test is transport. Quote identifiers with `quote()`; column names from `columnName()` (lowercase, 63-byte rule via `identifier()`).
- NUL characters (`\u0000`) in a text cell break both sinks (Postgres text cannot hold them): `archiveCoerce` must turn such a cell into NULL plus an `archive-uncoercible` count.

### Pattern 5: Blob check by merge-join (D-04) — memory flat

Listing `files/` once is mandated; holding every key in a `Set` costs about 100 bytes per distinct blob (10M blobs is about 1 GB). Both S3 `ListObjectsV2` (UTF-8 binary key order) and a sorted-`readdir` walk of `files/<4>/<name>` yield keys in the same lexicographic order, so merge them against `SELECT <key>, count(*) FROM contentversion WHERE checksum IS NOT NULL GROUP BY 1 ORDER BY 1 COLLATE "C"` where `<key>` is built in SQL as `'files/' || left(checksum,4) || '/' || checksum || CASE WHEN coalesce(fileextension,'') = '' THEN '' ELSE '.' || fileextension END`. Counts are per ContentVersion row (references), not per distinct blob; report both if cheap. A checksum or extension that `blobKey()` rejects counts as missing (reason `invalid-key`), never throws. Simple fallback if the planner prefers: in-memory `Set` guarded by a documented size note. Prefix for the listing is `<store prefix>/OrgId=<orgId>/Period=0/files/`.

### Pattern 6: Key-prefix derivation before any DDL (D-10, LOAD-04)

- Derive from the index, not the CSVs: `SELECT object_name, left(id,3) AS p, count(*) FROM objects WHERE org_id = $1 GROUP BY 1,2` (all versions, so the result does not depend on `--as-of`).
- For each modelled custom object (not standard, not `__mdt`) with exactly one prefix build the mapping; two prefixes for one object -> abort (`planKeyPrefixes` throws "ambiguous" in its own words, but only with `observed`; do the check in the loader or feed `observed`). Standard objects with a null baseline prefix: informational line only.
- Validate with the pure functions before touching the database: `parseKeyPrefixMapping(raw, schema)` then `planKeyPrefixes({ custom, standard, persisted, observed: new Map(), mapping })`. `persisted` = rows of `_orglet.key_prefixes` for the org (after a plain `reset` they survive: `dropKeyPrefixes` only runs with `--drop-prefixes`), so a reload against a different backup can conflict; the existing `KEY_PREFIX_HINT` text covers it.
- **Suggested small change to Phase 17 code:** `createArchiveOrg` currently writes the mode row first, then reconciles prefixes, then migrates. A prefix conflict therefore leaves a mode row and no tables. Moving `reconcileKeyPrefixes` before `writeOrgMode` (it is one rolled-back transaction, leaves nothing behind) makes the conflict abort genuinely write-free (D-10 "aborts before any row is written"). If the planner leaves the order alone, a conflict leaves the org in `failed` state and the user must reset; acceptable but worse. Check `org.test.ts` for order assertions before changing.
- `__mdt` objects are seeded once by `createArchiveOrg` (D-17 Phase 17): skip them in the loader and count under an info/UNSUPPORTED line rather than writing rows beside the seeded ones (open question 5).

### Pattern 7: Load state in `_orglet.org_mode` (D-07)

Add a nullable `load_state text` column (`NULL` = created/never loaded, `loading`, `failed`, `loaded`; `loaded_at` still set last). Existing databases already have the Phase 17 table, and `CREATE TABLE IF NOT EXISTS` will not add a column: run `ALTER TABLE ... ADD COLUMN IF NOT EXISTS load_state text` in `ensureOrgModeTable`/`writeOrgMode`, and make `readOrgMode` tolerate its absence (never creates tables) by reading it as `to_jsonb(m) ->> 'load_state'` from the row, which yields NULL on an old table. `createArchiveOrg` should accept the initial state (`loading` for the loader) so the row is born in the refused state; Phase 17 callers keep NULL. `prepareUp` refuses `loading`/`failed` with the reset instruction; `/orglet/status`, `check` (`modeLine`, `modeJson`) and the UI banner report it. The existing `loaded` booleans in `misc.ts`, `main.ts` and `index.html` derive from `loadedAt`; keep `loadedAt` authoritative for "loaded" and add `loadState` as an additional field.

### Pattern 8: Object store and `--store` (D-02, D-03)

- `ObjectStore`: `open(key): Promise<Readable>` (throws a typed not-found), `list(prefix): AsyncIterable<string>` in key order. `FsObjectStore(root)`: resolve every key under the root, reject `..`/absolute (index `s3path` is untrusted input; mirror the check in `FsBlobStore`). `S3ObjectStore({bucket, prefix, endpoint?})`.
- `normalizeS3Path(s3path)`: strip an optional `s3://<bucket>/` prefix and a leading `/` (Heimdall's reader does the first; HEIMDALL-FORMAT section 3). Not in `keys.ts` yet.
- S3 client (verified against a stub with SDK 3.1178.0):
```ts
// Source: run 2026-11-26 (node:http stub, path-style) ; checksum option semantics: AWS SDK data-integrity docs
const client = new S3Client({
  region: process.env.AWS_REGION ?? "us-east-1",     // SDK requires a region; any value works for custom endpoints
  ...(endpoint ? { endpoint, forcePathStyle: true } : {}),
  ...(endpoint ? { responseChecksumValidation: "WHEN_REQUIRED", requestChecksumCalculation: "WHEN_REQUIRED" } : {}),
});
const { Body } = await client.send(new GetObjectCommand({ Bucket, Key }));   // Body is a Node Readable
```
  The default sends `x-amz-checksum-mode: ENABLED` on every GetObject (seen in the stub log); third-party S3-compatible stores are reported (Go and Java SDK threads, not JS v3) to reject that header, so set both options to `WHEN_REQUIRED` when `--s3-endpoint` is given (MEDIUM: the failure mode is documented for other SDKs; the JS option names exist in 3.1178.0 type definitions). No credentials in code: the default chain finds them. `NoSuchKey` surfaces as `err.name === "NoSuchKey"` with HTTP 404 (verified).
- `--s3-endpoint` must be validated as a URL without userinfo (`user:pass@host`), and the persisted `blob_store` JSON must carry only `{ kind: "s3", bucket, prefix?, endpoint?, region? }` (extend `BlobStoreConfig`/`parseBlobStore`, which today accepts `kind: "fs"` only). Never persist or print credentials, never print the bucket in `/orglet/status` (already never exposes blob-store config).
- `S3BlobStore implements BlobStore` (engine interface: `kind: "external"`, `put` rejects with `readOnlyArchive()`, `open` returns `{ stream, size }` or `undefined`): `NoSuchKey`/404 -> `undefined` (the 404 path of FILE-09); any other error (credentials, network) must not be mapped to "missing" - rethrow with a value-free diagnostic. Destroy `Body` if the HTTP client aborts. Import the SDK lazily (`await import("@aws-sdk/client-s3")`) so fs archives and `check` do not load it.
- Mode-row `source` text: generic, no org id, bucket, path or index host, for example `heimdall backup (fs store)` / `(s3 store)`; it is shown unauthenticated by `/orglet/status`.

### Anti-patterns to avoid
- **Holding the index read transaction and a target transaction on one pglite instance** (deadlocks, verified).
- **Printing `err.message`/`err.detail` from `csv-parse` or `pg`**: csv-parse echoes cell values (verified); Postgres messages echo values (`invalid input syntax for type numeric: "..."`, `Key (id)=(...)`). Print `code`, `table`, `column`, `constraint`, object name, store key, counts. Add a test that drives every abort path with a sentinel cell and asserts the sentinel is absent from stdout, stderr and `--json`.
- **Passing numerics through JS `number`** (loses digits beyond 2^53); the archive column is unconstrained `numeric`, pass the validated text.
- **Trusting `Date.parse` for calendar validity** (see Pitfall 3).
- **Deriving paths from file names**, **creating columns for CSV columns the retrieve lacks** (D-13), **writing through `DmlEngine`/HTTP** (`ROUTE_CLASSES` and the engine guard stay untouched).

## Don't Hand-Roll

| Problem | Don't build | Use instead | Why |
|---------|-------------|-------------|-----|
| Streaming CSV parsing | A second state machine | `csv-parse` + the guards above | Quoted newlines, doubled quotes, BOM, back-pressure are covered; guards close the three verified gaps |
| S3 access and credentials | SigV4 / XML listing | `@aws-sdk/client-s3` default chain | D-03 requires the standard chain (env, profile, SSO, web identity) |
| Postgres COPY framing | CopyData protocol | `pg-copy-streams` | Protocol framing and completion semantics |
| Key-prefix conflict logic | New conflict detector | `parseKeyPrefixMapping` + `planKeyPrefixes` / `reconcileKeyPrefixes` | Pass 1/1b/2 precedence, m-range rules, persisted/standard collision all exist and are tested |
| Datetime normalisation, Id 15 -> 18 | New normalisers | `normalizeDatetime` (engine), `normalizeId` (schema) | Locked by D-18; but add the calendar-validity check before them |
| Diagnostics | A new warning type | `Diagnostic` + `pushDiagnostic` + `formatDiagnostic` | Already yields the `UNSUPPORTED:<area> <message>` string and the structured twin the report counts |
| Per-record "latest version" | JS-side grouping/sort | The ranking SQL | Sorting 10M rows in Node is the memory cliff D-17 avoids |
| Archive DDL / mode row | New creation path | `createArchiveOrg` + `writeOrgMode` | Phase 17 D-16; extend with `loadState`, do not fork |

**Key insight:** the loader's job is selection, strictness about what it prints, and honest counting. Every piece of real machinery (parsing, S3, COPY, prefixes, diagnostics) already exists as a library or repo function; hand-rolled code is where silent loss or value leaks come from.

## Common Pitfalls

### Pitfall 1: pglite harness deadlock between index and target
**What goes wrong:** the index cursor transaction and the per-object target transaction on the same pglite hang forever.
**Why:** pglite-socket multiplexes all connections onto one backend session (verified hang; also the reason for `test/db.ts` notes).
**How to avoid:** tests open a second pglite for the index (`openPgliteDb()` twice); in the Postgres CI job also use a second pglite for the index (the generator already uses `openPgliteDb` so it never writes into CI Postgres), so no `--index-schema` flag is needed. Document "index and target on separate servers when the target is pglite".
**Warning signs:** a loader test that never times out until vitest's 30 s limit.

### Pitfall 2: csv-parse looks equivalent and is not
**What goes wrong:** CRLF files keep `\r` in cells; a file cut mid-field loads a truncated value; error text leaks values.
**How to avoid:** the guards in Pattern 3 and a differential test (below) that includes each divergence explicitly.
**Warning signs:** last column values ending in `\r`; row counts match but a long-text value is short.

### Pitfall 3: `Date.parse` rolls impossible dates over
**What goes wrong:** `Date.parse("2026-02-31")` is a valid number (1 March 3 UTC, verified: 1772496000000), and `Date.parse("2026-02-31T10:00:00Z")` too. The engine's `DATE_RE` + `Date.parse` and `normalizeDatetime` therefore accept 31 February and shift it to March, which is invented data.
**How to avoid:** `archiveCoerce` validates the calendar before delegating: parse `YYYY-MM-DD` parts, round-trip through `Date.UTC` and compare year/month/day; for datetimes validate the date part first. Do not change the strict engine coercer (D-18). Add a golden test with `2026-02-31` and `2026-13-01` -> NULL plus count.

### Pitfall 4: The `Name` column of Contact/User
**What goes wrong:** the fixture's Contact and User CSVs carry a `Name` column whose field is the virtual compound `Name` (no table column). Verified by diffing every fixture CSV header against the archive column plan: `Name` is the only CSV column without a table column (Contact, User); `Account` and `ContentVersion` each lack one table column in the CSV (`VersionData` bytea; Heimdall excludes base64). A naive D-13 diagnostic would raise a warning per Contact/User load for a value that is derivable from `FirstName`/`LastName`.
**How to avoid:** classify CSV columns per file: matched, derived (field exists but is virtual: `isVirtual`), lacking (no field at all). Count derived columns at info level (they lose nothing), lacking columns as `UNSUPPORTED:archive-column` (name + affected row count, D-13). Mark this classification as a planner decision to confirm with Johan.

### Pitfall 5: Ids that cannot be a primary key
**What goes wrong:** a winning row whose `Id` is malformed (wrong length, bad 18-char checksum) cannot be NULLed (primary key).
**How to avoid:** the row is rejected and counted (`archive-row-rejected` with reason `bad-id`, per object); it is still a loaded-vs-promised mismatch, so surface it in the report totals. Use `normalizeId` (case-insensitive checksum compare) for valid 15/18 forms. Matching winners uses `left(id,15)` on both sides so a bad checksum still matches the winner and is then rejected loudly instead of leaving an "unmatched winner" abort.

### Pitfall 6: Re-load after reset keeps key prefixes
`orglet reset` without `--drop-prefixes` leaves `_orglet.key_prefixes` rows; a reload from the same backup agrees with them, a reload from a different backup can conflict (`planKeyPrefixes` pass 1b). Say so in the abort hint (`--drop-prefixes` exists).

### Pitfall 7: Indexes exist during the load
`createArchiveOrg` creates the non-unique lookup/external-id indexes with the tables, so every batch maintains them. Acceptable for v1.2 (leave as is; decision is Claude's discretion); run `ANALYZE` after each object's commit so the census anti-joins use hash joins. Do not add a drop-and-recreate step unless measurement on a large generated set shows it is needed.

### Pitfall 8: Same-file duplicates and the "row" tie
COPY cannot do `ON CONFLICT`. Duplicate `(Id, version)` rows inside one CSV are resolved by keeping the first and counting; a duplicate `Id` at a different version inside the same file loads only the matching winner version. State this in the README next to the tie order.

### Pitfall 9: SystemModstamp missing from a header
Heimdall falls back to `CreatedDate` for ordering when an object has no `SystemModstamp`; what `objects.version` holds then is not documented in the format notes (LOW). If a CSV has no `SystemModstamp` column, match winners on `id15` only (one winner per csv_id expected) and count it. Confirm with Johan whether real backups contain such objects.

### Pitfall 10: Memory claims
The per-file winner map grows with the file's record count. The honest invariant for the test and README: no row buffering, no per-file text buffering, heap independent of file size apart from one file's id map; a 4x larger file of the same shape must not grow heap in proportion to row *content*.

## Code Examples

### Streaming guard sketch (value-free errors)
```ts
// Source: verified behaviours, csv-parse 7.0.3
function toArchiveError(err: unknown, line: number): ArchiveCsvError {
  const code = (err as { code?: string }).code;
  const reason =
    code === "CSV_RECORD_INCONSISTENT_FIELDS_LENGTH" ? "ragged-row"
    : code === "CSV_QUOTE_NOT_CLOSED" ? "unterminated-quote"
    : "malformed";            // INVALID_OPENING_QUOTE etc.; never err.message
  return new ArchiveCsvError(line, reason);
}
```
(`ArchiveCsvReason` needs a new member for the cases `parseBulkCsv` has no name for, for example `"malformed"` and `"too-large"`.)

### Anti-join census for one reference field
```sql
-- single target
SELECT count(*)::int FROM "org"."contact" c
WHERE c."accountid" IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM "org"."account" t WHERE t."id" = c."accountid");
-- polymorphic: AND NOT EXISTS (...) per modelled target in field.referenceTo
```
Run after all objects commit and after `ANALYZE`. Soft-deleted parents exist as rows, so they are not dangling. Count only `Lookup`/`MasterDetail` fields with a column. References whose targets are unmodelled objects are dangling by definition (D-14). Output is one line per (object, field) with a non-zero count; `--summary` collapses to the area total.

### Mode-state read tolerant of the old table
```sql
SELECT mode, ..., to_jsonb(m) ->> 'load_state' AS load_state FROM "_orglet"."org_mode" m WHERE org_schema = $1
```
(Planner to verify on both engines; plain Postgres/pglite JSON operators.)

### `--as-of` parsing
```ts
// bare date -> end of that day UTC; everything else via normalizeDatetime; persist the normalised form
const normalized = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? normalizeDatetime(`${raw}T23:59:59.999+0000`) : normalizeDatetime(raw);
const versionBound = Math.floor(Date.parse(normalized!.replace(/\+0000$/, "Z")) / 1000);   // index resolution is seconds
```
Reject an invalid or calendar-impossible input before connecting anywhere.

## State of the Art

| Old approach | Current approach | Changed | Impact |
|--------------|------------------|---------|--------|
| STACK.md: pglite 0.5.8, socket 0.2.11, COPY unverified on newer | Re-probed on 0.5.15, 0.5.17, 0.6.0: same failure | 2026-11-26 | Two sinks stay; no reason to bump pglite for this phase |
| STACK.md: SDK 3.1161.0, about 3.3 MB | 3.1178.0, about 19 MB installed | 2026-11-26 | Keep SDK confined to `@orglet/archive` and lazily imported |
| SDK default checksum behaviour | `GetObject` sends `x-amz-checksum-mode: ENABLED` by default | recent SDK majors | Set `WHEN_REQUIRED` for custom endpoints |
| PITFALLS P7 stage-then-merge | Superseded by D-17 (select in index, write straight) | 2026-11-26 | No staging table, no `pg_input_is_valid` question |
| PITFALLS P20 resume checkpoint | Rejected by D-08 | 2026-11-26 | Streaming/batching/index-timing advice still holds |

**Deprecated/outdated within the repo docs:** STACK.md "second pglite schema is enough for the index in tests" (true on Postgres, false on pglite-socket: see Pitfall 1); STACK.md "single transaction per load" (replaced by D-06).

## Open Questions

1. **Within-file duplicate `(Id, version)` direction**
   - Known: D-19 lists "row" last in the order without direction; COPY cannot upsert; the index primary key makes such duplicates unlikely.
   - Recommendation: first row wins, duplicates counted as resolved ties, documented. Planner confirms.
2. **Derived `Name` column severity (Pitfall 4)**
   - Recommendation: info-level "derived, not stored", not a warning. Needs a one-line confirmation because D-13 literally says "a CSV column the retrieve lacks".
3. **Winner with unusable Id (Pitfall 5)**
   - Recommendation: reject row, count `archive-row-rejected`, do not abort. Alternative: abort. The conservative CONTEXT stance ("count rather than hide") supports counting.
4. **Org id selection:** more than one `org_id` in the index -> refuse and require `--org-id`; error prints only the count (an org Id is an Organization record Id, treat as data under D-15). Fine for the planner to adopt as is.
5. **`__mdt` rows in the index:** Heimdall does not normally back them up; if present, skip and count rather than loading beside the seeded rows. Confirm.
6. **`pg-copy-streams` types under `NodeNext` + `verbatimModuleSyntax`:** runtime import verified (default and named); the `@types` compile is not verified. Make "compile and lint clean" an early task; fall back to `createRequire` only if needed.
7. **`SystemModstamp`-less objects (Pitfall 9)** and the real `objects.version` source for them: unverified, LOW.
8. **Heimdall `version` floor vs round:** the fixture generator floors; real Heimdall rounding is MEDIUM (format notes say epoch seconds). Johan's private run is the validation.
9. **Failed `backup_runs`:** a Failed run for an object means its backup may be incomplete (the fixture's `ContentDocumentLink` has one with no CSV). Optional info-level line per object with Failed runs (`archive-backup-run-failed`); not required by LOAD-*, cheap, recommended.
10. **Report on abort:** print what was counted so far (names and counts only) or just the abort line. Recommend abort line plus partial per-object totals, nothing else.

## Environment Availability

| Dependency | Required by | Available | Version | Fallback |
|------------|-------------|-----------|---------|----------|
| Node 22 | whole repo | Yes (not default) | v22.23.3 at `~/.nvm/versions/node/v22.23.3/bin`; interactive default is v18.20.8 | `nvm use` (repo has `.nvmrc` = 22) |
| pnpm | install, tests | Yes | 12.6.0 | none needed |
| pglite (in repo) | default test engine | Yes | 0.5.8 pinned (0.5.15/0.5.17/0.6.0 probed separately) | none needed |
| Postgres 16 | COPY sink, identical-tables test, `test-postgres` CI job | No (nothing on port 5433; `docker` is the podman shim) | n/a | `pnpm db:up` (docker compose, host port 5433); until then the identical-tables test is skipped with a printed reason locally and runs in CI |
| AWS credentials / network S3 | real S3 only | No | n/a | not needed: tests use an in-process `node:http` S3 stub |
| MinIO / LocalStack | not used | n/a | n/a | by design |

**Missing with fallback:** Postgres 16 locally (start with `pnpm db:up` when the planner schedules the COPY leg; not started by research).
**Missing, blocking:** none.

## Validation Architecture

### Test Framework

| Property | Value |
|----------|-------|
| Framework | vitest 3.2.7 (root `vitest.config.ts`, aliases `@orglet/*` to `src/index.ts`, `testTimeout` 30 s, `hookTimeout` 60 s) |
| Config file | `vitest.config.ts` (root; no per-package config; `maxWorkers: 3` when `ORGLET_DATABASE_URL` set) |
| Engine switch | `ORGLET_DATABASE_URL` unset -> per-file pglite behind pglite-socket (`test/db.ts` `openTestDb`); set -> Postgres; `openPgliteDb()` always pglite; `usingPglite` export |
| Quick run command | `pnpm vitest run packages/archive` (use Node 22) |
| Full suite command | `pnpm test` (and with `ORGLET_DATABASE_URL=postgres://orglet:orglet@localhost:5433/orglet` for the Postgres leg after `pnpm db:up`) |
| Also gates | `pnpm build`, `pnpm lint`, `pnpm typecheck:scripts`, conformance suites unchanged |

### Phase Requirements -> Test Map

| Req | Behaviour (invariant in the test name) | Test type | Automated command | File exists? |
|-----|-----------------------------------------|-----------|-------------------|--------------|
| LOAD-01 | `latest_version_of_every_record_is_loaded_with_ids_normalised_to_18` (fixture counts: 68 winners, 20 skipped) | integration (pglite) | `pnpm vitest run packages/archive/src/load.test.ts` | No: Wave 0 |
| LOAD-01 | `tie_order_is_version_then_deleted_then_live_period_then_csv_id_then_id` on hand-built index rows incl. negative period, same-second cross-period, 15 vs 18 duplicate | unit (pglite index) | `pnpm vitest run packages/archive/src/select.test.ts` | No: Wave 0 |
| LOAD-01 | `load_reset_load_gives_identical_table_hashes` (per-table `md5(string_agg(t::text ORDER BY id))`) | integration | `pnpm vitest run packages/archive/src/load.test.ts` | No: Wave 0 |
| LOAD-02 | `as_of_loads_latest_version_not_after_date_and_persists_it` (bare date = 23:59:59 UTC; fixture 1769000000 case) | integration | same | No: Wave 0 |
| LOAD-03 | `deleted_winner_row_is_invisible_to_query_and_visible_to_queryall` | integration (engine/SQL `isdeleted`) | same | No: Wave 0 |
| LOAD-04 | `prefix_conflict_aborts_before_any_table_or_row_exists`; ambiguous two-prefix object; mapping applied to persisted rows | unit + integration | `pnpm vitest run packages/archive/src/prefixes-preflight.test.ts` | No: Wave 0 |
| LOAD-05 | golden strings per type (`+0000`, `+0100`, `-0500`, `Z`, no-ms, `2026-02-31`, `True`, `1.0E3`, NUL char, empty vs null) | unit | `pnpm vitest run packages/archive/src/coerce.test.ts` | No: Wave 0 |
| LOAD-05 | `csv_columns_the_retrieve_lacks_are_counted_per_field_with_row_counts`; reordered/mixed-case headers; derived `Name` | unit + fixture variants | `pnpm vitest run packages/archive/src/plan.test.ts` | No: Wave 0 |
| LOAD-05/D-15 | `no_cell_value_or_record_id_appears_in_any_output_mode` (sentinel in bad cell; every abort path; stdout, stderr, `--json`, `--summary`) | integration (CLI in-process) | `pnpm vitest run packages/cli/src/archive-load.test.ts` | No: Wave 0 |
| LOAD-06 | `dangling_references_are_counted_per_object_and_field_and_never_nulled` (fixture OwnerId to absent users; unmodelled polymorphic prefix) | integration | `pnpm vitest run packages/archive/src/census.test.ts` | No: Wave 0 |
| LOAD-07 | `insert_sink_and_copy_sink_produce_identical_tables` (hash compare, all fixture objects) | integration, Postgres only (`describe.skipIf(usingPglite)`, printed reason) | `ORGLET_DATABASE_URL=... pnpm vitest run packages/archive/src/sink.test.ts` | No: Wave 0 |
| LOAD-07 | `reader_never_runs_more_than_one_batch_ahead_of_the_sink` (back-pressure, GC-independent) and a coarse 1x vs 4x row-count heap check (`v8.setFlagsFromString("--expose-gc")` guarded) | unit | `pnpm vitest run packages/archive/src/csvstream.test.ts` | No: Wave 0 |
| LOAD-07 | `csv_stream_equals_parse_bulk_csv_on_fixture_and_documented_edge_cases` (BOM, quoting, ragged, line endings, divergences pinned) | differential unit | same file | No: Wave 0 |
| LOAD-08 | report per object (loaded, deleted, skipped, ties, dangling, blobs resolved/missing); `--summary` has no names; `--json` parses; abort exits 1; `--strict` | CLI in-process | `pnpm vitest run packages/cli/src/archive-load.test.ts` | No: Wave 0 |
| D-04 | `blob_check_counts_resolved_and_missing_without_aborting` (fixture has 4 blobs; add a missing and an `invalid-key` case) over fs store and over S3 stub | unit/integration | `pnpm vitest run packages/archive/src/blobcheck.test.ts` | No: Wave 0 |
| D-02/03 | S3 store against in-process `node:http` stub: open, list pagination, `NoSuchKey`, endpoint userinfo refusal, no credential persisted | unit | `pnpm vitest run packages/archive/src/s3store.test.ts` | No: Wave 0 |
| D-06/07/08/09 | state machine: `loading` -> `failed` on abort, `up` refuses `loading`/`failed` and starts `created`; missing CSV and unmatched winner abort naming object+key; old `org_mode` table without `load_state` still reads | integration | `pnpm vitest run packages/schema/src/modes.test.ts packages/cli/src/archive-up.test.ts` | Existing files, extend |
| D-01 | non-empty target refused with the reset pointer | integration | `pnpm vitest run packages/archive/src/org.test.ts` | Existing, extend |

### Sampling Rate
- **Per task commit:** `pnpm vitest run packages/archive` (plus the touched package's file).
- **Per wave merge:** `pnpm build && pnpm lint && pnpm test` on pglite; the Postgres leg (`ORGLET_DATABASE_URL`) at least once per phase before the gate because of the COPY sink and identical-tables test.
- **Phase gate:** full suite green on pglite and Postgres, conformance suites unchanged, `pnpm archive-fixture:check` still exit 0, before `/gsd:verify-work`.

### Wave 0 Gaps
- [ ] `packages/archive/src/{select,coerce,plan,csvstream,sink,blobcheck,census,s3store,load}.test.ts` and `packages/cli/src/archive-load.test.ts` - none exist.
- [ ] Test helper: open a second pglite for the index and load `examples/acme-archive/index.sql` into it (extend `test/archive.ts`; do not use a second schema of the org database).
- [ ] Helper `indexFromRows(rows: IndexRows)` using `renderIndexSql` for hand-built tie/negative-period/15-vs-18 cases (the fixture has none of them, Phase 16 D-08).
- [ ] Hand-written adversarial CSV set (BOM, CRLF, truncated, stray quote, NUL cell, `2026-02-31`, bad Id checksum, sentinel strings) kept tiny and independent of the generator (PITFALLS P23 circularity warning).
- [ ] In-process S3 stub (`node:http`) helper, 30 lines, proven in the 2026-11-26 spike.
- [ ] Framework install: none (vitest present); new runtime deps listed under Installation.

## Sources

### Primary (HIGH confidence)
- Local experiments, 2026-11-26 (Node 22.23.3, throwaway dirs under the session scratchpad, nothing installed in the repo): COPY STDIN over pglite-socket on 0.5.15/0.5.17/0.6.0; `/dev/blob` on 0.5.15/0.6.0; unnest INSERT sink; single-session deadlock; winner SQL on `examples/acme-archive/index.sql`; csv-parse 7.0.3 behaviours and benchmark; `@aws-sdk/client-s3` 3.1178.0 against a `node:http` stub; `Date.parse` rollover; fixture CSV header vs archive column plan.
- npm registry, 2026-11-26: `csv-parse` 7.0.3 MIT; `pg-copy-streams` 7.0.0 MIT; `@aws-sdk/client-s3` 3.1178.0 Apache-2.0; `@types/pg-copy-streams` 1.2.5; `@electric-sql/pglite` 0.5.17 / 0.6.0; `pglite-socket` 0.2.18 / 0.2.20 / 0.3.0 and their peer pairings.
- Repo reads: `packages/archive/src/{org,csv,keys,columns,indexsql,fsblobs}.ts`, `packages/schema/src/{modes,prefixes,ddl,columns,ids,db}.ts`, `packages/engine/src/{coerce,blobs}.ts`, `packages/cli/src/main.ts`, `packages/metadata/src/{types,frozen,diagnostics}.ts`, `test/{db,archive}.ts`, `examples/acme-archive/{README.md,index.sql}`, `.planning/research/{HEIMDALL-FORMAT,STACK,ARCHITECTURE,PITFALLS}.md`.
- csv-parse options page https://csv.js.org/parse/options/ and async-iterator page https://csv.js.org/parse/api/async_iterator/ (defaults and API shape).

### Secondary (MEDIUM confidence)
- AWS SDK data integrity protections https://docs.aws.amazon.com/sdkref/latest/guide/feature-dataintegrity.html and reports of third-party S3-compatible stores rejecting the default checksum header (Go SDK v2 GitLab MR, Java SDK write-up); the JS v3 option names were confirmed in the installed 3.1178.0 type definitions but the failure on a specific third-party store was not reproduced.
- HEIMDALL-FORMAT.md (re-derived notes from the Heimdall open-source repo, 2026-11-03): version = SystemModstamp epoch seconds, period `YYMM` int and negative for archive, `s3path` bare key, CV to blob key.

### Tertiary (LOW confidence)
- `objects.version` for objects without `SystemModstamp`; Heimdall floor-versus-round of epoch seconds; behaviour of invalid UTF-8 bytes in real CSVs; `pg-copy-streams` types compile under the repo's strict TS settings (not attempted).

## Metadata

**Confidence breakdown:**
- Standard stack: HIGH - versions and licences from the registry today; csv-parse, SDK and COPY behaviour exercised.
- Architecture: HIGH for selection, sinks, S3, state machine; MEDIUM for the prefix-reorder suggestion (Phase 17 test impact unchecked) and the merge-join blob check (designed, not run).
- Pitfalls: HIGH for the verified ones (COPY, deadlock, csv-parse gaps, `Date.parse`, error-message echo); MEDIUM for Heimdall-dependent ones.

**Research date:** 2026-11-26
**Valid until:** 2026-12-26 (pglite and the AWS SDK release weekly; re-run the COPY probe only if pglite-socket changelog mentions COPY or the sub-protocol)
