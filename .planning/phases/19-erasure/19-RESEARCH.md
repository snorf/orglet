# Phase 19: Erasure - Research

**Researched:** 2026-12-07
**Domain:** Irreversible record removal from a loaded archive org (Postgres, raw SQL), a value-free append-only ledger in `_orglet`, loader skip, CLI wiring
**Confidence:** HIGH (everything is grounded in code read in this session; no external library is involved, so no Context7 or web lookups were needed or made)

<user_constraints>
## User Constraints (from CONTEXT.md)

### Locked Decisions

**Carried forward (locked in earlier phases and research, do not reopen)**
- CLI only. No HTTP path erases; `emptyRecycleBin` and Bulk `hardDelete` are refused like every other write (Phase 17 D-03, D-04; REQUIREMENTS Out of Scope). Success criterion 2 is a regression check on the existing refusal, not new behaviour.
- Hard delete, never soft delete. Erased rows are invisible to `query` and `queryAll`.
- Erasure runs in `@orglet/archive` as raw SQL, never through `DmlEngine`: no validation rules, no triggers, no hooks, and frozen formula and roll-up values on parents are not recomputed (Phase 17 D-19; research D4, P9.7).
- No foreign keys exist in archive DDL (Phase 17 D-08), so the database cascades nothing; any cascade is derived from metadata by the erase code.
- Blobs in the shared backup store are never deleted by orglet; they are reported as left (ROADMAP note; research D4).
- No output line ever contains a cell value (Phase 18 D-15). D-13 below extends this to record Ids for `erase`.

**Cascade scope**
- **D-01:** `--cascade` removes master-detail children recursively: children through master-detail fields and through lookups whose `deleteConstraint` is `Cascade`, and their detail children in turn. This is the set Salesforce itself cascade-deletes and is already derivable as `cascadeDelete` on the child relationship metadata. Every cascaded child is ledgered as its own row.
- **D-02:** Without `--cascade`, a named record that has master-detail children is refused: nothing is erased, the command prints the number of detail children per object and tells the operator to re-run with `--cascade` or to name the children. No orphaned detail row is left by accident.
- **D-03:** Lookups on other records that point at an erased record are left untouched. The Id value stays in the column, relationship traversal yields null, and the number of such references is reported per object and field in the dry-run and in the result. Same rule as Phase 17 D-09: the archive never modifies rows it does not erase.
- **D-04:** An Id of ContentVersion, ContentDocument or ContentDocumentLink is an ordinary row: exactly the named row is erased and ledgered, with no chain logic (no other versions, no document, no links). The output says the chain is not followed and that the blob remains in the backup store. The operator can name the whole chain. The chain itself is ERASE-03 (v2).

