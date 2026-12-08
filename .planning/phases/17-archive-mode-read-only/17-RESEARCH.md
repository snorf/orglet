# Phase 17: Archive Mode & Read-Only - Research

**Researched:** 2026-11-21
**Domain:** Org-mode persistence, write refusal across REST/composite/Bulk/SOAP, side-effect-free `up`, frozen formula and roll-up columns, archive DDL, read-only filesystem blob store (all inside the existing orglet monorepo)
**Confidence:** HIGH on codebase facts (read directly), MEDIUM on the status code (publicly corroborated as an error code, HTTP status unconfirmed), MEDIUM on client behaviour (SDK source read)

<user_constraints>
## User Constraints (from CONTEXT.md)

### Locked Decisions
- **D-01:** Read-only status code is `INSERT_UPDATE_DELETE_NOT_ALLOWED_DURING_MAINTENANCE`, HTTP 403, one constant behind one factory (`Errors.readOnlyArchive()` or equivalent). Researcher should try to confirm from public sources and flag the result; the choice stands unless a public source contradicts it.
- **D-02:** Refusal message carries no `UNSUPPORTED:` marker; it says plainly the org is a read-only archive.
- **D-03:** Same code and shape everywhere: REST sobjects insert/update/upsert/delete (incl. external-id PATCH/DELETE), composite (`/composite`, `/composite/batch`, `/composite/sobjects`, `/composite/tree`) with per-subrequest 403 rather than whole-request failure, Bulk 2.0 ingest refused at job creation (no ingest job row ever created). Bulk 2.0 query jobs and composite retrieve (`POST composite/sobjects/:type`) keep working, so a method-only filter is not acceptable.
- **D-04:** SOAP endpoint in an archive org recognises `create`, `update`, `upsert`, `delete`, `undelete`, `emptyRecycleBin`, `merge` and answers the read-only error as a SOAP fault. All other SOAP calls and every SOAP call in a live org answer as today. No SOAP DML is built.
- **D-05:** Refuse first: no validation rule, trigger executor or hook runs before the refusal. Import mode and archive mode are mutually exclusive; `importMode` must not bypass the refusal.
- **D-06:** Table-driven test enumerates every registered non-GET route and asserts each is refused with the read-only code or on an explicit allow-list; an unclassified new route fails the test.
- **D-07:** Describe is not altered by the mode (`createable`/`updateable`/`deletable`/`calculated` stay metadata truth). Refusal is behavioural.
- **D-08:** No foreign keys in archive-mode DDL; reference columns are plain indexed columns.
- **D-09:** No stub rows; dangling references keep their Id value, relationship traversal yields null; counting is Phase 18.
- **D-10:** `ContentVersion.ContentDocumentId` nullable in archive DDL; describe still `nillable: false`.
- **D-11:** Archive tables carry only the PK on `Id`. No `NOT NULL` beyond the key, no unique indexes (unique/external-id fields get non-unique indexes), no length limits (`text`, unconstrained `numeric`).
- **D-12:** Archive org accepts additive DDL only on `up` (new empty columns/tables); drop and narrow never applied, not even with `--force`. No `schema-drop`/`schema-narrow` for frozen formula/roll-up columns on the next `up`.
- **D-13:** Mode is a persisted row in a new `_orglet` table keyed by `org_schema` (mode, as-of date, source, loaded-at, blob-store config without credentials). `up` reads it before any mode-dependent step; no `--archive` flag; no flag starts an archive org writable. No row means `live`.
- **D-14:** `up` on an archive org writes no data: no `bootstrapOrg`, no `seedCustomMetadata`, no roll-up backfill in `migrate`, no `backfillFormulaRollups`, `admitFormulaRollups` must not remove any roll-up column. `_orglet` bookkeeping writes that are not org data are allowed; the "second `up` leaves every table's row count unchanged" test covers every org table.
- **D-15:** Login in an archive org gives one fixed synthetic reader identity (fixed Id, e.g. "Archive Viewer") with no User row. Credentials accepted as permissively as today. Identity endpoint answers with the synthetic identity. No one can log in as a backed-up user.
- **D-16:** No CLI command creates an archive org. `@orglet/archive` exports one function that creates an empty archive org (mode row plus archive DDL); Phase 17 tests call it and load rows through SQL; Phase 18 reuses it. The mode row is written so a crashed load never looks complete (ordering is the planner's call).
- **D-17:** `__mdt` rows are seeded once by the D-16 function; `up` never syncs them in an archive org; a retrieve whose custom metadata differs from the seeded rows produces a counted warning, not a write.
- **D-18:** `orglet reset` on an archive org refuses without an explicit confirmation flag and says why; with the flag it removes data and the mode row so the schema becomes an ordinary empty org.
- **D-19:** Frozen formula and roll-up fields are real columns holding backed-up values, never recomputed. SOQL allows SELECT, WHERE, ORDER BY, GROUP BY and parent-relationship access for formulas and roll-ups. Live-mode behaviour unchanged (`UNSUPPORTED:soql-formula` and the 999.12 parent-path refusal stay); archive/live difference documented and pinned by tests.
- **D-20:** Mode, as-of date, source, loaded-at exposed at new endpoint `/orglet/status`, outside `/services`. `/limits` untouched. `orglet check` prints mode and as-of date (including `--summary`/`--json`). Built-in UI shows mode and as-of date (minimal indicator).
- **D-21:** Phase 17 builds the read-only `ExternalBlobStore` with a filesystem object store (local directory mirroring `files/<cs[0:4]>/<cs>.<ext>` via `blobKey`), configured from the mode row and wired by the CLI into the engine. `put` refused. `VersionData` download tested against `examples/acme-archive/store`, keeping the Phase 15 contract (404 plus diagnostic for a missing blob, MD5 mismatch reported). S3 store and `@aws-sdk/client-s3` are Phase 18.

### Claude's Discretion
- Naming of the storage concept (`FieldDef.frozen` + `isComputed` versus a `FieldStorage = virtual | stored | frozen` enum); pick one, apply at every `formula !== undefined` / `isVirtual` site, with a grep gate.
- Where the refusal lives in code (engine `refuse()`, defensive `Store` guard, `onRequest` hook for Bulk ingest job creation), as long as D-03, D-05, D-06 hold.
- Name and columns of the mode table, exact refusal message wording (may name the as-of date), synthetic reader's Id and name, the name of the `reset` confirmation flag.
- Whether `/orglet/status` requires a session.
- Exact SQL type mapping for frozen formulas beyond "text formulas `text`, numeric formulas unconstrained `numeric`".
- How `__mdt` drift (D-17) and additive drift (D-12) are named as diagnostic areas.

### Deferred Ideas (OUT OF SCOPE)
- Stub rows (`_orglet.archive_stubs`); formula fields in WHERE/ORDER BY/parent paths in live mode (999.12, SOQLF-01); mode key in `/limits` or response header; `orglet archive init` CLI command; logging in as a backed-up user (AUTH-01, v2); S3-compatible object store (Phase 18); full SOAP data API.
</user_constraints>

<phase_requirements>
## Phase Requirements

| ID | Description | Research Support |
|----|-------------|------------------|
| ARCH-01 | Org mode persisted in `_orglet`; `up` reads it; no flag starts archive writable; `check`, status endpoint and UI show mode and as-of | Mode table (`schema/src/modes.ts` next to `prefixes.ts`/`backfills.ts`), `up` reorder (connect, read mode, then admission), `/orglet/status`, `check` best-effort DB read, UI header span |
| ARCH-02 | Every write refused with one real Salesforce code, HTTP 403; reads keep working; SDKs do not retry | Route classification table + hook, engine guard, SOAP op recognition, jsforce/simple-salesforce behaviour verified from SDK source |
| ARCH-03 | `up` on an archive org writes no data; second `up` leaves all row counts unchanged; synthetic admin session | Six startup write sites enumerated below with file:line; archive-aware `migrate`; read-only identity derivation |
| ARCH-04 | Formula and roll-up fields are stored frozen columns, selectable/filterable/orderable, never recomputed, describe `calculated: true`; no schema-drop/narrow on next `up` | `FieldDef.frozen` + `isComputed`, audited site list, archive column planner shared with migrate so type comparison matches |
</phase_requirements>

## Summary

Everything this phase needs already has a seam in the codebase, but five facts shape the plan. (1) The engine's `refuse()` returns per-record `SaveResult`s and has an `importMode` bypass at `engine.ts:158`; it cannot produce a 403, and Bulk ingest job creation (`routes/bulk.ts:240`) never calls the engine, so a purely engine-level refusal misses a side door. The durable design is a two-layer refusal: an API-layer classification table driven by a Fastify `onRequest` hook keyed on `METHOD + route pattern` (this is what the D-06 test enumerates), plus a defensive engine/Store guard that throws a `DmlError` with httpStatus 403 before `refuse()`. Because composite subrequests go through `app.inject` (`composite.ts:155`) and so through the same hook, `/composite` and `/composite/batch` get per-subrequest 403 for free by classifying the wrappers as allow-listed.

(2) `up` today connects to Postgres only after `admitFormulaRollups` has run (`cli/main.ts:128` versus `:149-158`), and `check` does not touch a database at all. Reading the mode first means reordering `up` (connect, read mode, then choose admission versus freeze) and giving `check` a best-effort database read that must degrade to "mode unknown" without failing, so existing no-database check runs and snapshots in `packages/cli/src/__snapshots__` are not broken. (3) `migrate` cannot be reused unchanged on an archive org: it would add FKs (`migrate.ts:~220-250`), tighten NOT NULL when no row violates (`:176-192`), compare `sqlType` against the live planner's `varchar(80)`/`numeric(18,2)` and emit `schema-narrow` (`reconcileType`, `:265`), drop with `--force`, and run roll-up backfills (`:245-251`). It needs an `archive` option that swaps in an archive table planner and disables those steps; the same planner must feed the creation function so existing and planned types compare equal (that is what makes "no schema-drop/schema-narrow on the next up" hold). (4) Frozen storage is cleanest as `FieldDef.frozen?: true` applied by one pure schema transform at load time, with a single `isComputed(f) = f.formula !== undefined && !f.frozen` predicate replacing the read-path `formula !== undefined` checks; describe keeps reading `f.formula` directly so `calculated: true` and `calculatedFormula` stay untouched. (5) Real Salesforce errors: `INSERT_UPDATE_DELETE_NOT_ALLOWED_DURING_MAINTENANCE` is confirmed as a real error code in restforce's error list; no public source gives its HTTP status, and nothing contradicts D-01, so the choice stands (flagged below).

**Primary recommendation:** Implement the refusal as a classified route table plus `onRequest` hook (single source for D-06) backed by an engine guard; add an archive planner and `archive` option to `migrate`; represent frozen storage as `FieldDef.frozen` with one `isComputed` predicate and a CI grep gate; reorder `up` to read the mode before any mode-dependent step.

## Status code verification (D-01)

| Claim | Evidence | Confidence |
|-------|----------|------------|
| `INSERT_UPDATE_DELETE_NOT_ALLOWED_DURING_MAINTENANCE` is a real Salesforce error code | restforce `lib/restforce/error_code.rb` defines `class InsertUpdateDeleteNotAllowedDuringMaintenance < ResponseError` and maps `"INSERT_UPDATE_DELETE_NOT_ALLOWED_DURING_MAINTENANCE"` in `ERROR_EXCEPTION_CLASSES` (fetched 2026-11-21 from https://raw.githubusercontent.com/restforce/restforce/master/lib/restforce/error_code.rb) | HIGH that the code exists |
| HTTP status Salesforce uses for it | Not stated in restforce (mapping is code string to class only); official StatusCode page blocked for automated fetch; Marketo docs and Salesforce maintenance notices (cited in `.planning/research/FEATURES.md:84`) describe the code and read-only maintenance windows | LOW (unverified); keep as one constant |
| simple-salesforce surfaces HTTP 403 as `SalesforceRefusedRequest`, no retry | `simple_salesforce/util.py` `exception_handler`: `exc_map = {300: ..., 400: ..., 401: SalesforceExpiredSession, 403: SalesforceRefusedRequest, 404: ...}`, raised immediately (fetched from https://raw.githubusercontent.com/simple-salesforce/simple-salesforce/master/simple_salesforce/util.py) | HIGH |
| jsforce does not retry on 403 | Vendored cache `conformance/jsforce/.cache/jsforce/lib/http-api.js:105,228-232`: the only retry path is `isSessionExpired` (HTTP 401) with a refresh delegate; array error bodies are parsed into an error whose `errorCode` is the body's code (`:299-331`) | HIGH |

No public source contradicts D-01, so it stands. Flag for the plan: the HTTP status 403 rests on the simple-salesforce mapping and on the discuss-phase choice, not on an official page; the one-constant factory makes a later manual correction a one-line change. A 401 would be actively wrong (both SDKs treat 401 as expired session and jsforce would attempt a refresh), a 400 would be acceptable but loses the "refused" semantics in simple-salesforce.

## Standard Stack

No new runtime dependencies in this phase (S3 and `@aws-sdk/client-s3` are Phase 18). Everything uses the already-established stack.

| Library | Version (repo) | Purpose | Notes |
|---------|----------------|---------|-------|
| Fastify | 5.12.5 | `onRequest` hook, `onRoute` hook, `app.inject` | `request.routeOptions` exists (docs in `node_modules/.pnpm/fastify@5.12.5/.../Reference/Request.md:79`); `onRoute` documented in Hooks.md:561; `exposeHeadRoutes` default adds HEAD for every GET (filter HEAD in the route-table test) |
| pg | 8.23.0 | mode table, archive DDL | existing `withTransaction`, `ensureInternalSchema` |
| vitest | 3.2.7 | table-driven and row-count tests | per-file pglite via `test/db.ts` when `ORGLET_DATABASE_URL` is unset |
| node:fs / node:stream | Node 22 | filesystem blob store | `createReadStream`, `stat`; reuse `blobKey` from `engine/blobs.ts` |

Installation: none. Environment note: `node --version` on this machine reports v18.20.8, but the project requires Node >= 22 (`.nvmrc`, `engines`, pglite-socket needs Node 19+). Run tests under Node 22 (`nvm use`).

## Architecture Patterns

### Recommended placement (respecting the layering in CONVENTIONS/ARCHITECTURE)

```
packages/schema/src/modes.ts        # _orglet.org_mode table: ensure/read/write/drop (follows prefixes.ts, backfills.ts)
packages/schema/src/ddl.ts          # planTable(schema, obj, { archive }) : archive column/index variant
packages/schema/src/migrate.ts      # MigrateOptions.archive: archive planner, additive only, no backfill
packages/metadata/src/frozen.ts     # freezeSchema(build): sets FieldDef.frozen on formula + roll-up fields
packages/engine/src/errors.ts       # Errors.readOnlyArchive() / DmlError 403 factory
packages/engine/src/engine.ts       # DmlEngineOptions.mode; guard before refuse(); mutually exclusive with importMode
packages/engine/src/blobs.ts        # (unchanged interface) ExternalBlobStore implementation lives in @orglet/archive
packages/api/src/readonly.ts        # route classification table + onRequest hook + SOAP op sniffing
packages/api/src/routes/misc.ts     # GET /orglet/status
packages/archive/src/org.ts         # createArchiveOrg(pool, schema, opts): mode row, archive DDL, __mdt seed
packages/archive/src/fsblobs.ts     # FsBlobStore (read-only) implementing BlobStore
packages/cli/src/main.ts            # up reorder, check mode line, reset confirmation flag, blob store wiring
```

Why the mode table lives in `@orglet/schema`, not `@orglet/archive`: `cli`, `api` and `engine` must read the mode, and `archive` imports downward (it would need `metadata`, `schema`, `engine`; Phase 16 D-14 forbids it importing `api`). `packages/archive` today imports no other `@orglet/*` package, so adding `metadata`, `schema`, `engine` dependencies plus tsconfig `references` is part of this phase. The DDL variant also must be in `schema` because `migrate` (schema) consumes it.

### Pattern 1: Route classification table + hook (owns D-03 and D-06)

**What:** one exported `Map<string, RouteClass>` keyed `"METHOD pattern"`, `RouteClass = "write" | "read" | "auth" | "wrapper" | "soap"`. A single `onRequest` hook registered after the auth hook, only when the org is archive, looks up `req.method + " " + req.routeOptions.url`; `"write"` answers `sendErrors(reply, 403, [apiError(code, message)])`. Routes missing from the table fail the D-06 test; at runtime an unclassified non-GET route in archive mode must be refused (fail closed), not allowed.

**Why this shape:** a method filter breaks composite retrieve (`POST composite/sobjects/:type`, `composite.ts:119`) and Bulk query jobs (`POST jobs/query`, `bulk.ts:346`); a path prefix filter breaks both; only pattern-keyed classification is exact.

**D-06 test mechanics:** `createApiServer` must expose its registered routes. Add `app.addHook("onRoute", ...)` as the first statement in `createApiServer` (before any `register*Routes`) that records `{method, url}` into an array exposed on the returned instance (for instance `app.decorate("routeTable", ...)`). The test iterates it, drops `GET`/`HEAD`/`OPTIONS`, and asserts each key is in the table. Expected keys with `PUT` also present (`bulk.ts:269`) and `DELETE`. Verify HEAD handling: `exposeHeadRoutes` is on by default.

Then a second layer in the same test: for every route classed `write`, call it in an archive org with `app.inject` and assert HTTP 403 plus `errorCode` equal to the constant, and assert the row-count snapshot of every org table and `_orglet.bulk_*` ingest job table is unchanged.

### Pattern 2: Engine guard (defence in depth, D-05)

`DmlEngine` gets an option `mode: "live" | "archive"` (default `live`; default-off object so existing suites and conformance legs run unchanged, per PITFALLS P25). Constructor throws if `mode === "archive" && importMode`. `insert/update/upsert/delete/undelete` (`engine.ts:174-263`) call the guard before `refuse()`: `throw new DmlError(READ_ONLY_CODE, message, 403)`. The existing server error handler already maps `DmlError` to `sendErrors(reply, err.httpStatus, [apiError(...)])` (`server.ts:146`), so no handler change is needed. Throwing rather than returning per-record `SaveResult`s gives a whole-request 403 (correct for the collection routes), and composite wrappers still report per-subrequest 403 because each subrequest is its own injected request. `statusFor` in `sobjects.ts:17-23` stays unchanged because the refusal throws before any `SaveResult` exists.

### Pattern 3: Frozen storage

`FieldDef.frozen?: true` (set by `freezeSchema`) plus predicates in `@orglet/metadata` (so every package can import without cycles):
`isComputed(f) = f.formula !== undefined && f.frozen !== true`. Describe (`api/describe.ts:118-119`) keeps `f.formula`/`f.rollup` so `calculated: true` and `calculatedFormula` are untouched (D-07). This keeps the formula text (useful for describe and for a possible future thaw) and avoids a second field representation. Recommended over the `FieldStorage` enum because the enum would have to be threaded through the metadata JSON baseline and the build, while a post-build transform touches only this phase's call sites.

### Anti-Patterns to Avoid
- **Method-only or prefix-only refusal filter.** Breaks composite retrieve and Bulk query jobs (D-03).
- **Refusing inside `refuse()`.** It returns `SaveResult[]` per record, sits behind the `importMode` bypass, and Bulk ingest creation never reaches it.
- **Letting `migrate` run archive orgs with the live planner.** It will add FKs, add NOT NULL and report `schema-narrow` on every `text`/`numeric` column (see Pitfall 3).
- **Running `admitFormulaRollups` for archive orgs.** It removes roll-up columns the backup has (D-14); the archive path calls `freezeSchema` instead.
- **Opening the mode as a CLI/env flag.** D-13 forbids any way to start an archive org writable.

## Enumerations required by the planner

### Non-GET routes to classify (verified by grep of `app.(post|patch|put|delete)`, 2026-11-21)

| Route | file:line | Class in archive | Notes |
|-------|-----------|------------------|-------|
| `POST /services/Soap/:api/:version` | `routes/login.ts:23` | soap | Login unchanged. In archive: sniff first Body child; known write ops answer fault. See SOAP section |
| `POST /services/oauth2/token` | `login.ts:51` | auth (allow) | Synthetic identity in archive |
| `POST sobjects/:type` | `sobjects.ts:78` | write | |
| `PATCH sobjects/:type/:id` | `sobjects.ts:189` | write | |
| `DELETE sobjects/:type/:id` | `sobjects.ts:197` | write | |
| `PATCH sobjects/:type/:field/:value` | `sobjects.ts:234` | write | upsert by external id |
| `DELETE sobjects/:type/:field/:value` | `sobjects.ts:252` | write | |
| `POST composite/sobjects` | `composite.ts:80` | write | collection create |
| `PATCH composite/sobjects` | `composite.ts:88` | write | collection update |
| `DELETE composite/sobjects` | `composite.ts:95` | write | collection delete |
| `POST composite/sobjects/:type` | `composite.ts:119` | read (allow) | composite retrieve |
| `PATCH composite/sobjects/:type/:field` | `composite.ts:131` | write | collection upsert |
| `POST composite` | `composite.ts:174` | wrapper (allow) | subrequests pass through `app.inject` (`:155`) and hit the hook |
| `POST composite/batch` | `composite.ts:201` | wrapper (allow) | same |
| `POST composite/tree/:type` | `composite.ts:220` | write | |
| `POST jobs/ingest` | `bulk.ts:240` | write | refuse before object/operation validation and before `store.createIngestJob`, so no job row |
| `PUT jobs/ingest/:id/batches` | `bulk.ts:269` | write | |
| `PATCH jobs/ingest/:id` | `bulk.ts:278` | write | |
| `DELETE jobs/ingest/:id` | `bulk.ts:308` | write | |
| `POST jobs/query` | `bulk.ts:346` | read (allow) | writes a `_orglet.bulk_query_*` job row: bookkeeping, not org data |
| `PATCH jobs/query/:id` | `bulk.ts:416` | read (allow) | abort |
| `DELETE jobs/query/:id` | `bulk.ts:430` | read (allow) | removes a query job |

Gaps and cautions: composite subrequest methods are only GET/POST/PATCH/DELETE/PUT through `inject`; a composite subrequest pointing at `/composite` is not guarded against recursion today (unchanged). `GET` routes were checked for side effects (none write). There is no `/emptyRecycleBin` or hardDelete REST route; Bulk `hardDelete` is an ingest `operation` value (`bulk.ts` INGEST_OPERATIONS) and is covered by refusing `POST jobs/ingest` outright.

### Startup write paths in `orglet up` (`packages/cli/src/main.ts`)

| # | Site | file:line | Writes | Archive action |
|---|------|-----------|--------|----------------|
| 1 | `reconcileKeyPrefixes` | `main.ts:160` (impl `schema/src/prefixes.ts`) | `_orglet.key_prefixes` | Allowed (bookkeeping, not org data); must be idempotent so a second `up` changes nothing. Verify it does not rewrite rows when nothing changed |
| 2 | `migrate` | `main.ts:169` | DDL; roll-up backfill UPDATEs at `schema/src/migrate.ts:245-251` (`rollupBackfillSql`); `ADD COLUMN` + backfill of a newly added roll-up column at `:150-151` | Archive option: additive DDL only, no backfills (new roll-up column stays empty and frozen), no drop/narrow/FK/NOT NULL even with `--force` |
| 3 | `bootstrapOrg` | `main.ts:174` (impl `engine/src/bootstrap.ts`) | Organization, Profile, admin User, RecordType, BusinessHours, UserLicense rows (idempotent but inserts when absent) | Skip entirely. Needs a read-only replacement that returns `{ session, recordTypeIds }` (see Session) |
| 4 | `seedCustomMetadata` | `main.ts:178` | `__mdt` rows | Skip; seeded once by `createArchiveOrg` (D-17); `planCustomMetadataSeed` warnings stay but are about drift only |
| 5 | `prepareBulk` | `main.ts:180` (`api/src/bulk/schema.ts:19-63`) | creates `_orglet.bulk_*` tables, marks in-flight jobs `Failed`, purges jobs older than 7 days | Allowed (bookkeeping); the row-count test must exclude `_orglet.bulk_*` or only assert idempotence across the second `up` |
| 6 | `engine.backfillFormulaRollups()` | `main.ts:188` (impl `engine.ts:726-777`) | UPDATE of roll-up columns, markers in `_orglet.rollup_backfills` | Skip in archive |
| 7 | `admitFormulaRollups` (not a write, but removes columns) | `main.ts:128` and `:79` (`check`) | none | Replace by `freezeSchema` in archive |

Also in `up`: `DmlEngine` construction (`main.ts:183`) takes `customMetadata: cmdt`; the engine must be constructed with `mode: "archive"`. `createApiServer` is called with `organizationId`, `recordTypeIds` from `boot` (`main.ts:~196`), which an archive `up` has to supply without bootstrap (see Session).

### Every `formula !== undefined` / `isVirtual` / `.rollup` site (grep of `packages/*/src`, non-test)

Classify each as read-path (must change to `isComputed` or skip frozen), write-path (unreachable once writes are refused; still switch for consistency or leave with a comment), or metadata (leave).

| Site | Path | Class | Archive change |
|------|------|-------|----------------|
| `isVirtual` | `schema/src/columns.ts:44-45` | read/DDL | `formula !== undefined && !frozen` (or call `isComputed`); drives `columnFor` (`:111`), Store select list (`engine/store.ts:21`), `planTable` |
| `columnFor` | `schema/src/columns.ts:110-123` | DDL | archive variant: no `notNull` beyond `Id` (the `SYSTEM_NOT_NULL`, `MasterDetail`, `STRUCTURAL_NOT_NULL`, Checkbox `notNull: true` + `default false` rules all go) |
| `sqlTypeFor` | `schema/src/columns.ts:~52-90` | DDL | archive variant: `text`/`numeric`/`date`/`timestamptz`/`time`/`boolean`; see Open Question 1 for Id and reference columns |
| `store.ts` | `engine/src/store.ts:19-21` | read | follows `isVirtual` |
| SOQL where-field resolution | `soql/src/compile.ts:236` (polymorphic `Owner.Name` contributors) | read | `isComputed` so a frozen formula contributes |
| SOQL `expr()` | `soql/src/compile.ts:244` | read | `isComputed` guard so `UNSUPPORTED:soql-formula` stays for live and frozen fields become plain column expressions (WHERE/ORDER BY/GROUP BY) |
| SOQL select `addField` | `soql/src/compile.ts:350-357` | read | `isComputed`; frozen field is selected as a column; also lifts the parent-relationship refusal (D-19) |
| `computeFormulaFields` | `engine/src/query.ts:64-103` | read | no-op automatically: `shape.computed` is empty when compile treats frozen as columns |
| `engine.retrieve`/`project` | `engine/src/engine.ts:301-311` | read | `applyFormulaFields` iterates the registry; once the registry skips frozen it is a no-op, but `project` still runs `loadGlobals` and `loadParents` queries; short-circuit when no computed fields |
| `FormulaRegistry` constructor | `engine/src/formulas.ts:59,61,67` | read | filter by `isComputed` so frozen formulas are not compiled (no compile warnings for archive formulas using unsupported functions) and no defaults are applied |
| `engine.ts:859` required-field check | `engine/src/engine.ts:859` | write | unreachable in archive |
| `coerce.ts:145-146` | `engine/src/coerce.ts` | write | unreachable |
| `engine.ts:801-803` roll-up insert default | `engine/src/engine.ts` | write | unreachable |
| `recomputeRollups` | `engine/src/engine.ts:599-660` | write | unreachable |
| `RollupRegistry` | `engine/src/rollups.ts:64-75, 111, 142` | write-support | skip frozen roll-ups (and do not compile their formula inputs) so engine construction has no warnings |
| `backfillFormulaRollups` | `engine/src/engine.ts:726` | startup write | not called |
| `rollup-admission.ts` | `formula/src/rollup-admission.ts:48-167` | startup | not run in archive |
| `rollup-inputs.ts` | `formula/src/rollup-inputs.ts:28` | admission helper | not run |
| `isFormulaRollup`/`readsFormula` | `schema/src/rollup.ts:134-141` (also `:73`) | migrate | only used to pick `pending` versus `backfills` at `migrate.ts:150-151`; not reached in archive |
| `migrate.ts:150-151` | `schema/src/migrate.ts` | startup write | gated by archive option |
| `describe.ts:118-119` | `api/src/describe.ts` | metadata | leave unchanged (D-07) |
| `metadata/build.ts:240,325-329,414` | `metadata/src/build.ts` | metadata | leave; build still marks formulas readOnly/nillable and roll-ups readOnly |
| `metadata/rollup.ts:213` | `metadata/src/rollup.ts` | metadata | leave (roll-ups-as-roll-up-input rule, build-time only) |

Grep gate (add as a test or script, durable per CONTEXT specifics): fail when `formula !== undefined`, `formula === undefined` or `isVirtual(` appears in `packages/{engine,soql,schema,api}/src` non-test files outside an allow-list file:line set (describe, build, rollup-admission, rollup-inputs, the `isComputed` definition). Implement as a vitest file that reads sources with `fs`, so it runs in the normal suite.

Roll-ups are already stored columns (`metadata/build.ts:407-415`) and SOQL has no `.rollup` branch, so roll-up SELECT/WHERE/ORDER BY already work; frozen roll-ups need only: skip admission, skip backfill, skip recompute, keep the column in the archive DDL. Add tests anyway because D-19 promises it.

## Archive DDL (D-08, D-10, D-11, D-12)

- `planTable(schema, obj, { archive: true })` returns: columns for every non-virtual field **plus frozen formula fields** (type from the formula's return type; `text`/`numeric` unconstrained; `boolean`, `date`, `timestamptz`, `time` unchanged), `Id` as `PRIMARY KEY`, no FKs, no `notNull`, no unique indexes, non-unique indexes on unique/external-id fields and on reference columns, no sequences (AutoNumber values come from the backup; `ddl.ts` `sequences` should be empty in archive mode), and no `isdeleted`-partial-unique logic.
- Compound fields (`Address`, `Name`, `Location`) stay virtual (they are computed from component columns, which are backup columns). Confirm with the fixture that component columns exist.
- Blob (`Base64`) columns: keep the column (existing `isBlob` convention) but it stays unused in archive (bytes live behind the external store); loader writes nothing there.
- Migrate in archive mode: reuse the same `existingColumns` read, compare against the archive planner's types (so equal), run step 1 (additive tables/columns, empty), skip: drop column/table (also with `force`), `reconcileType` (never ALTER TYPE), 1b NOT NULL tightening, FK creation, roll-up backfills; keep step 2 index creation (non-unique, idempotent via `existingIndexNames`). Name the new diagnostics per D-12 discretion: for example `archive-schema-additive` info for added columns/tables; reuse `schema-drop`/`schema-narrow` only in live mode. Per D-12 the next `up` must report none of those for frozen columns: this holds because the planner now emits the columns (the live planner would report `schema-drop` for the stored formula column since it has none, and `schema-narrow` for `varchar`-versus-`text` comparisons).
- Indexes created by the live planner on a table that already existed (for example a previously live org converted by hand) are not an archive concern; `createArchiveOrg` creates empty orgs only.

## Mode table and creation function (ARCH-01, D-13, D-16)

Suggested table (names are discretion): `_orglet.org_mode(org_schema text primary key, mode text not null check (mode in ('live','archive')), as_of timestamptz, source text, loaded_at timestamptz, blob_store jsonb, created_at timestamptz not null default now())`. Created with the same `ensureInternalSchema` advisory-lock plus `CREATE TABLE IF NOT EXISTS` pattern as `key_prefixes` (`schema/src/prefixes.ts:230-239`) and `rollup_backfills` (`schema/src/backfills.ts:6-13`). Expose `ensureModeTable`, `readOrgMode(pool, orgSchema): OrgMode` (absent row returns `{ mode: "live" }`), `writeOrgMode`, `markLoaded`, `dropOrgMode`. `orglet reset` must read the mode before dropping, and call `dropOrgMode` next to `dropRollupBackfills` (`main.ts:217-229`).

Crash safety (D-16): write the mode row first, with `mode='archive'` and `loaded_at = NULL`, then create the archive DDL (`migrate({archive:true})`), then seed `__mdt`. A crash at any point leaves an org that is already archive (refuses writes, `up` finishes the additive DDL) and visibly not loaded (`loaded_at` null, reported by `/orglet/status` and `check`). Phase 18's loader sets `loaded_at` last. The reverse order would leave archive-shaped tables with no mode row, which `up` would treat as live and bootstrap into.

The `__mdt` seed in `createArchiveOrg` calls the same `planCustomMetadataSeed` and `seedCustomMetadata` code, but those need a `userId` for audit fields (`main.ts:178` passes `boot.session.userId`). In an archive org there is no admin row; use the synthetic reader Id as the audit user (it is only written into `CreatedById`/`LastModifiedById`, and under D-08 there is no FK to reject it) and record that this is the only org-data write of the creation function.

## Session, identity and `up` ordering (ARCH-03, D-15)

- `createApiServer` needs `organizationId` and `recordTypeIds`, which `bootstrapOrg` returns today. For archive derive them read-only: `organizationId` from `SELECT id FROM organization LIMIT 1`, falling back to a fixed constant when the table is empty; `recordTypeIds` from the `RecordType` rows (same key form as `bootstrapOrg`: lower-cased `<object>.<developerName>`). Put this in `@orglet/archive` or `engine` as `readArchiveIdentity(pool, schema, orgSchema)`.
- `SessionStore.loginAs` (`api/src/auth.ts:46-62`) reads the User row by Username and returns undefined for unknown users; in archive mode `login`/`loginAs`/`resolve` must return a `LoginResult` built from the fixed synthetic identity (`Session { userId, profileId, organizationId }`, `user: RecordData` with `Id`, `Username`, `FirstName`, `LastName`, `Email`). Pass `mode` into `SessionStore` (default live). The `/id/:org/:user` endpoint (`login.ts:125`) and SOAP login body (`login.ts:41-48`) use `login.user`, so they answer with the synthetic identity with no further change. Refresh-token and client-credentials grants (`login.ts:51+`) go through the same functions. `clientCredentialsUser` default `admin@orglet.local` is irrelevant in archive.
- Fixed Id must satisfy `normalizeId`/key-prefix conventions for a User (prefix `005`); choose a clearly synthetic constant such as `005000000000000AAA` and document that it never appears in the User table. Because there is no FK (D-08) and no stub (D-09), `OwnerId`/`CreatedById` joins never resolve to it.
- `up` order for an archive org: connect pool, read mode (new `readOrgMode`), load schema, `freezeSchema` (instead of `admitFormulaRollups`), warnings, `reconcileKeyPrefixes`, `migrate({archive:true})`, `prepareBulk`, identity read, `new DmlEngine(..., { mode: "archive" })`, create blob store from the mode row, `createApiServer`. Today the pool is created at `main.ts:149`, after admission at `:128`; moving the mode read earlier requires moving the connection-failure message block (`:149-158`) with it. For `live`, behaviour must be byte-for-byte unchanged (existing `cli/src/main.test.ts` and snapshots guard this).
- `up --import` combined with an archive org must exit with an error before touching anything (D-05).
- Blob store wiring: `createApiServer` has no blobs option and the CLI never passes a store (`main.ts:183`); the engine takes `DmlEngineOptions.blobs` (`engine.ts:52-53`, default `InlineBlobStore` at `:133`). Pass the `FsBlobStore` into the `DmlEngine` constructor; the API reads through `ctx.engine.blobs` (`sobjects.ts` VersionData route) so no API change is needed.

## SOAP (D-04)

Today the single SOAP route handles login for any body. Facts the planner must handle:
1. `login.ts:23` only matches `/services/Soap/:api/:version`, but the login response advertises `serverUrl = /services/Soap/u/<version>/<orgId>` (`login.ts:~39`). A client that follows `serverUrl` for a data call gets 404 today because there is no four-segment route. To recognise write operations a client actually sends, register the route with an optional org-id segment (`/services/Soap/:api/:version/:orgId?`) or add a second route. This is an existing gap, not new behaviour; keep it minimal.
2. Detect the operation by the first element child of `soapenv:Body`, reusing the local `tag()` regex style in `login.ts:15`. In archive mode, for `create|update|upsert|delete|undelete|emptyRecycleBin|merge`, answer a fault: `faultcode sf:INSERT_UPDATE_DELETE_NOT_ALLOWED_DURING_MAINTENANCE`, `faultstring` with the message; reuse `soapFault` in `login.ts:8-14` (note it hard-codes a `LoginFault` detail element, so generalise the detail element name for non-login faults). Every other body, and everything in live mode, answers as today.
3. HTTP status: the success criterion and D-01 say 403 everywhere, but the SOAP 1.1 binding conventionally answers faults with HTTP 500 and the existing login fault uses 500 (`login.ts:~27`). Recommendation: honour the written success criterion (403) and pin it in the test; list it as an open question for confirmation, since neither SDK in scope issues SOAP DML (simple-salesforce uses SOAP only for login; jsforce SOAP DML is not part of the conformance legs).
4. The SOAP route is outside the `protectedPath` regex in the auth hook (`server.ts:~119`), so the refusal for SOAP must live in the route, and the D-06 table classifies it `soap`, with a dedicated test posting each of the seven operations plus a login.

## Frozen reads in SOQL (D-19)

- Once `frozen` fields are columns, the compiler's `expr()` and `addField` need only the `isComputed` swap; no new SQL. Parent traversal (`Account.Formula__c` from Contact) is gated at `compile.ts:350` (`target !== shape` throws `soql-formula`); the same swap lifts it.
- GROUP BY / aggregate functions on frozen numeric columns: they behave as ordinary numeric columns (`numeric` unconstrained). Describe stays `calculated: true`, so clients that check `calculated` before writing still behave.
- Pin the live-versus-archive difference in tests: the same SOQL on a live org keeps raising `UNSUPPORTED:soql-formula`; in the archive org it returns rows.
- Aggregation over roll-up columns, `ORDER BY` on them and filters on roll-up fields should be tested because D-19 lists them.

## Read-only filesystem blob store (D-21)

- Implement `FsBlobStore implements BlobStore` (`engine/src/blobs.ts:28-33`): `kind: "external"`, `put` rejects with the read-only error, `open(client, ref)` builds the path as `join(root, blobKey(ref.checksum, ref.extension))` (the exact signature of `blobKey` must be read at `blobs.ts:~40-60`; it validates checksum `^[0-9a-f]{32}$` and extension `^[A-Za-z0-9]{0,16}$` and rejects instead of sanitising, which is the path-traversal defence). Return `undefined` when the file is absent so the route answers 404 plus the `blob-missing` diagnostic (`sobjects.ts:108+` already does this); size from `stat`.
- Root directory: for the fixture `examples/acme-archive/store/OrgId=00D000000000001EAA/Period=0/` (README: blob key is `store/OrgId=.../Period=0/files/<cs[0:4]>/<cs>.<ext>`). Whether `Period=0/` and `OrgId=` belong in the configured root or in a prefix setting is a mode-row config decision: store `{ kind: "fs", root: "<abs path>", prefix: "OrgId=.../Period=0" }` (no credentials).
- Verify fixture facts before coding: 4 distinct blobs, "Price list" and "Price list copy" share one blob (shared checksum), "Logo" is non-UTF-8, which are the useful test cases (download equals MD5, shared blob reachable from two versions, binary bytes round-trip).
- MD5 mismatch handling and the 404 contract already live in the route (Phase 15 D-06/D-07); do not duplicate.
- Make the root path-safe: resolve against the configured root and assert the resolved path starts with it, even though `blobKey` already prevents traversal.

## `/orglet/status`, `check` and UI (D-20)

- Route: `GET /orglet/status` in `routes/misc.ts`, outside `/services` so the auth hook ignores it (the hook's `protectedPath` is `/services/data/vN.N` or `/id/`, `server.ts:~119`). Recommended: unauthenticated, because the UI wants the banner on the login screen; the body carries `mode`, `asOf`, `source`, `loadedAt`, `loaded` (boolean), and **never** the blob-store configuration (paths). Because `source` is a description chosen by whoever loads the data, state in docs that it is shown unauthenticated. Mode comes from `createApiServer` options (`mode: OrgMode`), read once at startup (the mode cannot change while running).
- `check`: currently performs no DB access (`main.ts:77-124`, `common().db` always has a default URL). Do a best-effort read with a short connect timeout: success prints `mode: archive (as of <date>)` and in `--json` adds `mode`/`asOf` to the report; failure prints `mode: unknown (no database reachable)` and `mode: null`; it must never fail or slow `check` materially. `--summary` is "safe to share" (`report.ts:234-237`, counts only), so mode and as-of date are acceptable there but never `source`. Check the existing snapshots under `packages/cli/src/__snapshots__` and `main.test.ts`: a new line changes the output, so snapshots (or the assertions) must be updated deliberately, and tests without a database must see the `unknown` path deterministically.
- In archive mode `check` should run `freezeSchema` instead of `admitFormulaRollups` (`main.ts:79`) so the report does not claim removed roll-ups.
- UI: `api/ui/index.html` header (`:231`, `.meta` span styled at `:14`). Fetch `/orglet/status` once on load and render a small text indicator (for example "archive, as of 2026-02-28") in or beside `.meta`; no banner/styling work (BROWSE-05, Phase 20). Must be shown on the login view too if feasible, but a header-only indicator satisfies "a minimal indicator is enough".

## `reset` (D-18)

`reset` (`main.ts:217-229`) drops the org schema first, then bulk jobs, backfill markers and optionally key prefixes. For an archive org: read mode first; without the confirmation flag (suggested `--confirm-archive-reset`) print why (a reload can take hours) and return non-zero, touching nothing; with the flag, drop the schema, then remove the mode row so the next `up` sees a live, empty org. Add the flag to `parseArgs` options (`main.ts:~236-252`) and the USAGE text. Do not log source/paths.

## Don't Hand-Roll

| Problem | Don't build | Use instead | Why |
|---------|-------------|-------------|-----|
| Route enumeration for the D-06 test | Parsing source files or `printRoutes()` output | Fastify `onRoute` hook recording `{method, url}` | Exact patterns as the router sees them; includes routes added later |
| Error envelope | Hand-written arrays | `apiError`/`sendErrors` (`server.ts`) and `DmlError` | Repo convention; the central handler already maps `DmlError.httpStatus` |
| Blob key/path building | Template strings | `blobKey` (`engine/blobs.ts`) | Validates checksum/extension, rejects traversal |
| Internal tables | Ad-hoc `CREATE TABLE` | `ensureInternalSchema` + advisory-lock pattern | Concurrency safety already solved there |
| Transactions | Manual BEGIN/COMMIT | `withTransaction` (`schema/src/db.ts`) | Used by migrate and bootstrap |
| Additive migration | A second migrator | `migrate` with an `archive` option | One diff engine, one place for the safety rules (Phase 8) |
| Test DB | Docker-only setup | `test/db.ts` (`openTestDb`, per-file pglite) | No Docker needed; CI with `ORGLET_DATABASE_URL` still works |

## Common Pitfalls

### Pitfall 1: Side doors around the refusal
**What goes wrong:** a write path no one classified (Bulk ingest creation, collection routes, SOAP) mutates the archive. **Why:** `refuse()` is engine-only and Bulk job creation bypasses the engine. **Avoid:** classification table + fail-closed hook + engine guard + per-route row-count assertions. **Warning signs:** a new `app.post` without a table entry (the D-06 test fails), any `INSERT`/`UPDATE` outside `Store`/`migrate`.

### Pitfall 2: Row-count test that proves nothing
**What goes wrong:** "second `up` leaves counts unchanged" passes because the first `up` already wrote. **Avoid:** create the archive org with `createArchiveOrg`, load rows through SQL, snapshot `count(*)` of **every** org table and of every `_orglet` table that is org data, run `up` (programmatically: extract the start-up steps into a function the test can call, or run `main(["up", ...])` against a free port and shut down), snapshot, run `up` again, compare; the first diff must also be empty for org tables (`up` never writes data). Include the case where the metadata has an object not yet in the DB (additive table, empty) and a formula roll-up column (no backfill marker written).

### Pitfall 3: `migrate` with the live planner on archive tables
**What goes wrong:** `varchar(80)` versus `text` and `numeric(18,2)` versus `numeric` produce `schema-narrow` on every column; `STRUCTURAL_NOT_NULL`/Checkbox `NOT NULL` tightening is attempted (`migrate.ts:176-192`) and FKs are added (`:~220-250`, `existingTables.has(plan.table)` branch) when no row violates them; `--force` drops frozen formula columns the live planner does not know. **Avoid:** archive planner shared by creation and migrate; test `up --force` on an archive org keeps every column and constraint set.

### Pitfall 4: Admission removes roll-up columns
**What goes wrong:** `admitFormulaRollups` drops roll-ups over `NOW()`/cross-object formulas; in an archive the backup still holds the stored column, so the column would be missing from the DDL and from SOQL. **Avoid:** never run admission in archive; add a fixture metadata case with a roll-up that live mode removes and assert the archive keeps it.

### Pitfall 5: `char(18)` Id and reference columns versus D-11
**What goes wrong:** `char(18)` rejects values longer than 18 and pads shorter ones with spaces, so 15-character ids in historical data would be rejected or compared wrongly. See Open Question 1.

### Pitfall 6: Roll-up registry and formula registry still compile frozen fields
**What goes wrong:** engine construction warns about unsupported functions in frozen formulas and fails strict checks; `project` runs `loadGlobals`/`loadParents` for nothing. **Avoid:** `isComputed` in `FormulaRegistry` (`formulas.ts:59,67`) and skip frozen roll-ups in `RollupRegistry` (`rollups.ts:64-75`).

### Pitfall 7: "Just a flag" regressions (P25)
**What goes wrong:** archive mode threads through shared code and silently changes live behaviour. **Avoid:** the mode object defaults to `live` everywhere; run the full existing suite and the conformance legs unchanged; add tests that live mode still raises `soql-formula`, still refuses nothing, still runs bootstrap.

### Pitfall 8: SOAP fault HTTP status
**What goes wrong:** returning 500 (SOAP convention) violates the written success criterion; returning 403 differs from the login fault precedent. **Avoid:** decide once (Open Question 3) and pin in a test.

### Pitfall 9: Unauthenticated status endpoint leaks configuration
**What goes wrong:** `/orglet/status` exposes the blob-store root. **Avoid:** return only mode/asOf/source/loadedAt/loaded; test that the response has no path.

### Pitfall 10: Reordering `up` changes live output
**What goes wrong:** moving the DB connection earlier changes the order of error messages or warnings. **Avoid:** keep message text and ordering for the live path; the existing `main.test.ts` covers the no-DB error path.

## Code Examples

### Hook and classification (shape only)
```typescript
// Source: Fastify 5 Hooks/Request docs (request.routeOptions.url, onRoute); repo helpers apiError/sendErrors in packages/api/src/server.ts
type RouteClass = "write" | "read" | "auth" | "wrapper" | "soap";
export const ROUTE_CLASS = new Map<string, RouteClass>([
  ["POST /services/data/v:version/sobjects/:type", "write"],
  ["POST /services/data/v:version/composite/sobjects/:type", "read"],
  ["POST /services/data/v:version/composite", "wrapper"],
  ["POST /services/data/v:version/jobs/query", "read"],
  // ...every non-GET route from the table above
]);

app.addHook("onRequest", (req, reply, done) => {
  if (ctx.mode.mode !== "archive") return done();
  if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") return done();
  const klass = ROUTE_CLASS.get(`${req.method} ${req.routeOptions.url}`);
  if (klass === "read" || klass === "auth" || klass === "wrapper" || klass === "soap") return done();
  // "write" and unclassified (fail closed)
  void sendErrors(reply, 403, [apiError(READ_ONLY_CODE, readOnlyMessage(ctx.mode))]);
  done();
});
```
Register it after the auth hook (`server.ts:116-130`) so a missing session still answers 401. The pattern string must be taken from what `onRoute` reports (`routeOptions.url` includes the `v:version` segment as written in the route), confirm with a test.

### Factory (one constant)
```typescript
// packages/engine/src/errors.ts
export const READ_ONLY_STATUS_CODE = "INSERT_UPDATE_DELETE_NOT_ALLOWED_DURING_MAINTENANCE";
export const readOnlyArchive = (asOf?: string): DmlError =>
  new DmlError(READ_ONLY_STATUS_CODE, `This org is a read-only archive${asOf ? ` (as of ${asOf})` : ""}; data cannot be changed.`, 403);
```
No `UNSUPPORTED:` prefix (D-02).

### Freeze transform
```typescript
// packages/metadata/src/frozen.ts
export const isComputed = (f: FieldDef): boolean => f.formula !== undefined && f.frozen !== true;
export function freezeSchema(build: BuildResult): BuildResult {
  for (const obj of build.schema.objects.values())
    for (const f of obj.fields) if (f.formula !== undefined || f.rollup !== undefined) f.frozen = true;
  return build;
}
```
Check whether `OrgSchema` is documented as never mutated after build (`ARCHITECTURE.md`: "built once at startup, passed by reference, never mutated"); apply the transform before the schema is shared, or return a copy, not later.

## State of the Art

| Old approach | Current approach | Impact |
|--------------|------------------|--------|
| Single `refuse()` for object flags | Mode guard before `refuse()` | Archive refusal independent of object flags and import mode |
| Live DDL for every org | Planner variant per mode | Archive tables never reject historical data |
| Formula = virtual, no column | Formula = column when frozen | SOQL filter/sort/parent traversal for archives |

No deprecated library is involved.

## Open Questions

1. **Id and reference column SQL type in archive DDL**
   - Known: D-11 forbids length limits; live uses `char(18)` (`columns.ts:58-61`); `rollup.ts:89` casts `char(18)[]` (live only).
   - Unclear: whether backups hold only 18-character Ids (the fixture uses 18) or can hold 15-character ones; `text` loses nothing but `char(18)` to `text` comparisons can bypass indexes.
   - Recommendation: `text` for the `Id` primary key and for reference columns in archive DDL (D-11 reads "text is text"), with the loader normalising 15 to 18 characters in Phase 18; confirm with the fixture that SOQL by Id and relationship joins still behave (`retrieve` uses `Id = ANY($1)`); run the existing query tests against an archive-shaped schema.
2. **Describe for frozen fields**: D-07 keeps describe unchanged; confirm `filterable`/`sortable` flags in `describe.ts` do not rely on the formula/roll-up shape in a way that contradicts working SOQL (describe may still say `filterable: false` for a field that now filters). Recommendation: leave per D-07 and note it in docs.
3. **SOAP fault HTTP status** (403 per success criterion versus 500 SOAP convention); recommend 403, pinned by test, flagged for Johan.
4. **Org-id segment on SOAP route**: add the four-segment route (see SOAP section) or only guard the existing three-segment route? Recommendation: add the optional segment so a client that follows `serverUrl` hits the guard.
5. **`__mdt` drift counting (D-17)**: needs a read of seeded rows versus `cmdt.records`; recommended diagnostic area `archive-cmdt-drift` (counts only, no values, per P22); naming is discretion.
6. **Synthetic reader fields**: which `User` fields clients read after login (jsforce `userInfo`, simple-salesforce nothing); the fixed Id, name and email are discretion; keep Level 1 (no real names).
7. **`/orglet/status` auth**: recommended unauthenticated; confirm no objection.
8. **Fixture shape**: confirm the fixture backup contains the Organization row (for `organizationId` derivation) and RecordType rows; D-05 of Phase 16 says bootstrap objects are in the backup.

## Environment Availability

| Dependency | Required by | Available | Version | Fallback |
|------------|-------------|-----------|---------|----------|
| Node 22 | build/tests | unknown (shell reports v18.20.8) | v18.20.8 | `nvm use` / Corepack per `.nvmrc`; not verified here |
| pnpm | install/test | not probed | | Corepack |
| Docker | optional Postgres 16 | yes (daemon responds; an unrelated container uses port 5432; project uses 5433) | | pglite per test file when `ORGLET_DATABASE_URL` is unset |
| Postgres 16 | full-DB tests | via `pnpm db:up` (not started here) | | pglite |
| Fastify 5.12.5, jsforce cache | tests/conformance | yes (`node_modules/.pnpm/fastify@5.12.5`, `conformance/jsforce/.cache`) | | |

Missing with no fallback: none. Planner note: do not assume Docker for Phase 17 tests; pglite suffices (some tests are Postgres-only and skip via `usingPglite`).

## Validation Architecture

### Test Framework
| Property | Value |
|----------|-------|
| Framework | vitest 3.2.7 (root `vitest.config.ts`, aliases `@orglet/*` to `src/index.ts`) |
| Config file | `/Users/johankarlsteen/Development.nosync/local-salesforce/vitest.config.ts` |
| Quick run command | `pnpm vitest run packages/api/src/readonly.test.ts` (per-file) |
| Full suite command | `pnpm test` then `pnpm lint` and `pnpm build` |
| DB | per-file pglite via `test/db.ts`; `ORGLET_DATABASE_URL` switches to real Postgres |

Conformance suites (`conformance/run-all.sh`, jsforce and simple-salesforce legs) must stay green and unchanged (live mode); Phase 21 owns archive acceptance on both SDKs, but one SDK-level check for ARCH-02 (jsforce and simple-salesforce surface the code without retry) belongs here, as a small conformance leg that starts an archive org and asserts the error class and code.

### Phase Requirements to Test Map
| Req | Behavior | Test type | Automated command (proposed file) | Exists |
|-----|----------|-----------|-----------------------------------|--------|
| ARCH-01 | mode row round-trips; absent row is live; `up` reads it; no flag makes it writable | integration | `pnpm vitest run packages/schema/src/modes.test.ts` | Wave 0 |
| ARCH-01 | `/orglet/status` returns mode/asOf/source/loadedAt and no path; `check` prints mode and as-of in text, `--summary`, `--json`; unreachable DB prints unknown | integration | `pnpm vitest run packages/api/src/status.test.ts packages/cli/src/main.test.ts` | Wave 0 / update |
| ARCH-02 | every registered non-GET route is classified (route-table completeness) | unit | `pnpm vitest run packages/api/src/readonly.test.ts` | Wave 0 |
| ARCH-02 | each `write` route answers 403 with the constant code and creates/changes no row (incl. no ingest job row, no hook/rule invoked) | integration | same file | Wave 0 |
| ARCH-02 | composite wrappers: 200 with per-subrequest 403; composite retrieve and Bulk query still work; query/queryAll/describe/limits unchanged | integration | same file | Wave 0 |
| ARCH-02 | SOAP: seven write ops give the fault, login and other ops unchanged; live org unchanged | integration | `pnpm vitest run packages/api/src/soap-readonly.test.ts` | Wave 0 |
| ARCH-02 | engine guard: `importMode` + archive throws at construction; engine insert throws 403 before any rule | unit | `pnpm vitest run packages/engine/src/readonly.test.ts` | Wave 0 |
| ARCH-02 | jsforce and simple-salesforce surface the code, no retry | e2e (conformance leg) | `conformance/archive-readonly` (new, gated like the others) | Wave 0 |
| ARCH-03 | `createArchiveOrg`, load via SQL, `up`, `up`: every table row count unchanged; no bootstrap, `__mdt`, backfill, admission removal | integration | `pnpm vitest run packages/cli/src/archive-up.test.ts` | Wave 0 |
| ARCH-03 | login yields the synthetic admin; no User row appears; `/id` answers it; `SELECT FROM User` shows only backup users | integration | `pnpm vitest run packages/api/src/archive-session.test.ts` | Wave 0 |
| ARCH-03 | `reset` refuses without flag, removes data and mode row with it | integration | `pnpm vitest run packages/cli/src/main.test.ts` | update |
| ARCH-04 | frozen formula and roll-up columns selectable/filterable/orderable/groupable, parent traversal works, describe `calculated: true`, values never recomputed (update an underlying row through SQL, value stays) | integration | `pnpm vitest run packages/soql/src/frozen.test.ts packages/engine/src/frozen.test.ts` | Wave 0 |
| ARCH-04 | next `up` reports no `schema-drop`/`schema-narrow`; `up --force` keeps columns | integration | `archive-up.test.ts` | Wave 0 |
| ARCH-04 | live-mode unchanged: `UNSUPPORTED:soql-formula` still raised | unit | `pnpm vitest run packages/soql/src/compile.test.ts` | exists, extend |
| FILE-09 (D-21) | FsBlobStore: download equals checksum against `examples/acme-archive/store`; missing blob gives 404 plus diagnostic; MD5 mismatch reported; `put` refused; traversal key rejected | integration | `pnpm vitest run packages/archive/src/fsblobs.test.ts` | Wave 0 |
| Guard | grep gate: no unclassified `formula !== undefined` / `isVirtual(` in engine/soql/schema/api sources | unit | `pnpm vitest run packages/api/src/frozen-audit.test.ts` (or repo-level) | Wave 0 |

### Sampling Rate
- Per task commit: the specific new test file plus `pnpm lint` on touched packages.
- Per wave merge: `pnpm build && pnpm test` (full unit and integration under pglite) and conformance legs that exist locally.
- Phase gate: full suite green, conformance live legs unchanged, `pnpm lint` clean (`consistent-type-imports`, `no-unused-vars`, strict TS with `noUncheckedIndexedAccess` and `exactOptionalPropertyTypes`) before `/gsd:verify-work`.

### Wave 0 Gaps
- [ ] A shared archive-org test helper (create archive org on a pglite schema, load rows through SQL, snapshot all table counts); put in `test/` next to `db.ts` per the existing convention.
- [ ] `createApiServer` option plus `routeTable` exposure for the D-06 test.
- [ ] Add `@orglet/metadata`, `@orglet/schema`, `@orglet/engine` dependencies and tsconfig `references` for `packages/archive` (and confirm `cli` references `archive`).
- [ ] Node 22 on the test machine.

## Project Constraints (from CLAUDE.md)

- TypeScript strict (incl. `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `verbatimModuleSyntax`), Node 22, pnpm, Fastify 5, vitest; do not fork conventions. ESM `.js` extensions on relative imports; `import type` enforced; one barrel `src/index.ts` per package with explicit named exports, values and types listed separately; no cross-package relative or deep imports.
- File header `/** ... */` block explaining why the file exists; comments for Salesforce-specific reasoning only; tests co-located as `*.test.ts`; test names state the invariant (for example `refuses_every_write_route_in_archive_mode`).
- Errors: build via `Errors`/`DmlError`/`apiError`/`sendErrors`, never hand-written arrays; row errors via `saveErrorsToApi`; central handler in `server.ts`; real Salesforce status codes only. `UNSUPPORTED:<area>` only for deliberately unimplemented features (the archive refusal is not one, D-02); keep area names short and scoped.
- CLI logging via `log(c, ...)` and `console.warn("warning: ...")`; fatal errors via `console.error` with an actionable hint.
- Legal: build only from public docs and open-source SDK source; never diff behaviour against a real org; no benchmarking. Data: only Level 1 data in tests and fixtures (the acme fixture is synthetic); no Tele2 names anywhere in repo or search queries.
- Existing conformance suites must stay green; archive mode is default-off and passed down as an object.
- Git: repo-local identity Johan Karlsteen <johan@karlsteen.com>; outward-facing actions (push, PR) confirmed with Johan. Work goes through GSD commands.
- Developer's global rule: ask before any destructive or write command; this research ran read-only commands only and fetched two public GitHub raw files.

## Sources

### Primary (HIGH confidence)
- Repository source read directly: `packages/cli/src/main.ts`, `packages/api/src/{server.ts,auth.ts,routes/*.ts,describe.ts}`, `packages/engine/src/{engine.ts,errors.ts,blobs.ts,bootstrap.ts,query.ts,formulas.ts,rollups.ts,store.ts}`, `packages/schema/src/{columns.ts,ddl.ts,migrate.ts,internal.ts}`, `packages/soql/src/compile.ts`, `packages/metadata/src/build.ts`, `test/db.ts`, `vitest.config.ts`, root `tsconfig.json`, `examples/acme-archive/README.md`
- Fastify 5.12.5 docs in `node_modules/.pnpm/fastify@5.12.5/node_modules/fastify/docs/Reference/{Request,Hooks,Server}.md` (routeOptions, onRoute, exposeHeadRoutes)
- https://raw.githubusercontent.com/simple-salesforce/simple-salesforce/master/simple_salesforce/util.py (status-to-exception map)
- `conformance/jsforce/.cache/jsforce/lib/http-api.js` (401-only refresh; error parsing)

### Secondary (MEDIUM confidence)
- https://raw.githubusercontent.com/restforce/restforce/master/lib/restforce/error_code.rb (error code exists; no HTTP status)
- `.planning/research/FEATURES.md:84,91` (Marketo and Salesforce maintenance notices for the code; carried from earlier research, not re-fetched)

### Tertiary (LOW confidence)
- HTTP 403 as the real Salesforce status for this code: unverified (official StatusCode page blocked for automated fetch).

## Metadata

**Confidence breakdown:**
- Standard stack: HIGH, no new dependencies, everything verified in-repo
- Architecture: HIGH for the codebase seams and enumerations (read from source with file:line); MEDIUM for the `onRoute`/`routeOptions.url` pattern strings (documented, but confirm exact `url` form with a test)
- Pitfalls: MEDIUM-HIGH, derived from reading `migrate` and `up` paths; none executed (tests were not run: Node 18 on this machine, and research is read-only)
- Status code: code existence HIGH, HTTP status LOW (flagged)

**Research date:** 2026-11-21
**Valid until:** 2026-12-21 (repo-internal; invalidated by changes to `migrate.ts`, `main.ts`, or the route files)
