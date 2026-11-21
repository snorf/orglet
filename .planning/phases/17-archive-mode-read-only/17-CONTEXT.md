# Phase 17: Archive Mode & Read-Only - Context

**Gathered:** 2026-11-21
**Status:** Ready for planning

<domain>
## Phase Boundary

An org can be marked `archive` in `_orglet` (mode, as-of date, source), and from then on it refuses
every write with one real Salesforce status code and HTTP 403, starts without writing a single data
row, and serves formula and roll-up fields as stored, frozen columns of backed-up values. Reads
(query, queryAll, describe, limits, Bulk 2.0 query, `VersionData`) keep working. The phase also
defines the archive-mode DDL variant (the tables the Phase 18 loader writes into) and a read-only,
filesystem-backed external blob store behind the Phase 15 `BlobStore` seam.

Requirements: ARCH-01, ARCH-02, ARCH-03, ARCH-04.

Out of scope here: the loader and its CSV/coercion/sink work (Phase 18), the S3-compatible object
store and the AWS dependency (Phase 18), the dangling-reference census itself (Phase 18, LOAD-06),
erasure and its ledger (Phase 19), the record-browsing UI and its banner (Phase 20; this phase only
provides the endpoint the banner reads), end-to-end acceptance on both SDKs (Phase 21).

</domain>

<decisions>
## Implementation Decisions

### Refusal contract (research D1, owns ARCH-02)
- **D-01:** The read-only status code is `INSERT_UPDATE_DELETE_NOT_ALLOWED_DURING_MAINTENANCE`,
  HTTP 403. It is one constant behind one factory (`Errors.readOnlyArchive()` or equivalent), so
  it stays a one-line change. The code is not verified against the official StatusCode page
  (automated fetch returns 403); the researcher should try to confirm it from public sources
  (SDK error lists, published PDFs) and flag the result, but the choice stands unless a public
  source contradicts it.
- **D-02:** The refusal message carries **no** `UNSUPPORTED:` marker. Read-only is a deliberate
  state, not a Salesforce feature orglet lacks; the message says plainly that the org is a
  read-only archive. `UNSUPPORTED:<area>` keeps its meaning (precedent: Bulk query restrictions).
- **D-03:** Same code and shape everywhere: REST sobjects insert/update/upsert/delete (including
  the external-id `PATCH`/`DELETE` routes), composite (`/composite`, `/composite/batch`,
  `/composite/sobjects`, `/composite/tree`) with a per-subrequest 403 rather than a whole-request
  failure, and Bulk 2.0 ingest refused at job creation so no ingest job row is ever created.
  Bulk 2.0 query jobs and composite retrieve (`POST composite/sobjects/:type`) are reads and keep
  working, so a method-only filter is not acceptable.
- **D-04:** SOAP and `emptyRecycleBin` have no routes today (the SOAP endpoint only handles
  login). In an archive org the SOAP endpoint recognises the known write operations (`create`,
  `update`, `upsert`, `delete`, `undelete`, `emptyRecycleBin`, `merge`) and answers the read-only
  error as a SOAP fault. All other SOAP calls, and every SOAP call in a live org, answer exactly
  as today. No SOAP DML is built.
- **D-05:** Refuse first: no validation rule, trigger executor or hook runs before the refusal
  (carried from REQUIREMENTS Out of Scope). Import mode and archive mode are mutually exclusive;
  `importMode` must not bypass the refusal.
- **D-06:** A table-driven test enumerates every registered non-GET route and asserts each is
  either refused with the read-only code or on an explicit allow-list (login/token, Bulk query
  jobs, composite retrieve, composite wrappers whose subrequests are refused individually). A
  route added later without a classification fails the test.
- **D-07:** Describe is not altered by the mode: `createable`/`updateable`/`deletable` and
  `calculated` stay the retrieve's truth (ACC3-01: describe answers as the live acme org does).
  Refusal is behavioural.

