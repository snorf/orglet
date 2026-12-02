# Phase 19: Erasure - Context

**Gathered:** 2026-12-02
**Status:** Ready for planning

<domain>
## Phase Boundary

`orglet archive erase` permanently removes named records from a loaded archive org through SQL
outside `DmlEngine`, appends every erased Id to a value-free ledger in `_orglet` that survives
`reset`, and `orglet archive load` skips ledgered Ids so a reload from the unchanged backup cannot
bring them back. It owns ERASE-01 and ERASE-02. File erasure as a chain (ERASE-03), erase by
person and the post-erasure verification report (ERASE-04), the record browsing UI (Phase 20) and
the acceptance legs (Phase 21) are not part of this phase.

</domain>

<decisions>
## Implementation Decisions

### Carried forward (locked in earlier phases and research, do not reopen)
- CLI only. No HTTP path erases; `emptyRecycleBin` and Bulk `hardDelete` are refused like every
  other write (Phase 17 D-03, D-04; REQUIREMENTS Out of Scope). Success criterion 2 is a
  regression check on the existing refusal, not new behaviour.
- Hard delete, never soft delete. Erased rows are invisible to `query` and `queryAll`.
- Erasure runs in `@orglet/archive` as raw SQL, never through `DmlEngine`: no validation rules,
  no triggers, no hooks, and frozen formula and roll-up values on parents are not recomputed
  (Phase 17 D-19; research D4, P9.7).
- No foreign keys exist in archive DDL (Phase 17 D-08), so the database cascades nothing; any
  cascade is derived from metadata by the erase code.
- Blobs in the shared backup store are never deleted by orglet; they are reported as left
  (ROADMAP note; research D4).
- No output line ever contains a cell value (Phase 18 D-15). D-13 below extends this to record
  Ids for `erase`.

### Cascade scope
- **D-01:** `--cascade` removes master-detail children recursively: children through
  master-detail fields and through lookups whose `deleteConstraint` is `Cascade`, and their
  detail children in turn. This is the set Salesforce itself cascade-deletes and is already
  derivable as `cascadeDelete` on the child relationship metadata. Every cascaded child is
  ledgered as its own row.
- **D-02:** Without `--cascade`, a named record that has master-detail children is refused:
  nothing is erased, the command prints the number of detail children per object and tells the
  operator to re-run with `--cascade` or to name the children. No orphaned detail row is left by
  accident.
- **D-03:** Lookups on other records that point at an erased record are left untouched. The Id
  value stays in the column, relationship traversal yields null, and the number of such
  references is reported per object and field in the dry-run and in the result. Same rule as
  Phase 17 D-09: the archive never modifies rows it does not erase.
- **D-04:** An Id of ContentVersion, ContentDocument or ContentDocumentLink is an ordinary row:
  exactly the named row is erased and ledgered, with no chain logic (no other versions, no
  document, no links). The output says the chain is not followed and that the blob remains in the
  backup store. The operator can name the whole chain. The chain itself is ERASE-03 (v2).