**Residual copies**
- **D-05:** Delete only. There is no anonymise mode.
- **D-06:** Values on other rows that derive from an erased record (frozen formula values such as a parent's name on a child, free text that mentions a name) are not touched. README and the command output state plainly that only the named rows (plus cascade) are erased and that the operator is responsible for naming the others.
- **D-07:** Every real (non-dry-run) erase removes all Bulk query jobs and their result rows for the org schema from `_orglet.bulk_*`, not only jobs that mention an erased Id. A client paging through a result has to create its job again.
- **D-08:** Physical residue in Postgres (dead tuples, WAL, backups of the database itself) is documented as the operator's responsibility, like blobs in the backup store. No `VACUUM` is run; it does not zero pages and would give false assurance.

**Command contract**
- **D-09:** `--reason` and `--operator` are both mandatory for a real run; without them it is refused. The operator is never guessed from the OS user.
- **D-10:** A real run requires `--confirm-erase`. Without it the command performs a dry-run and prints the plan (counts per object, cascade, remaining references). `--dry-run` remains as an explicit flag. Same pattern as `reset --confirm-archive-reset`.
- **D-11:** An Id that is not present in the org (never loaded, outside the as-of bound) is ledgered anyway and counted, so a later load with another as-of cannot bring the record in. Its object is determined from the key prefix. An unknown key prefix or an invalid Id aborts the whole run before anything is erased.
- **D-12:** An Id that is already ledgered is counted and produces no new ledger row; re-running the same erase is idempotent.
- **D-13:** Record Ids never appear in the command's output, in dry-run or in the result: counts per object and field only. A bad line in `--ids-file` is identified by its line number, not by its value. The ledger is the only place the Ids are listed.

**Ledger lifecycle**
- **D-14:** The ledger is keyed by the source org's Id (the backed-up org, from the index), not by `org_schema`. A ledger row applies to that org whatever schema name it is loaded into, so `reset` followed by a load into another `--org-schema` cannot resurrect a record. The org schema is stored as information only. Tests must isolate the ledger even though the fixture carries the same org Id everywhere; how is the planner's task.
- **D-15:** Append-only. No flag and no command removes ledger rows; `reset` never touches them, not with `--drop-prefixes` and not with `--confirm-archive-reset`. There is no `--drop-erasures`. A wrong row is corrected with manual SQL, which the README describes. Tests clean up through a test helper, not through the CLI.
- **D-16:** `--reason` must be a short reference without whitespace (for example a ticket number; restricted character set and length); anything else is refused. The narrative of why lives in the ticket system, not in orglet.
- **D-17:** The ledger stores object, Id, timestamp, reason, operator, the source org Id and the org schema, and never an erased value (ERASE-02).
- **D-18:** `archive load` reports the number of records skipped because of the ledger per object, at the info level that does not affect the exit code, included in `--summary` and `--json`. `orglet check` and `GET /orglet/status` show the total number of erased records, so the Phase 20 banner can say the archive is not complete. Never Ids.

### Claude's Discretion
- `erase` is expected to be refused in a live org and in an archive org whose load state is not `loaded`; exact wording and exit codes are open.
- The whole run is expected to be one transaction, all or nothing (rows, ledger, Bulk job purge).
- How `erase` obtains the source org Id: `_orglet.org_mode` has no column for it today (the loader resolves it from the index and uses it for the blob-store configuration). Whether the mode row gains a column, and what happens for an archive org whose org Id is only `ARCHIVE_FALLBACK_ORG_ID`, is the planner's call, as long as D-14 holds.
- Name and columns of the ledger table, its indexes, and where the loader applies the skip (in the winner selection or while reading rows), as long as a skipped record is never written.
- Exact character set and maximum length of `--reason`; form and validation of `--operator`.
- Format of `--ids-file` (one Id per line is expected; blank lines, comments, 15- versus 18-character Ids, duplicates), whether `--id` is repeatable, and whether an `--object` option is needed at all given that the object comes from the key prefix (D-11).
- Behaviour of `erase` against an org that `orglet up` is serving at the same time.
- Shape of the dry-run and result output beyond D-03, D-04 and D-13 (`--summary`/`--json` follow `check` and `archive load`), and the names of any `UNSUPPORTED:archive-*` areas and info counters.
- The generic leftover test from research P13 (after an erase, scan every text column of the org schema and `_orglet` for the erased Id and for a marker string placed in the record's fields) is expected; D-03 means the Id legitimately remains in lookup columns of other rows and in the ledger, so the test has to account for that.

### Deferred Ideas (OUT OF SCOPE)
- Anonymise mode (keep the row, null its fields) - rejected for this phase (D-05).
- Nulling lookups or frozen formula values on rows that reference an erased record - rejected (D-03, D-06).
- `--cascade=all` (every referencing child) - not built (D-01).
- `reset --drop-erasures` or any CLI removal of ledger rows - rejected (D-15).
- File erasure as a chain with orphaned-checksum listing - ERASE-03 (v2).
- Erase by person and a post-erasure verification report - ERASE-04 (v2).
- Listing Ids in a dry-run for review - rejected (D-13).
- Reviewed todo "Archive UI shows the typed admin username instead of the archive reader" - Phase 20.
</user_constraints>

<phase_requirements>
## Phase Requirements

| ID | Description | Research Support |
|----|-------------|------------------|
| ERASE-01 | `orglet archive erase` hard-deletes records named by `--id` / `--ids-file` (optional cascade, `--dry-run`) through SQL outside `DmlEngine`; invisible to `query`/`queryAll`; no HTTP path erases (`emptyRecycleBin`, Bulk `hardDelete` refused) | Erase module design (temp-table plan, cascade closure via `ChildRelationship.cascadeDelete`, one transaction); HTTP refusal already exists in `ROUTE_CLASSES` + `SOAP_WRITE_OPERATIONS`, needs explicit regression tests (hardDelete has none today); CLI wiring pattern from `archiveLoad`/`reset` |
| ERASE-02 | Every erasure appended to a `_orglet` ledger (object, Id, timestamp, reason, operator) that never stores values; `archive load` skips ledgered Ids; ledger survives `reset` | Ledger table design keyed by source org Id; loader hook in the winner stream (JS filter before `groupsOf`); `reset` already cannot touch it (it deletes only by named tables); `source_org_id` column on `org_mode`; test-isolation strategy |
</phase_requirements>

## Summary

All building blocks exist; this phase adds one new module (`packages/archive/src/erase.ts`), one small schema-package module (ledger table + readers, next to `modes.ts`), one `org_mode` column, a loader filter, and CLI/status wiring. No new dependency is needed. The existing HTTP refusal (Phase 17 `registerReadOnlyGuard` with the `ROUTE_CLASSES` table and `SOAP_WRITE_OPERATIONS`) already refuses every write route, `POST /jobs/ingest` (which is how Bulk `hardDelete` arrives) and the SOAP `emptyRecycleBin`; there is no REST `emptyRecycleBin` route at all. What is missing is explicit tests: `emptyRecycleBin` is in the `soap-readonly.test.ts` WRITES list, but nothing in the repo exercises `hardDelete` (grep: the string appears only in `bulk/jobs.ts`, `routes/bulk.ts` and the readonly allow-list sets).

The two non-obvious design problems are (1) the index is a separate, read-only database from the target, so the ledger cannot be joined in the winner SQL; the skip must be a JS filter over `streamWinners` against an in-memory set of 15-character Ids read from the target before the load starts, and (2) the ledger is keyed by source org Id while every test loads the same fixture org Id (`00D000000000001EAA`), so on the shared `test-postgres` CI database an erase test would make parallel loader tests (which assert exactly 68 loaded records) flake. The fix is a per-file unique org Id in the test index (the index is already its own pglite instance per file), see Pitfall 1.

**Primary recommendation:** Build `erase.ts` as plan -> (dry-run report | one transaction: DELETE rows, `INSERT ... ON CONFLICT DO NOTHING` ledger, purge Bulk jobs) using a `TEMP ... ON COMMIT DROP` plan table for the cascade closure; store `source_org_id` on `_orglet.org_mode` (set by the loader, with an explicit `--org-id` fallback for archives loaded before this phase); ledger PK `(source_org_id, record_id)`; loader filters winners by `left(id,15)` and reports `archive-ledger-skipped` info per object.

## Project Constraints (from CLAUDE.md)

- TypeScript strict (`noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `verbatimModuleSyntax`), Node 22, pnpm, Postgres 16, vitest. Relative imports carry `.js`; cross-package imports via `@orglet/*` only through each package's `index.ts` (explicit named exports, values and types listed separately, never `export *`).
- Every source file opens with a `/** ... */` block explaining why it exists; package `index.ts` has a one-line `//` role comment (already present in `packages/archive/src/index.ts`).
- Errors: named `Error` subclasses carrying a machine-readable code plus message; `UNSUPPORTED:<area>` marker for deliberately unimplemented features (message prefix, not status code); warnings array rather than throw when partial progress is possible. Archive diagnostics use `UNSUPPORTED:archive-*` for warnings and `info` for facts (load.ts `addInfo`/`warn`).
- CLI: `console.log` gated by `--quiet` via `log(c, ...)`, `console.error` for failures, `warning: ` prefix; `--summary`/`--json` follow `check`/`archive load`. No Prettier; `.editorconfig` 2-space LF.
- Tests: names state the invariant (`test_refund_blocked_after_30_days` style); co-located `*.test.ts`; pglite when `ORGLET_DATABASE_URL` is unset.
- Legal/data: build from public docs only, never compare to a real org, Level 1 data only, no Tele2 names anywhere (including search queries and test data).
- Surgical changes: touch only what is needed; match existing style. GSD workflow: edits happen through GSD execution, not ad hoc.
- Git identity: repo-local Johan Karlsteen <johan@karlsteen.com>; research agents do not commit here.

## Standard Stack

No new libraries. Everything uses what is in the workspace.

### Core
| Library | Version (repo) | Purpose | Why Standard |
|---------|----------------|---------|--------------|
| `pg` | ^8.23.0 | One `PoolClient` transaction for the whole erase | Only DB driver; `withTransaction` helper exists in `@orglet/schema` |
| `@orglet/schema` | workspace | `quote`, `tableName`, `columnName`, `isVirtual`, `normalizeId`, `toCaseSafeId`, `keyPrefixOf`, `ensureInternalSchema`, `INTERNAL_SCHEMA`, `readOrgMode`, `withTransaction` | Established naming/ID/DDL helpers |
| `@orglet/metadata` | workspace | `OrgSchema.childRelationships(name)` -> `ChildRelationship.cascadeDelete`; `freezeSchema`, `loadOrgSchema` | Cascade set is already derived: master-detail gets `deleteConstraint = "Cascade"` (build.ts:374), lookups default `SetNull` or the SFDX value |
| `@orglet/api` (`dropBulkJobs`) | workspace | D-07 purge | Already deletes both ingest and query jobs for one org schema with a `to_regclass` guard; takes a `Pool` today, needs `Queryable` to run inside the erase transaction |
| node:util `parseArgs` | Node 22 | `--id` (repeatable), `--ids-file`, `--cascade`, `--dry-run`, `--confirm-erase`, `--reason`, `--operator` | Already used by `main.ts` |
| vitest | ^3.2 | Tests | Existing |

### Alternatives Considered
| Instead of | Could Use | Tradeoff |
|------------|-----------|----------|
| Temp plan table | In-memory `Set` of cascaded Ids | Memory grows with cascade size (a Contact-style subject is small, an Account with millions of children is not); temp table with a PK also handles cycles via `ON CONFLICT DO NOTHING` |
| JS filter in the loader | SQL `AND left(o.id,15) <> ALL(...)` inlined into `winnerSql` | The cursor query is `DECLARE ... CURSOR` with inlined literals (no bind params) and the ledger is in another database; a JS filter is simpler and keeps the Ids out of SQL text |
| `source_org_id` column on `org_mode` | Recompute from the `Organization` row via `readArchiveIdentity` | The Organization row is optional in a backup (fallback constant `ARCHIVE_FALLBACK_ORG_ID`), and it is not guaranteed to equal the index `org_id`; the index value is what the loader keys everything on |

**Installation:** none.

**Version verification:** not applicable (no new packages). Repo pins read from CLAUDE.md/package.json: pg ^8.23.0, vitest ^3.2.0, TypeScript ^5.8.0 (5.9.3 resolved).

## Architecture Patterns

### Recommended Project Structure
```
packages/schema/src/
├── erasures.ts          # NEW: ledger table DDL (ensure), append, read set, count; same pattern as modes.ts
├── modes.ts             # + sourceOrgId on OrgMode / org_mode (ADD COLUMN IF NOT EXISTS)
└── index.ts             # + exports
packages/archive/src/
├── erase.ts             # NEW: parse/validate input, resolve objects, plan, execute
├── erase.test.ts        # NEW
├── select.ts            # + ledger filter wrapper around streamWinners (or in load.ts)
├── load.ts              # + read ledger, filter winners, report ledgerSkipped
└── index.ts             # + eraseArchive, EraseError, types
packages/api/src/bulk/schema.ts   # dropBulkJobs: Pool -> Queryable
packages/api/src/routes/misc.ts   # /orglet/status adds erased
packages/cli/src/main.ts          # `archive erase` command, options, USAGE
packages/cli/src/load-report.ts   # ledgerSkipped in totals line (watch snapshot/format tests)
README.md                         # "## Archive mode (read-only)" erase section
```

Where the ledger code lives: `@orglet/schema` (next to `modes.ts`, `prefixes.ts`) because both `@orglet/archive` (erase, loader) and `@orglet/cli`/`@orglet/api` (check, status) need to read it and archive depends on schema, not the reverse. `@orglet/api` must not import `@orglet/archive` (dependency direction: api -> engine/schema).

### Pattern 1: Ledger table (same shape as `org_mode`)
**What:** `CREATE TABLE IF NOT EXISTS _orglet.erasure_ledger` created by erase only, under `ensureInternalSchema` (advisory lock), readers guard with `to_regclass` and return empty/0 when absent (never create, as `readOrgMode` does).
**Proposed columns (planner may rename):**
```sql
CREATE TABLE IF NOT EXISTS "_orglet"."erasure_ledger" (
  source_org_id text        NOT NULL,   -- left(index org_id, 15)
  record_id     text        NOT NULL,   -- canonical 18-char Id (normalizeId)
  object_name   text        NOT NULL,   -- from the key prefix (D-11)
  erased_at     timestamptz NOT NULL DEFAULT now(),
  reason        text        NOT NULL,
  operator      text        NOT NULL,
  org_schema    text        NOT NULL,   -- information only (D-14)
  PRIMARY KEY (source_org_id, record_id)
)
```
The primary key gives D-12 idempotence: `INSERT ... ON CONFLICT DO NOTHING`, `rowCount` distinguishes new from already-ledgered. No values column exists by construction (ERASE-02). Do not add a delete/update trigger: D-15 says manual SQL corrects a wrong row.
**Key normalisation:** the index `org_id` may be 15 or 18 characters (`ORG_ID` regex in select.ts accepts both); key on the first 15 characters so both spellings meet. Loader match key is `left(id,15)` exactly like `winnerSql` partitions (`left(o.id,15)`), which makes 15/18 spellings of a record id collapse.

### Pattern 2: `source_org_id` on the mode row
`org_mode` is created with `CREATE TABLE IF NOT EXISTS`; a Phase 17/18 table lacks new columns, so follow the existing `ADD_LOAD_STATE` pattern: `ALTER TABLE ... ADD COLUMN IF NOT EXISTS source_org_id text` in `ensureOrgModeTable` and `writeOrgMode`, and read it in `readOrgMode` via `to_jsonb(m) ->> 'source_org_id'` (the existing trick that lets a read-only call survive a table without the column). Add `sourceOrgId?: string` to `OrgMode`; `createArchiveOrg` gets `sourceOrgId` in `CreateArchiveOrgOptions` and passes it to `writeOrgMode` (the very first write, so a crashed load still carries it); the loader passes the `orgId` it resolved. `/orglet/status` must not expose it (like the blob-store config; it is an org identifier, harmless but unnecessary).
**Archives loaded before this phase** (e.g. Johan's real archive from Phase 18) have no value. `erase` must then require `--org-id <id>` (same semantics and validation as `archive load --org-id`) and may write it back to the mode row (small `UPDATE ... WHERE source_org_id IS NULL`), otherwise refuse with an actionable message. Do not guess from `Organization`/`ARCHIVE_FALLBACK_ORG_ID`: a wrong key silently defeats D-14.

### Pattern 3: Erase pipeline (`erase.ts`)
1. **Gate (read-only):** `readOrgMode(pool, orgSchema)`: refuse unless `mode === "archive"` and `loadState === "loaded"` (live org: "erase only works on archive orgs"; `loading`/`failed`/never loaded: refuse). Resolve source org Id (mode row, else `--org-id`, else refuse).
2. **Parse input:** `--id` repeatable plus `--ids-file`. Per Id: `normalizeId` (accepts 15 or 18, verifies checksum) -> canonical 18-char; failures abort the whole run listing line numbers only (for `--id` args: "argument 2"), never the value (D-13). Recommended file format: one Id per line, trim, skip blank lines and lines starting with `#`, strip a UTF-8 BOM, accept CRLF, dedupe silently (count duplicates). Reject a file with zero Ids.
3. **Resolve objects (D-11):** prefix -> object map from the loaded schema with persisted prefixes applied: `loadOrgSchema` gives provisional custom prefixes; override with `readPersistedKeyPrefixes(db, orgSchema)` (already in `preflight.ts`) exactly as `reconcileKeyPrefixes` does (`obj.keyPrefix = persisted`). Standard objects carry `keyPrefix`. Objects with `keyPrefix === null` are excluded (cannot be told apart). Unknown prefix -> abort before any write, naming the line number. Refuse (abort) Ids whose object is a custom metadata type (`obj.customMetadata`: `__mdt` rows are seeded from the retrieve, never loaded from the backup, so a ledger row would be meaningless and the row would be re-seeded by `createArchiveOrg`). Note this also means Ids of objects the retrieve does not model are refused (D-11 "unknown key prefix"); document it, since a later load with a fuller retrieve could load such a record.
4. **Plan in the transaction's connection, using a temp table:**
   ```sql
   CREATE TEMP TABLE _erase_plan (obj text NOT NULL, id text NOT NULL, named boolean NOT NULL, PRIMARY KEY (id)) ON COMMIT DROP
   ```
   Seed with the named Ids; then, per object, `present` = which exist (`SELECT id FROM org.<t> WHERE id = ANY($1::text[])`, batch the array, e.g. 5000). Cascade closure (when `--cascade`, and always for the D-02 check): loop `for each plan object type` x `schema.childRelationships(obj).filter(r => r.cascadeDelete)`: `INSERT INTO _erase_plan SELECT <child>, c.id, false FROM org.<child> c WHERE c.<fkcol> IN (SELECT id FROM _erase_plan WHERE obj = <parent>) ON CONFLICT DO NOTHING`, repeat until a pass inserts 0 rows (handles depth and self-referential cycles). Only existing rows enter via cascade. Use `columnName(field)`/`tableName(obj)`/`quote` as `census.ts` does; skip `isVirtual` fields and `customMetadata` children. Look up the child `FieldDef` with `schema.getField(child, rel.field)`.
   A polymorphic cascade field (`referenceTo` with several targets) needs no extra handling because the filter is on Id membership of the parent object's ids.
5. **D-02 refusal:** if not `--cascade` and the closure contains rows not in the named set -> refuse (exit 1), print counts per child object, nothing written. The same plan is what `--dry-run` prints, so one code path serves both.
6. **D-03 reference census (before delete):** for every `Lookup`/`MasterDetail`, non-virtual field with `referenceTo` intersecting the objects present in the plan, `SELECT count(*) FROM org.<t> c WHERE c.<col> IN (SELECT id FROM _erase_plan WHERE obj = ANY(<referenced objects>)) AND NOT EXISTS (SELECT 1 FROM _erase_plan p WHERE p.id = c.id)`; report only non-zero counts per `object.field`. Restricting to fields that can point at an involved object avoids scanning every lookup column of the org.
7. **Dry-run (no `--confirm-erase`, or `--dry-run`):** print the plan counts and exit 0 without writes (roll back or never begin the write transaction; the temp table is session-scoped so either way nothing persists). Recommended: exit 1 when the plan is refused (D-02 or an abort) so scripts notice; exit 0 otherwise. Confirm in discuss/plan, it is open.
8. **Real run, one transaction:** `BEGIN`; `ensureInternalSchema(client)`; `CREATE TABLE IF NOT EXISTS` ledger; plan; `DELETE FROM org.<t> WHERE id IN (SELECT id FROM _erase_plan WHERE obj = <o>)` per object (delete even when the Id is already ledgered: harmless and robust against hand-edited ledger rows); ledger append `INSERT ... SELECT` for the plan rows plus the named-but-absent Ids (D-11) `ON CONFLICT (source_org_id, record_id) DO NOTHING`, count `rowCount` for "newly ledgered" vs "already ledgered" per object; purge Bulk jobs (`dropBulkJobs(client, orgSchema)`); `COMMIT`. Any error -> `ROLLBACK`, nothing changed.
   For named-but-absent Ids the plan table holds them with a flag so the ledger insert sees them but the `DELETE` is a no-op; keep a separate `present` boolean for the "erased vs ledgered only" counts.
9. **Result (counts only):** per object: erased, ledgered new, already ledgered, not present (ledgered only); cascaded children per object; remaining references per `object.field`; bulk jobs purged; the D-04/D-06/D-08 notices (files: "chain not followed, blob remains in the backup store"; "only named rows plus cascade are erased; derived copies on other rows are your responsibility"; "Postgres dead tuples/WAL/backups are not zeroed, no VACUUM run"); a notice that `orglet up` should be restarted or was stopped (see Pitfall 6). `--summary`/`--json` mirror `load-report.ts` (a pure formatter module, e.g. `erase-report.ts`, with `version: 1` JSON, code-point sort, no object/field names under `--summary`).

### Pattern 4: Loader skip (where the ledger is applied)
- After `resolveOrgId` (pre-flight, read-only), read `ledgerIds = readErasedIdSet(target, orgId)` (returns `Set<string>` of `left(record_id,15)`; empty when the table does not exist). Do this before `createArchiveOrg` so a read failure is "refused", not "failed".
- Wrap the stream: `async function* withoutErased(winners, erased, counter)` yielding only winners where `!erased.has(w.id.slice(0,15))`, counting skipped per `w.objectName` into a `Map<string, number>`. Insert it between `streamWinners(...)` and `groupsOf(...)` at load.ts:324. Because filtering happens before `groupsOf`/`loadGroup`, the per-CSV `winners` map never contains a ledgered record, so its row is `continue`d at the `winners.get(...) === undefined` check (load.ts:479) and is never written; the "records the index lists are missing from csv" check cannot trip because the winner is not "listed".
- Memory: one 15-char string per ledger row (fine into the millions). Do not store 18-char ids; use the 15-char key to match the index's collapsing rule.
- Object report: a group fully ledgered never yields a group, so an object can have skipped records and no `ObjectLoadReport` row (or load zero rows). Report skips separately: add `ledgerSkipped: { object: string; count: number }[]` to `LoadReport`, `ledgerSkipped` to `LoadTotals`, and one `addInfo("archive-ledger-skipped", "<Object>: N records in the backup skipped; erased by ledger", object)` per object (info never affects `--strict` or exit code; consistent with D-18). `summariseLoadReport` already counts `info` areas; `formatLoadSummary`'s `totals:` line should gain `erased-skipped N` (update `load-report.test.ts` literal at line 15 and the format expectations, and check `archive-load.test.ts`).
- Skipped winners also include unmodelled objects (they would otherwise count in `unmodelledRecords`): acceptable; note it in the info text only by counts.

### Pattern 5: `check` and `/orglet/status` (D-18)
- `orglet check`: `readModeBestEffort` (2 s cap, own pool, never creates) is the single DB read; extend it (or a sibling best-effort function with the same cap) to also read the erased total when the mode is archive and has `sourceOrgId`; add `erased` to `modeJson` (`orgMode.erased`, `null` when unknown) and an `erased: N records` part to `modeLine`. Archives without `sourceOrgId` (pre-phase-19 loads): count is unknown; report `null`/omit rather than 0.
- `GET /orglet/status`: `ctx.orgMode` is a snapshot taken at server creation, but erase runs in another process while `up` may be serving, so the count must be read per request: `ctx.engine.pool` is available (`DmlEngine` constructor `readonly pool`), guard with try/catch and return `erased: null` on failure. Keep the route unauthenticated and value-free. Update `status.test.ts` expectations (the exact JSON shape is asserted there).

### Anti-Patterns to Avoid
- **Going through `DmlEngine.delete`**: runs triggers/validation/roll-up recompute and is soft delete (IsDeleted) - violates P13/D-19.
- **Joining the ledger in the index SQL**: different database and read-only session; would require copying Ids into SQL text.
- **Keying the ledger by `org_schema`**: rejected by D-14.
- **Printing any Id**, including in error text, dry-run, `--json` (D-13). Error classes must carry counts and line numbers only; follow `sanitizeAbort` in load.ts (known error classes pass their message through, everything else becomes `database error <code> on <table>` or `unexpected <name>`); an unexpected `pg` error message can contain a failing value, so never print `err.message` for non-owned errors (CLI top level prints `err.stack` for uncaught errors in `index.ts`: the erase command must catch and sanitise itself).
- **Running `VACUUM`** (D-08), **deleting blobs**, **touching other rows** (D-03/D-06).
- **Making `reset` aware of the ledger**: it already cannot touch it (see Runtime State below); adding "preserve" logic would only add a way to break it.

## Don't Hand-Roll

| Problem | Don't Build | Use Instead | Why |
|---------|-------------|-------------|-----|
| Id validation and 15/18 conversion | Regexes + checksum code | `normalizeId`, `toCaseSafeId`, `keyPrefixOf` (schema/ids.ts) | Checksum is case-insensitive compare; already tested |
| Key prefix -> object | Own table | `OrgSchema` objects' `keyPrefix` + `readPersistedKeyPrefixes` (archive/preflight.ts) | Custom prefixes are per-org persisted in `_orglet.key_prefixes`, provisional otherwise |
| Cascade closure | Reimplement delete-constraint logic | `schema.childRelationships(name).filter(r => r.cascadeDelete)` | master-detail -> `Cascade` set in `build.ts:374`; lookups carry the SFDX `deleteConstraint` |
| Table/column naming | String concat | `tableName(obj)`, `columnName(field)`, `quote`, `isVirtual` | Same helpers census.ts uses |
| `_orglet` table creation under concurrency | Plain CREATE | `ensureInternalSchema(client)` then `CREATE TABLE IF NOT EXISTS` | The advisory lock exists because concurrent `IF NOT EXISTS` can fail on the catalog |
| Bulk job purge | New DELETEs | `dropBulkJobs` (made `Queryable`) | Already `to_regclass`-guarded for both ingest and query jobs; rows cascade through FKs inside `_orglet` |
| Report formatting/`--summary`/`--json` | Ad hoc prints | A pure formatter module modelled on `load-report.ts` | Keeps output testable and value-free |
| Transaction | Manual BEGIN/COMMIT strings | `withTransaction(pool, fn)` | Rolls back on throw |

**Key insight:** erasure is mostly composition of existing helpers; the risk is not building but silently leaving a record behind or bringing one back, so every new code path needs a test that tries to fail that invariant.

## Runtime State Inventory

> This is not a rename/refactor, but the phase is about where data lives at runtime; the same discipline applies. After the erase command runs, where can the erased record still live?

| Category | Items Found | Action Required |
|----------|-------------|------------------|
| Stored data | Org schema row(s) (deleted by erase); cascaded children (deleted with `--cascade`); lookup values on other rows pointing at the Id (left by D-03, counted); frozen formula/roll-up values and free text on other rows (left by D-06); `_orglet.bulk_query_rows.cells` jsonb holds query results incl. record values and `bulk_ingest_jobs.csv_data` (ingest is refused in archive mode so empty, but purged anyway); `_orglet.erasure_ledger` holds the Id by design; Postgres dead tuples/WAL/backups (D-08) | Code edit: erase module. Data purge: D-07 `dropBulkJobs`. Docs: D-06, D-08 |
| Live service config | None - orglet has no external service config; an `orglet up` process holds sessions in memory (SessionStore) but no record data, and Bulk job writers may run mid-erase (Pitfall 6) | Document: stop `up` (or accept that an in-flight query job can re-insert rows after the purge) |
| OS-registered state | None - verified: nothing in the repo registers OS tasks for archive orgs | None |
| Secrets/env vars | None - no credential involved. The Id must never go into `ORGLET_*` env or logs | None |
| Build artifacts / installed packages | None. The backup store (CSVs, blobs) and the Heimdall index are outside orglet and read-only; they keep every version of the erased record (this is why the ledger exists) | Document; ledger skip on reload (ERASE-02) |

**`reset` and the ledger (verified in code):** `reset` in `main.ts` runs `DROP SCHEMA <org> CASCADE`, `dropBulkJobs(pool, orgSchema)`, `dropRollupBackfills`, optional `dropKeyPrefixes`, `dropOrgMode`. Each deletes from a named table `WHERE org_schema = $1`; none touches a table it does not name, so a new `_orglet.erasure_ledger` survives with no code change. The invariant must be locked by a test (reset with `--drop-prefixes --confirm-archive-reset`, then count ledger rows unchanged). Caution: `test/archive.ts` `dropTestArchiveOrg` and `tableCounts` enumerate every `_orglet` table having an `org_schema` column, so the ledger (which has an `org_schema` info column) is automatically deleted by `dropTestArchiveOrg` (this is the "test helper" D-15 allows) and shows up in `tableCounts` snapshots (check existing `tableCounts`-based expectations, e.g. reset/mode tests, still pass; they compare per-schema counts so an empty ledger row count of 0 is a new key `_orglet.erasure_ledger` only if the table exists).

## Common Pitfalls

### Pitfall 1: Ledger keyed by org Id collides across tests on shared Postgres
**What goes wrong:** Every loader test loads the fixture with org Id `00D000000000001EAA` into a random schema and asserts exact counts (68 loaded). On `test-postgres` (CI, `maxWorkers: 3`, one shared database) an erase test appends fixture records to the ledger keyed by that same org Id; a concurrently running `load.test.ts` then skips them and fails. pglite runs are unaffected (own instance per file).
**Why it happens:** D-14 deliberately makes the ledger cross-schema.
**How to avoid:** Erase tests (and any test that writes a ledger row) must use an index whose `org_id` is unique per file. `openFixtureIndex()` creates its own pglite instance, so add an optional parameter (e.g. `openFixtureIndex({ orgId })`) that runs `UPDATE objects SET org_id = $1; UPDATE backup_runs SET org_id = $1` (and any other table with `org_id`) after loading `index.sql`. `csvfiles.s3path` holds bare store keys (`OrgId=00D000000000001EAA/Period=...`) that the loader opens directly, so CSV reads keep working. The blob check lists `OrgId=${orgId}/Period=0/files/` so under a rewritten org Id it reports `archive-blob-missing` warnings; erase tests must not assert zero warnings (use `FIXTURE_STORE`-style assertions only on rows) or the helper may skip the blob check. Also run `dropTestArchiveOrg` in `afterAll` (clears rows by `org_schema`) and use a random hex org Id per file. One test against the real fixture org Id may run under `describe.skipIf(!usingPglite)` with the reason printed. Alternative considered and rejected: a loader/erase option to override the ledger key (test-only code path in production API).
**Warning signs:** `load.test.ts` flaking with `loaded: 66` on Postgres only.

### Pitfall 2: A fully ledgered object yields no group and no report row
**What goes wrong:** Skip counts silently vanish for an object whose every winner is erased; `--summary` totals disagree with the ledger.
**How to avoid:** Count skips in the filter wrapper (per `objectName`), not in `loadGroup`; report them on `LoadReport.ledgerSkipped`. Test: erase every row of one small object, reload, assert the count appears and the table is empty.

### Pitfall 3: Different Id spellings or case
**What goes wrong:** Ledger holds the 18-char canonical Id; the index may hold 15 or 18 characters (collapsed by `left(id,15)` in `winnerSql`); CSV cells may be 15 chars. Case matters in 15-char Ids.
**How to avoid:** Compare only on the 15-character prefix, case-sensitively, on both sides; ledger stores canonical 18; never `lower()`. Test: ledger via an 18-char Id, index/CSV row with the 15-char spelling (use `openIndexFromRows` for a hand-built index).

### Pitfall 4: `--id` repeatable breaks the shared `parseArgs` typing
**What goes wrong:** `parseArgs` with `id: { type: "string", multiple: true }` makes `values.id` `string[]`; `common(values: Record<string, string | boolean | undefined>)` and `ParsedValues` no longer typecheck.
**How to avoid:** Widen `ParsedValues`/`common` parameter type to include `string[]`, or declare the option only once and read it via a typed accessor. Other new options: `ids-file`, `reason`, `operator` (strings), `cascade`, `dry-run`, `confirm-erase` (booleans). Update `USAGE`, the header comment of `main.ts`, and add `positionals[1] === "erase"`; the "unknown archive command" message still applies for others.

### Pitfall 5: Printing a value by accident
**What goes wrong:** pg error text (`duplicate key value violates ... Key (id)=(...)`), a thrown validation error that interpolates the Id, `--reason` echoing, `err.stack` from the top-level handler in `packages/cli/src/index.ts`.
**How to avoid:** Own error class (`ArchiveEraseError`) with counts/line-numbers-only messages; catch everything in `archiveErase` and print a sanitised line (reuse the `sanitizeAbort` approach: export a shared helper rather than copying if the planner wants; otherwise duplicate the ~10 lines). Test: run erase with a deliberately failing step and assert no output line contains any 15-char prefix of an erased Id or a marker string (also for `--json`). `--reason` is restricted (D-16): suggest `^[A-Za-z0-9][A-Za-z0-9._:/#-]{0,63}$`; `--operator` the same character class (`@` allowed so an email works, e.g. `^[A-Za-z0-9][A-Za-z0-9._@:/#-]{0,63}$`). Planner's call; both must be required for a real run and may be omitted for a dry-run.

### Pitfall 6: Erase while `orglet up` serves the same org
**What goes wrong:** An in-flight Bulk query job (read-only class, allowed in archive mode) computed its result before the erase and inserts `bulk_query_rows` after the purge commits, re-introducing a copy; `up` also holds no caches of record data, so queries after COMMIT are fine. Roll-up/status endpoints are unaffected.
**How to avoid:** Document "stop the server before erasing" in the output and README (cheap, honest); optionally purge Bulk jobs a second time is not possible after commit. Do not add cross-process locking in this phase. Flag it in the open questions.

### Pitfall 7: `_erase_plan` temp table and pglite-socket
**What goes wrong:** pglite-socket serves one session; a TEMP table is session-scoped and fine, but the target transaction must not overlap another open transaction on the same instance (the Phase 18 research found cursor transactions deadlock there). Erase uses only the target pool; the index is not opened by erase.
**How to avoid:** Run the whole erase on a single connection (`pool.connect()` / `withTransaction`); ensure the test calls `eraseArchive` without a concurrent open transaction on the same pglite. Note pglite compat for `= ANY($1::text[])` and `ON CONFLICT` is fine (used elsewhere); `CREATE TEMP TABLE ... ON COMMIT DROP` should be smoke-tested in `pglite-compat`-style on the first plan (LOW-risk, not verified here).

### Pitfall 8: `dropBulkJobs` takes a `Pool`
It calls `pool.query` only, so widening its parameter to `Queryable` is a pure type change (it is also called from `reset` with a Pool, still valid). Do it so the purge sits inside the erase transaction.

### Pitfall 9: Cascade scans
Each cascade pass scans child tables by an unindexed FK column; archive DDL has no FKs and (verify in `ddl.ts` archive variant) probably no indexes on lookup columns. Acceptable for an operator CLI; document the cost, and print a progress line per object unless `--quiet/--json/--summary`. Do not add indexes in this phase.

## Code Examples

### Loader filter (load.ts, between `streamWinners` and `groupsOf`)
```typescript
// Pattern derived from load.ts:324 and select.ts; skipped counted per object, ids never kept in the report.
async function* withoutErased(winners: AsyncIterable<IndexWinner>, erased: ReadonlySet<string>, skipped: Map<string, number>): AsyncGenerator<IndexWinner> {
  for await (const w of winners) {
    if (erased.has(w.id.slice(0, 15))) {
      skipped.set(w.objectName, (skipped.get(w.objectName) ?? 0) + 1);
      continue;
    }
    yield w;
  }
}
// for await (const group of groupsOf(withoutErased(streamWinners(index, orgId, versionBound), erased, skipped))) { ... }
```

### Ledger read/append (schema/erasures.ts sketch)
```typescript
// Same guard pattern as readOrgMode: never create on read.
export async function readErasedIdSet(db: Queryable, sourceOrgId: string): Promise<Set<string>> {
  const t = await db.query<{ t: string | null }>("SELECT to_regclass($1)::text AS t", [`${INTERNAL_SCHEMA}.erasure_ledger`]);
  if (t.rows[0]?.t == null) return new Set();
  const res = await db.query<{ k: string }>(`SELECT left(record_id, 15) AS k FROM ${TABLE} WHERE source_org_id = $1`, [sourceOrgId.slice(0, 15)]);
  return new Set(res.rows.map((r) => r.k));
}

// Inside the erase transaction; rowCount = newly ledgered.
// INSERT INTO "_orglet"."erasure_ledger" (source_org_id, record_id, object_name, reason, operator, org_schema)
// SELECT $1, p.id, p.obj, $2, $3, $4 FROM _erase_plan p ON CONFLICT (source_org_id, record_id) DO NOTHING
```

### Cascade closure pass (sketch; names via schema helpers)
```typescript
// For each (parent object in plan) x (ChildRelationship with cascadeDelete): add existing children, repeat to fixpoint.
const rels = schema.childRelationships(parent.name).filter((r) => r.cascadeDelete);
// INSERT INTO _erase_plan (obj, id, named, present)
// SELECT $child, c."id", false, true FROM <org>.<childTable> c
// WHERE c.<fkCol> IN (SELECT id FROM _erase_plan WHERE obj = $parent) ON CONFLICT (id) DO NOTHING
```

### HTTP refusal regression (new tests in readonly.test.ts / soap-readonly.test.ts)
- `POST /services/data/vXX/jobs/ingest` with `{"object":"Account","operation":"hardDelete"}` in an archive org -> 403 with the read-only error, and `GET`ting `_orglet.bulk_ingest_jobs` count stays 0 (guard runs in `onRequest`, before body handling; `ROUTE_CLASSES` classifies this route `write`). Also `PATCH /jobs/ingest/:id` (state change) and `DELETE /jobs/ingest/:id`.
- SOAP `emptyRecycleBin` is already in `soap-readonly.test.ts` `WRITES`; add a case asserting a record that was "emptied" is still queryable, and add a test that no registered route name/URL contains `emptyRecycleBin` (REST has none).
- The existing route-classification test (Phase 17 D-06) already fails when a new route is unclassified; erase adds no routes, so this stays green.

## State of the Art

| Old Approach | Current Approach | When Changed | Impact |
|--------------|------------------|--------------|--------|
| Tombstone keyed by `org_schema` (research D4/P13 sketch) | Keyed by source org Id, org_schema informational | CONTEXT D-14 (2026-12-02) | Reset + load into another schema cannot resurrect |
| `reset --drop-erasures` (research D4) | None; manual SQL | CONTEXT D-15 | Ledger append-only |
| Purge only jobs mentioning the Id (P13) | Purge all Bulk jobs for the org schema | CONTEXT D-07 | Simple and certain; client re-creates jobs |

**Deprecated/outdated:** none in the toolchain for this phase.

## Open Questions

1. **Archives loaded before this phase have no `source_org_id`.**
   - What we know: the mode row has no column today; the loader had the Id and used it only for the blob-store prefix (`blobStoreConfigFor(location, orgId)` persists `OrgId=<id>/Period=0` inside the `blob_store` jsonb `prefix` for fs/s3).
   - What's unclear: whether to also parse the org Id back out of `blob_store.prefix` as a convenience. It would work but is brittle and implicit.
   - Recommendation: explicit `--org-id` fallback on `erase` (validated like load's), written back to the mode row once; refuse otherwise. Mention in README. (The blob prefix parse is a possible cheap convenience; not recommended.)
2. **Dry-run exit code when the plan is refused (D-02/abort).** Recommendation: exit 1 with the same message a real run prints; exit 0 for a valid plan.
3. **Erase while `up` is running.** Recommendation: document and print "stop the server first"; no locking. Planner may add a cheap `pg_advisory_lock` shared with Bulk if desired, but nothing in `up` takes one today.
4. **`--object` option.** Not needed: the object always comes from the key prefix (D-11). Recommendation: omit.
5. **Unmodelled-object Ids.** Refused as "unknown key prefix" even if the backup holds them; a later load with a fuller retrieve would load such a record. Recommendation: document; operator can first add the object to the retrieve.
6. **`pglite` temp-table behaviour** over pglite-socket was not exercised in this research; verify in the first erase test (fallback: a regular table in a throwaway schema is unattractive; prefer an `unnest` array in memory for small closures).
7. **ledger `check`/status for archives without `sourceOrgId`:** show `unknown`/null rather than 0.

## Environment Availability

| Dependency | Required By | Available | Version | Fallback |
|------------|------------|-----------|---------|----------|
| Node | build/test | repo pins 22 (`.nvmrc`) | not probed | - |
| Postgres 16 (Docker) | `test-postgres` CI and local `ORGLET_DATABASE_URL` runs | not probed in this session (no commands were run against Docker) | - | pglite (default when `ORGLET_DATABASE_URL` unset); every phase test must run on both, and the Pitfall 1 isolation only matters on Postgres |
| pglite + pglite-socket | default test DB | in repo devDependencies (`test/db.ts`) | per lockfile | - |

No external service, CLI tool or network access is needed by the phase itself. Step 2.6 otherwise skipped (code/config-only changes).

## Validation Architecture

### Test Framework
| Property | Value |
|----------|-------|
| Framework | vitest ^3.2 (root `vitest.config.ts`, aliases `@orglet/*` to `src/index.ts`; `testTimeout` 30 s, `hookTimeout` 60 s; `maxWorkers: 3` when `ORGLET_DATABASE_URL` is set) |
| Config file | `/Users/johankarlsteen/Development.nosync/local-salesforce/vitest.config.ts` |
| Quick run command | `pnpm vitest run packages/archive/src/erase.test.ts` (pglite, no Docker) |
| Full suite command | `pnpm test` (pglite) and `ORGLET_DATABASE_URL=postgres://orglet:orglet@localhost:5433/orglet pnpm test` after `pnpm db:up` (what CI `test-postgres` runs); plus `pnpm lint` and `pnpm build` (`tsc -b`) |

### Phase Requirements -> Test Map
| Req ID | Behavior | Test Type | Automated Command | File Exists? |
|--------|----------|-----------|-------------------|-------------|
| ERASE-01 | named record is hard-deleted; absent from `runQuery` query and queryAll (no soft-delete row left); other rows unchanged (table hashes of unrelated tables equal) | integration (archive org loaded from fixture, unique org Id) | `pnpm vitest run packages/archive/src/erase.test.ts` | Wave 0 |
| ERASE-01 | `--cascade` removes master-detail and `Cascade`-lookup descendants recursively; without it the run is refused with per-object counts and nothing changes (D-01/D-02) | integration | same | Wave 0 |
| ERASE-01 | cycle in cascade terminates (hand-built self-reference) | unit/integration | same | Wave 0 |
| ERASE-01 | dry-run (no `--confirm-erase` and `--dry-run`) writes nothing: table hashes, ledger count, bulk rows identical; prints counts only | integration | same + `packages/cli/src/archive-erase.test.ts` | Wave 0 |
| ERASE-01 | lookups on surviving rows keep the Id and are counted per object.field (D-03); frozen roll-up value on the parent unchanged (D-19) | integration | `erase.test.ts` | Wave 0 |
| ERASE-01 | ContentVersion/ContentDocument/Link Ids erase exactly the named row, output states blob remains (D-04) | integration | `erase.test.ts` | Wave 0 |
| ERASE-01 | `--id` repeatable, `--ids-file` (blank lines, `#` comments, CRLF, BOM, 15 vs 18 chars, duplicates); invalid line aborts before any write and names the line number only (D-13) | unit (parser) + CLI | `erase.test.ts`, `archive-erase.test.ts` | Wave 0 |
| ERASE-01 | refusals: live org, archive not `loaded`, missing `--reason`/`--operator` on a real run, bad `--reason`, unknown key prefix, `__mdt` Id, missing source org Id | CLI | `archive-erase.test.ts` | Wave 0 |
| ERASE-01 | no HTTP path erases: Bulk ingest `operation=hardDelete` refused 403 and no job row; SOAP `emptyRecycleBin` refused (already in WRITES) and record still queryable; route-classification test still green | integration | `pnpm vitest run packages/api/src/readonly.test.ts packages/api/src/soap-readonly.test.ts` | partly (soap yes; hardDelete case Wave 0) |
| ERASE-01 | one transaction: force a failure after the DELETE step (e.g. missing ledger permission via a test hook or invalid state) and assert rows, ledger and bulk rows all unchanged | integration | `erase.test.ts` | Wave 0 |
| ERASE-02 | ledger row has object, Id, timestamp, reason, operator, source org Id, org_schema; no column holds a value; idempotent re-run adds no row and reports "already ledgered" (D-12); absent Id is ledgered and counted (D-11) | integration | `erase.test.ts` | Wave 0 |
| ERASE-02 | ledger survives `reset` (with `--drop-prefixes --confirm-archive-reset`) - invariant test calling `main(["reset", ...])` then counting ledger rows | CLI integration | `pnpm vitest run packages/cli/src/archive-erase.test.ts` | Wave 0 |
| ERASE-02 | reload from the unchanged backup after reset skips ledgered Ids (also into a different `--org-schema`); not written; report has `ledgerSkipped` per object; exit code 0 with `--strict` unaffected (info) | integration | `pnpm vitest run packages/archive/src/load.test.ts packages/archive/src/erase.test.ts` | Wave 0 (load.test.ts exists; new cases) |
| ERASE-02 | spelling and object-name robustness: 15-char index/CSV Id vs 18-char ledger; fully ledgered object | integration with `openIndexFromRows` | `erase.test.ts` | Wave 0 |
| ERASE-02 | `check --json` `orgMode.erased` and `GET /orglet/status` `erased` count, never Ids | integration | `packages/cli/src/archive-cli.test.ts`, `packages/api/src/status.test.ts` | exist; add cases |
| ERASE-01/02 | generic leftover scan (research P13): after erase, scan every text/varchar/jsonb column of the org schema and of `_orglet` (excluding the ledger table and lookup columns in the D-03 allow-list) for the erased Id and for a unique marker string placed in the record's text fields; zero hits | integration | `erase.test.ts` | Wave 0 |
| ERASE-01 | D-07: bulk query job + rows created before the erase are gone after, other org schemas' jobs untouched | integration | `erase.test.ts` | Wave 0 |
| ERASE-01/02 | output hygiene: captured stdout/stderr/JSON of dry-run, real run and failures contain no erased Id (any 15-char prefix) and no marker string | CLI | `archive-erase.test.ts` | Wave 0 |

Note on D-03 in the leftover scan: the allow-list is `(table, column)` pairs that are Lookup/MasterDetail fields of other rows; assert those match exactly the count the command reported.

### Sampling Rate
- **Per task commit:** `pnpm vitest run packages/archive/src/erase.test.ts` (plus the touched package's test file) and `pnpm lint` for the touched package.
- **Per wave merge:** `pnpm build && pnpm lint && pnpm test` on pglite.
- **Phase gate:** full suite green on pglite and on Postgres 16 (`pnpm db:up`, `ORGLET_DATABASE_URL=...`), before `/gsd:verify-work`. Because the ledger is cross-schema, the Postgres run is the one that proves Pitfall 1 isolation; run it twice in a row to catch leftover ledger rows.

### Wave 0 Gaps
- [ ] `packages/archive/src/erase.test.ts` - ERASE-01/02 behaviours above
- [ ] `packages/cli/src/archive-erase.test.ts` - CLI contract, refusals, reset-survival, output hygiene
- [ ] `packages/schema/src/erasures.test.ts` - ledger DDL, append idempotence, reader guard when table absent, `source_org_id` round trip in `modes.test.ts`
- [ ] `test/heimdall.ts` - `openFixtureIndex({ orgId })` variant rewriting `org_id` in `objects` and `backup_runs` (unique org Id per test file; Pitfall 1)
- [ ] `test/archive.ts` - confirm `dropTestArchiveOrg` clears the ledger by `org_schema` (it will, via the `org_schema` column scan); add a helper that asserts no ledger rows remain for the test's source org Id
- [ ] hardDelete refusal case in `packages/api/src/readonly.test.ts` (or `bulk` archive test)
- [ ] Update `load-report.test.ts` and any `totals:` expectations when `ledgerSkipped` is added
- [ ] Framework install: none (vitest/pglite already present)

## Sources

### Primary (HIGH confidence) - code read this session
- `/Users/johankarlsteen/Development.nosync/local-salesforce/.planning/phases/19-erasure/19-CONTEXT.md`, `.planning/REQUIREMENTS.md` (ERASE-01/02, v2 ERASE-03/04), `.planning/research/PITFALLS.md` P13/P14, `.planning/research/SUMMARY.md` D4
- `packages/archive/src/load.ts`, `select.ts`, `census.ts`, `org.ts`, `preflight.ts`, `index.ts`
- `packages/schema/src/modes.ts`, `internal.ts`, `prefixes.ts` (dropKeyPrefixes, reconcile), `ids.ts`, `db.ts`
- `packages/api/src/readonly.ts`, `bulk/schema.ts`, `routes/misc.ts`; `packages/api/src/soap-readonly.test.ts`, `status.test.ts`
- `packages/cli/src/main.ts`, `load-report.ts`
- `packages/metadata/src/schema.ts` (`childRelationships`, `cascadeDelete`), `build.ts` (MasterDetail -> Cascade, Lookup default SetNull), `types.ts`
- `test/db.ts`, `test/archive.ts`, `test/heimdall.ts`, `vitest.config.ts`, `.github/workflows/ci.yml` (test and test-postgres jobs), `examples/acme-archive/README.md` and `index.sql`

### Secondary / Tertiary
- None. No web or Context7 sources were used; no external API is involved and no query containing project or personal data left the machine.

## Metadata

**Confidence breakdown:**
- Standard stack: HIGH - no new dependency; every helper named was read in the repo.
- Architecture: HIGH for ledger/loader/reset/HTTP-refusal analysis (verified against code); MEDIUM for the temp-table plan on pglite-socket (not exercised), the `/orglet/status` per-request read (design, not yet coded), and test-isolation via a rewritten index org Id (reasoned from loader code: CSV paths come from `csvfiles.s3path`, blob listing from `orgId`).
- Pitfalls: HIGH for 1-5, 8; MEDIUM for 6, 7, 9.

**Research date:** 2026-12-07
**Valid until:** 2027-01-06 or until phase 18/19 code changes materially (internal code, stable otherwise)