### Archive-mode DDL (research D2; shapes the Phase 18 loader's tables)
- **D-08:** No foreign keys in archive-mode DDL. Reference columns are plain indexed columns. A
  backup is a partial graph, so an FK would be a false claim and one dangling row could abort a
  long load at COMMIT. Consequence for Phase 18: LOAD-06 is detected by a post-load anti-join
  census, not a pre-commit audit, and load order does not matter.
- **D-09:** No stub rows. A reference to a User, RecordType, Group, Profile or any other record
  absent from the backup keeps its Id value untouched in the column; relationship traversal
  (`Owner.Name`) yields null; the reference is counted as
  `UNSUPPORTED:archive-dangling-reference` per object and field (counting is Phase 18). The
  archive never contains rows that are not data from the backup. No `_orglet.archive_stubs`.
- **D-10:** `ContentVersion.ContentDocumentId` is nullable in archive-mode DDL (resolves Phase 15
  D-03). Describe still reports `nillable: false` because that comes from metadata. No stub
  ContentDocuments are synthesised.
- **D-11:** Archive tables carry only the primary key on `Id`. No `NOT NULL` (beyond the key), no
  unique indexes (unique and external-id fields get non-unique indexes; FK indexes stay as plain
  indexes), no length limits: text is `text`, numerics are unconstrained `numeric`, as ARCH-04
  already states for formulas. The database must never reject historical data; deviations are
  counted by the loader, not enforced by constraints.
- **D-12:** Schema drift on `up`: an archive org accepts additive DDL only (new columns and
  tables, empty), exactly as migrate does today. Drop and narrow are never applied to an archive
  org, not even with `--force`. No data row is touched and row counts are unchanged; the next
  `up` reports no `schema-drop`/`schema-narrow` for frozen formula and roll-up columns.

### Archive `up`, session and lifecycle (ARCH-01, ARCH-03)
- **D-13:** The mode is a persisted row in a new `_orglet` table keyed by `org_schema` (mode
  `live` | `archive`, as-of date, source description, loaded-at, blob-store configuration without
  credentials). `up` reads it before any mode-dependent step; there is no `--archive` flag and no
  flag that starts an archive org writable. An org without a row is `live`.
- **D-14:** `up` on an archive org writes no data: no `bootstrapOrg`, no `seedCustomMetadata`, no
  roll-up backfill in `migrate`, no `backfillFormulaRollups`, and `admitFormulaRollups` must not
  remove any roll-up column (every roll-up stays a stored frozen column regardless of admission).
  Writes to `_orglet` bookkeeping that are not org data (Bulk query job rows, key-prefix
  reconciliation that changes nothing) are allowed, but the "second `up` leaves every table's row
  count unchanged" test covers every org table.
- **D-15:** Login in an archive org gives one fixed synthetic reader identity (fixed Id, a name
  such as "Archive Viewer") that has no row in the User table. Credentials are accepted as
  permissively as today. The identity endpoint answers with the synthetic identity;
  `SELECT ... FROM User` shows only the backup's users. No one can log in *as* a backed-up user.