### Residual copies
- **D-05:** Delete only. There is no anonymise mode.
- **D-06:** Values on other rows that derive from an erased record (frozen formula values such as
  a parent's name on a child, free text that mentions a name) are not touched. README and the
  command output state plainly that only the named rows (plus cascade) are erased and that the
  operator is responsible for naming the others.
- **D-07:** Every real (non-dry-run) erase removes all Bulk query jobs and their result rows for
  the org schema from `_orglet.bulk_*`, not only jobs that mention an erased Id. A client paging
  through a result has to create its job again.
- **D-08:** Physical residue in Postgres (dead tuples, WAL, backups of the database itself) is
  documented as the operator's responsibility, like blobs in the backup store. No `VACUUM` is
  run; it does not zero pages and would give false assurance.

### Command contract
- **D-09:** `--reason` and `--operator` are both mandatory for a real run; without them it is
  refused. The operator is never guessed from the OS user.
- **D-10:** A real run requires `--confirm-erase`. Without it the command performs a dry-run and
  prints the plan (counts per object, cascade, remaining references). `--dry-run` remains as an
  explicit flag. Same pattern as `reset --confirm-archive-reset`.
- **D-11:** An Id that is not present in the org (never loaded, outside the as-of bound) is
  ledgered anyway and counted, so a later load with another as-of cannot bring the record in.
  Its object is determined from the key prefix. An unknown key prefix or an invalid Id aborts the
  whole run before anything is erased.
- **D-12:** An Id that is already ledgered is counted and produces no new ledger row; re-running
  the same erase is idempotent.
- **D-13:** Record Ids never appear in the command's output, in dry-run or in the result: counts
  per object and field only. A bad line in `--ids-file` is identified by its line number, not by
  its value. The ledger is the only place the Ids are listed.

### Ledger lifecycle
- **D-14:** The ledger is keyed by the source org's Id (the backed-up org, from the index), not
  by `org_schema`. A ledger row applies to that org whatever schema name it is loaded into, so
  `reset` followed by a load into another `--org-schema` cannot resurrect a record. The org
  schema is stored as information only. Tests must isolate the ledger even though the fixture
  carries the same org Id everywhere; how is the planner's task.
- **D-15:** Append-only. No flag and no command removes ledger rows; `reset` never touches them,
  not with `--drop-prefixes` and not with `--confirm-archive-reset`. There is no
  `--drop-erasures`. A wrong row is corrected with manual SQL, which the README describes. Tests
  clean up through a test helper, not through the CLI.
- **D-16:** `--reason` must be a short reference without whitespace (for example a ticket
  number; restricted character set and length); anything else is refused. The narrative of why
  lives in the ticket system, not in orglet.
- **D-17:** The ledger stores object, Id, timestamp, reason, operator, the source org Id and the
  org schema, and never an erased value (ERASE-02).
- **D-18:** `archive load` reports the number of records skipped because of the ledger per
  object, at the info level that does not affect the exit code, included in `--summary` and
  `--json`. `orglet check` and `GET /orglet/status` show the total number of erased records, so
  the Phase 20 banner can say the archive is not complete. Never Ids.

### Claude's Discretion
- `erase` is expected to be refused in a live org and in an archive org whose load state is not
  `loaded`; exact wording and exit codes are open.
- The whole run is expected to be one transaction, all or nothing (rows, ledger, Bulk job purge).
- How `erase` obtains the source org Id: `_orglet.org_mode` has no column for it today (the loader
  resolves it from the index and uses it for the blob-store configuration). Whether the mode row
  gains a column, and what happens for an archive org whose org Id is only
  `ARCHIVE_FALLBACK_ORG_ID`, is the planner's call, as long as D-14 holds.
- Name and columns of the ledger table, its indexes, and where the loader applies the skip
  (in the winner selection or while reading rows), as long as a skipped record is never written.
- Exact character set and maximum length of `--reason`; form and validation of `--operator`.
- Format of `--ids-file` (one Id per line is expected; blank lines, comments, 15- versus
  18-character Ids, duplicates), whether `--id` is repeatable, and whether an `--object` option
  is needed at all given that the object comes from the key prefix (D-11).
- Behaviour of `erase` against an org that `orglet up` is serving at the same time.
- Shape of the dry-run and result output beyond D-03, D-04 and D-13 (`--summary`/`--json` follow
  `check` and `archive load`), and the names of any `UNSUPPORTED:archive-*` areas and info
  counters.
- The generic leftover test from research P13 (after an erase, scan every text column of the org
  schema and `_orglet` for the erased Id and for a marker string placed in the record's fields)
  is expected; D-03 means the Id legitimately remains in lookup columns of other rows and in the
  ledger, so the test has to account for that.

</decisions>

<canonical_refs>
## Canonical References

**Downstream agents MUST read these before planning or implementing.**

### Requirements and roadmap
- `.planning/ROADMAP.md` § "Phase 19: Erasure" — goal, four success criteria, open sub-questions
  (all three are answered above: D-01/D-02, D-05, D-07)
- `.planning/REQUIREMENTS.md` § "Erasure" (ERASE-01, ERASE-02), v2 items ERASE-03 and ERASE-04,
  and the Out of Scope rows on HTTP erasure and on editing the backup store
- `.planning/PROJECT.md` — constraints (public docs only, Level 1 data, `UNSUPPORTED:<area>`)

### Research
- `.planning/research/SUMMARY.md` § D4 "Erasure path" — CLI-only agreement, one ledger under
  three names; its `--drop-erasures` is rejected by D-15 and its `org_schema` key by D-14
- `.planning/research/PITFALLS.md` § P13, P14 — what erasure leaves behind, the generic leftover
  scan test, CLI-only reasoning; § P9.7 — no recompute of parents in frozen mode
- `.planning/research/FEATURES.md` § 4 "GDPR erasure in an archive" — table stakes, vendor
  practice, anti-features
- `.planning/research/ARCHITECTURE.md` — `packages/archive/src/erase.ts` and CLI sketch (lines
  52-53, 101)

### Prior phase decisions
- `.planning/phases/17-archive-mode-read-only/17-CONTEXT.md` — D-03, D-04 (HTTP refusals), D-08,
  D-09 (no FKs, dangling references kept), D-13 (mode row), D-18 (`reset` on an archive org),
  D-19 (frozen fields), D-20 (`/orglet/status`)
- `.planning/phases/18-archive-loader/18-CONTEXT.md` — D-01, D-07, D-08 (empty target, load
  state, reset then reload), D-15 (no values or Ids in output), D-17 (winner selection in the
  index), D-22 (Id validity)

</canonical_refs>

<code_context>
## Existing Code Insights

### Reusable Assets
- `packages/archive/src/select.ts` — `winnerSql`, `streamWinners`, `resolveOrgId`: the winner
  selection where ledgered Ids can be excluded, and the source org Id resolution (D-14)
- `packages/archive/src/load.ts` — the load pipeline and its report counters; gains the
  skipped-by-ledger count (D-18)
- `packages/archive/src/census.ts` — the dangling-reference anti-join; the same shape counts the
  references left behind by an erase (D-03)
- `packages/archive/src/org.ts` — `createArchiveOrg`, `readArchiveIdentity`,
  `ARCHIVE_FALLBACK_ORG_ID`
- `packages/schema/src/modes.ts` — `readOrgMode`, load state (`loading`/`failed`/`loaded`),
  `dropOrgMode`; the pattern for an `_orglet` table created with `CREATE TABLE IF NOT EXISTS`
  under the advisory lock in `packages/schema/src/internal.ts`
- `packages/schema/src/prefixes.ts` — key-prefix table and lookup, used to resolve an Id's
  object (D-11); `toCaseSafeId` for 15-character Ids
- `packages/metadata/src/types.ts` — `deleteConstraint` on fields and `cascadeDelete` on derived
  child relationships (D-01)
- `packages/api/src/bulk/schema.ts` — the `_orglet.bulk_*` query job and result tables (D-07)
- `packages/cli/src/load-report.ts` — report formatting with `--summary`/`--json`

### Established Patterns
- CLI: `packages/cli/src/main.ts` holds `up`/`check`/`reset` and the two-word `archive load`;
  `archive erase` is the second two-word subcommand. Confirmation flags are spelled out
  (`--confirm-archive-reset`).
- `reset` drops the org's tables and its `_orglet` rows (`dropOrgMode`, optional
  `dropKeyPrefixes`); the ledger must be excluded from every such path (D-15)
- Tests run on pglite when `ORGLET_DATABASE_URL` is unset; on Postgres many test schemas share
  one database, which is why a ledger keyed by org Id needs explicit test isolation (D-14)
- Diagnostics are counts with `UNSUPPORTED:<area>` or info-level counters; never values

### Integration Points
- `packages/archive/src/erase.ts` (new) exported through `packages/archive/src/index.ts`; wired
  into `packages/cli/src/main.ts`
- `archive load`: ledger consulted before any row of a ledgered Id is written
- `orglet check` and `GET /orglet/status`: total erased count (D-18)
- README "## Archive mode (read-only)": `archive erase` usage, what is and is not erased (D-03,
  D-04, D-06, D-08, blobs), the append-only ledger and the manual SQL correction (D-15)
- The route classification test from Phase 17 D-06 already covers the HTTP refusals; success
  criterion 2 adds explicit cases for `emptyRecycleBin` and Bulk `hardDelete` if they are missing

</code_context>

<specifics>
## Specific Ideas

- Every question was again answered with the conservative option: refuse rather than half-do,
  count rather than list, append rather than edit. When a detail is undecided, prefer the choice
  that can never silently leave a record behind or bring one back.
- Nothing about a data subject may end up outside the ledger: not in terminal output, not in CI
  logs, not in the reason text.
- Real erasures are run only by Johan in his own shell; tests and docs use the public fixture.

</specifics>

<deferred>
## Deferred Ideas

- Anonymise mode (keep the row, null its fields) — rejected for this phase (D-05); would be its
  own capability with loader support.
- Nulling lookups or frozen formula values on rows that reference an erased record — rejected
  (D-03, D-06).
- `--cascade=all` (every referencing child) — not built (D-01).
- `reset --drop-erasures` or any CLI removal of ledger rows — rejected (D-15).
- File erasure as a chain with orphaned-checksum listing — ERASE-03 (v2).
- Erase by person and a post-erasure verification report — ERASE-04 (v2).
- Listing Ids in a dry-run for review — rejected (D-13).

### Reviewed Todos (not folded)
- "Archive UI shows the typed admin username instead of the archive reader" — UI work that the
  todo itself assigns to Phase 20; matched on keywords only.

</deferred>

---

*Phase: 19-erasure*
*Context gathered: 2026-12-02*