- **D-16:** No CLI command creates an archive org in this phase. `@orglet/archive` exports one
  function that creates an empty archive org (mode row plus archive DDL). Phase 17 tests call it
  and load rows through SQL; Phase 18's `archive load` calls the same function. The mode row is
  written so that a crashed load never looks complete (ordering is the planner's call).
- **D-17:** `__mdt` rows are seeded once, from the retrieve, by the function that creates the
  archive org (D-16). `up` never syncs them again in an archive org; a retrieve whose custom
  metadata differs from the seeded rows produces a counted warning, not a write.
- **D-18:** `orglet reset` on an archive org refuses without an explicit confirmation flag and
  says why (a reload can take hours). With the flag it removes the data and the mode row, so the
  schema becomes an ordinary empty org again. (The Phase 19 erasure ledger surviving `reset` is
  Phase 19's concern; do not design against it.)

### Frozen fields, visibility and blob store (ARCH-04, ARCH-01, FILE-09)
- **D-19:** Frozen formula and roll-up fields are real columns holding backed-up values, never
  recomputed (no `applyFormulaFields`, no roll-up maintenance, formula registry skips them).
  SOQL allows everything a stored column allows: SELECT, WHERE, ORDER BY, GROUP BY and access
  through parent relationships (`Account.Formula__c` from Contact), for formulas and roll-ups
  alike. Live-mode behaviour is unchanged (`UNSUPPORTED:soql-formula` and the 999.12 parent-path
  refusal stay); the archive/live difference is documented and pinned by tests.
- **D-20:** Mode, as-of date, source and loaded-at are exposed at a new endpoint
  `/orglet/status`, outside `/services`. Salesforce-shaped responses such as `/limits` are left
  untouched. `orglet check` prints the mode and as-of date (including in `--summary`/`--json`).
  The built-in UI shows mode and as-of date from this endpoint (a minimal indicator is enough
  here; the full banner is BROWSE-05, Phase 20).
- **D-21:** Phase 17 builds the read-only `ExternalBlobStore` with a filesystem object store (a
  local directory mirroring the `files/<cs[0:4]>/<cs>.<ext>` layout via `blobKey`), configured
  from the mode row and wired by the CLI into the engine. `put` is refused. `VersionData`
  download in archive mode is tested against `examples/acme-archive/store`, keeping the Phase 15
  contract (404 plus a diagnostic for a missing blob, MD5 mismatch reported). The S3-compatible
  store and `@aws-sdk/client-s3` come with the loader in Phase 18.

### Claude's Discretion
- Naming of the storage concept (`FieldDef.frozen` + `isComputed` versus a
  `FieldStorage = virtual | stored | frozen` enum). Same design either way; pick one and apply it
  at every `formula !== undefined` / `isVirtual` site, with a grep gate.
- Where the refusal lives in code (engine `refuse()`, a defensive `Store` guard, an `onRequest`
  hook for Bulk ingest job creation), as long as D-03, D-05 and D-06 hold.
- Name and columns of the mode table, the exact refusal message wording (it may name the as-of
  date), the synthetic reader's Id and name, the name of the `reset` confirmation flag.
- Whether `/orglet/status` requires a session (the UI needs it for the banner).
- Exact SQL type mapping for frozen formulas beyond "text formulas `text`, numeric formulas
  unconstrained `numeric`" (dates, booleans, etc. follow the formula return type).
- How `__mdt` drift (D-17) and additive drift (D-12) are named as diagnostic areas.

</decisions>

<canonical_refs>
## Canonical References

**Downstream agents MUST read these before planning or implementing.**

### Requirements and roadmap
- `.planning/ROADMAP.md` §Phase 17 — goal, success criteria 1-4, notes (D1, D2, frozen naming,
  "audit every `formula !== undefined` site"); §Phase 18 notes (how D2 decides LOAD-06 detection)
- `.planning/REQUIREMENTS.md` — ARCH-01..ARCH-04, FILE-09, LOAD-06, ACC3-01, Out of Scope table
  (no DML override flag, no HTTP erasure, refuse before rules/triggers, Level 1 data rule)
- `.planning/PROJECT.md` §Current Milestone and §Key Decisions — Phase 8 migrate rule (never
  rewrites data rows; constraints skipped with a counted warning), `UNSUPPORTED:` convention

### Research (v1.2)
- `.planning/research/SUMMARY.md` — D1 and D2 option tables, "Further disagreements" (frozen
  naming, ContentDocumentId override), Phase C description, pitfalls-by-phase table
- `.planning/research/ARCHITECTURE.md` §(b) Archive mode representation and write refusal,
  §(c) Frozen formula and roll-up fields, §(d) Blob store
- `.planning/research/PITFALLS.md` — P9 (frozen storage; nine consumer points), P10 (read-only
  side doors; route-table and row-count-delta tests), P1 and P11 (FKs, danglers, stubs; D-08/D-09
  above choose against stubs), P18 (ContentDocumentId), P25 ("just a flag" regressions), P22
  (value-free diagnostics)
- `.planning/research/FEATURES.md` §2 Read-only semantics — candidate status codes with sources,
  client behaviour of jsforce and simple-salesforce (no retry, code surfaced verbatim)
- `.planning/research/HEIMDALL-FORMAT.md` §4 Files / blobs — key layout for the filesystem store

### Prior phase decisions
- `.planning/phases/15-files-model/15-CONTEXT.md` — D-03 (archive ContentDocumentId, resolved by
  D-10 here), D-06/D-07 (download contract, MD5, 404), D-13 (`BlobStore` seam, `blobKey` rules)
- `.planning/phases/16-archive-fixture-generator/16-CONTEXT.md` — D-05 (bootstrap objects are in
  the fixture backup), D-11 (`examples/acme-archive/store` layout), D-14 (`@orglet/archive`
  package boundaries: never imports `api`)
- `.planning/phases/13-roll-ups-over-formula-fields/13-CONTEXT.md` — formula roll-up admission
  and backfill, which archive mode must bypass
- `.planning/phases/08-upgrade-safety-net-nullable-key-prefixes/08-CONTEXT.md` — migrate safety
  rules that D-12 builds on

### Codebase maps
- `.planning/codebase/ARCHITECTURE.md`, `.planning/codebase/CONVENTIONS.md`,
  `.planning/codebase/TESTING.md`, `.planning/codebase/CONCERNS.md`

### Fixture
- `examples/acme-archive/README.md` — store layout and the two periods' story

</canonical_refs>

<code_context>
## Existing Code Insights

### Reusable Assets
- `_orglet` schema: `ensureInternalSchema` (`packages/schema/src/internal.ts:12-15`); tables are
  idempotent `CREATE TABLE IF NOT EXISTS`, all keyed by `org_schema` (`key_prefixes`
  `prefixes.ts:230-239`, `rollup_backfills` `backfills.ts:6-13`, `bulk_*`
  `packages/api/src/bulk/schema.ts:19-63`). No org-level table exists; the mode table follows
  the same pattern. `orglet reset` clears each table separately (`packages/cli/src/main.ts:217-229`).
- Engine choke point: `insert`/`update`/`upsert`/`delete`/`undelete`
  (`packages/engine/src/engine.ts:174-263`) each call `refuse()` (`:156-169`); `importMode`
  bypasses it at `:158`.
- `BlobStore` (`packages/engine/src/blobs.ts:28-33`, `kind: "inline" | "external"`), injected via
  `DmlEngineOptions.blobs` (`engine.ts:52-53`, default `InlineBlobStore` at `:133`); `blobKey`
  validates and builds the key. Read path `packages/api/src/routes/sobjects.ts:108`.
- Error plumbing: `Errors.*`, `unsupported(area, msg)` and `DmlError(statusCode, msg, httpStatus)`
  (`packages/engine/src/errors.ts:73-90`); `statusFor` (`sobjects.ts:17-23`) maps to 404/413/400.
  There is no 403 path anywhere yet.
- `@orglet/archive` (`packages/archive`) already holds the Heimdall-format helpers; D-16's
  function and the external store live there or are wired from `cli`.
- Test harness `test/db.ts` (`openTestDb`, `openPgliteDb`, `usingPglite`).

### Established Patterns
- Formula fields have no column: `isVirtual` (`packages/schema/src/columns.ts:44-45`) makes
  `columnFor` return undefined (`:111`). Roll-ups are stored columns (`metadata/build.ts:407-415`)
  maintained by insert defaults (`engine.ts:801-803`), `recomputeRollups` (`:599-660`) and
  backfills. Sites branching on formula/roll-up to audit: `metadata/build.ts:240,325-329,414`,
  `metadata/rollup.ts:213` (roll-ups never filterable), `formula/rollup-admission.ts:48-167`,
  `schema/rollup.ts:73,134-141`, `schema/migrate.ts:150-151`, `soql/compile.ts:236,244,350-357`,
  `engine/formulas.ts:59,67`, `engine.ts:301-311,859`, `engine/query.ts:64-103`,
  `engine/coerce.ts:145-146`, `engine/rollups.ts:64-75`, `engine/store.ts:19-21`,
  `api/describe.ts:118-119`.
- Foreign keys: single-target Lookup/MasterDetail get `REFERENCES ... DEFERRABLE INITIALLY
  DEFERRED` with no `ON DELETE` (`packages/schema/src/ddl.ts:49-53,95-100`); polymorphic lookups
  get none; migrate skips violated FKs with `schema-fk`.
- `orglet up` writes in six places (`packages/cli/src/main.ts`): `reconcileKeyPrefixes` (:160),
  `migrate` (:169, including the roll-up backfill at `migrate.ts:245-251`), `bootstrapOrg` (:174),
  `seedCustomMetadata` (:178), `prepareBulk` (:180), `engine.backfillFormulaRollups()` (:188).
  `bootstrapOrg`, the seed and the backfills write through `Store`, not through the engine.
- Sessions are in memory (`SessionStore`, `packages/api/src/auth.ts:25`); `loginAs` only reads the
  User by Username (`:46-62`) and writes no row.
- The single `onRequest` hook (`packages/api/src/server.ts:116-130`) guards `/services/data` and
  `/id`; composite subrequests go through `app.inject` (`composite.ts:155`) and pass it too.

### Integration Points
- Non-GET routes to classify (D-06): `routes/login.ts:23,51`; `routes/sobjects.ts:78,189,197,234,252`;
  `routes/composite.ts:80,88,95,119,131,174,201,220`; `routes/bulk.ts:240,269,278,308`
  (ingest) and `:346,416,430` (query).
- `packages/cli/src/main.ts`: mode read before schema post-processing; `check` output
  (`:77-124`, `--summary`, `--json`, `--strict`); `reset`.
- `packages/api/src/routes/misc.ts:45-64` (`/limits`, left untouched) and a new `/orglet/status`
  route; `packages/api/ui/index.html:231` header / `.meta` span (`:14`) for the mode indicator.
- `createApiServer` has no blobs option today and the CLI never passes a store (`main.ts:183`).

</code_context>

<specifics>
## Specific Ideas

- Honesty rule applied to the archive: it holds exactly what the backup holds. Nothing invented
  (no stubs, no synthetic documents, no User row for the reader), nothing rejected by the database
  (no constraints beyond the key), nothing recomputed (frozen values are "as of backup", including
  `NOW()`/`$User`-dependent formulas).
- The status code is deliberately one constant behind one factory so a later manual read of the
  official page can change it in one line.
- Durable guards over point checks: the route-table test (D-06), the "load, up, up" row-count
  test (D-14) and a grep gate for formula-site audits are the phase's lasting value.
- Archive mode must be a default-off mode object passed down, so the existing suites and
  conformance legs run unchanged (PITFALLS P25).

</specifics>

<deferred>
## Deferred Ideas

- Stub rows for missing User/RecordType/Group/Profile (`_orglet.archive_stubs`) — rejected for
  v1.2 (D-09); revisit only if Owner traversal on partial backups proves necessary.
- Formula fields in WHERE/ORDER BY and through parent relationships in live mode (backlog 999.12,
  SOQLF-01) — archive mode gets it for free from stored columns; live mode stays as is.
- A mode key in `/limits` or a per-response header for API-only clients — not built; `/orglet/status`
  is the single source (D-20).
- `orglet archive init` as a user-facing command — not built (D-16).
- Logging in as a backed-up user, real authentication for archive readers — AUTH-01 (v2).
- S3-compatible object store — Phase 18.
- Full SOAP data API — out of scope; only write-operation recognition in archive mode (D-04).

### Reviewed Todos (not folded)
None — no pending todos matched Phase 17.

</deferred>

---

*Phase: 17-archive-mode-read-only*
*Context gathered: 2026-11-21*
