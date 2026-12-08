# Phase 19: Erasure - Discussion Log

> **Audit trail only.** Do not use as input to planning, research, or execution agents.
> Decisions are captured in CONTEXT.md — this log preserves the alternatives considered.

**Date:** 2026-12-02
**Phase:** 19-erasure
**Areas discussed:** Cascade scope, Residual copies, Command contract, Ledger lifecycle

---

## Cascade scope

### What `--cascade` covers

| Option | Description | Selected |
|--------|-------------|----------|
| Master-detail, recursive | Master-detail children and lookups with deleteConstraint Cascade, recursively; all ledgered | ✓ |
| All referencing children | Every row with a reference field pointing at the record | |
| Two levels | `--cascade` for master-detail, `--cascade=all` for all referencing children | |

**User's choice:** Master-detail, recursive (recommended)

### Record has master-detail children, no `--cascade`

| Option | Description | Selected |
|--------|-------------|----------|
| Refuse and show counts | Nothing erased; counts per object; re-run with `--cascade` or name the children | ✓ |
| Erase only the record | Detail children stay with a dangling reference, reported as counts | |
| Always cascade master-detail | As Salesforce; flag not needed for detail children | |

**User's choice:** Refuse and show counts (recommended)

### Lookups pointing at an erased record

| Option | Description | Selected |
|--------|-------------|----------|
| Leave, report counts | Id value stays; counts per object and field in dry-run and result | ✓ |
| Null the references | Lookup fields set to NULL; changes other records and must be repeated by the loader | |

**User's choice:** Leave, report counts (recommended)

### Ids of ContentVersion, ContentDocument, ContentDocumentLink

| Option | Description | Selected |
|--------|-------------|----------|
| Ordinary rows | Exactly the named row is erased; no chain logic; output says so | ✓ |
| Refuse file objects | `UNSUPPORTED:archive-erase-files` until ERASE-03 | |
| Pull ERASE-03 in | Build the whole chain now (scope extension) | |

**User's choice:** Ordinary rows (recommended)

---

## Residual copies

### Anonymise or delete

| Option | Description | Selected |
|--------|-------------|----------|
| Delete only | Row removed; no anonymise mode | ✓ |
| Delete plus `--anonymise` | Alternative mode keeping the row with nulled fields | |

**User's choice:** Delete only (recommended)

### Derived values on other rows

| Option | Description | Selected |
|--------|-------------|----------|
| Not touched, documented | Operator names the other records; limit stated in README and output | ✓ |
| Null frozen formulas via the relationship | Null formula columns whose formula traverses to the erased record | |

**User's choice:** Not touched, documented (recommended)

### Bulk query job rows in `_orglet.bulk_*`

| Option | Description | Selected |
|--------|-------------|----------|
| Purge all query jobs | Every real erase removes all Bulk query jobs and results for the org schema | ✓ |
| Purge affected jobs only | Search result rows for the erased Ids | |
| Leave, 7 days is enough | Retention removes them within a week | |

**User's choice:** Purge all query jobs (recommended)

### Residue in Postgres

| Option | Description | Selected |
|--------|-------------|----------|
| Document the limit | Dead tuples, WAL and database backups are the operator's responsibility; no VACUUM | ✓ |
| VACUUM touched tables | Run VACUUM after a real erase, plus the documentation | |

**User's choice:** Document the limit (recommended)

---

## Command contract

### Reason and operator

| Option | Description | Selected |
|--------|-------------|----------|
| Both mandatory | `--reason` and `--operator` required for a real run | ✓ |
| Reason required, operator from OS | `--operator` defaults to the OS user name | |
| Both optional | Ledger may hold empty values | |

**User's choice:** Both mandatory (recommended)

### Protection against mistakes

| Option | Description | Selected |
|--------|-------------|----------|
| Require `--confirm-erase` | Without it the command only does a dry-run; `--dry-run` stays as a flag | ✓ |
| Real by default | Erases unless `--dry-run` is given | |

**User's choice:** Require `--confirm-erase` (recommended)

### Id not present in the org

| Option | Description | Selected |
|--------|-------------|----------|
| Ledger anyway, count | Pre-emptive ledger row; object from key prefix; unknown prefix or invalid Id aborts the run; already ledgered Ids counted without a new row | ✓ |
| Abort the whole run | Any unknown Id means nothing is erased | |
| Skip and warn | Found records erased, missing ones counted and not ledgered | |

**User's choice:** Ledger anyway, count (recommended)

### Record Ids in output

| Option | Description | Selected |
|--------|-------------|----------|
| Never, counts only | Counts per object and field; bad input lines by line number | ✓ |
| Dry-run only | Dry-run lists each Id, real run shows counts | |
| Always | Ids in dry-run and result | |

**User's choice:** Never, counts only (recommended)

---

## Ledger lifecycle

### Ledger key

| Option | Description | Selected |
|--------|-------------|----------|
| Source org Id | Applies to the backed-up org whatever schema it is loaded into; org schema stored as information | ✓ |
| org_schema | As the other `_orglet` tables; a load into another schema name is not protected | |
| Whole database | A ledgered Id is skipped in every load in the database | |

**User's choice:** Source org Id (recommended)
**Notes:** Tests share the fixture's org Id across schemas, so ledger isolation in tests is a planning task.

### Removing ledger rows through the CLI

| Option | Description | Selected |
|--------|-------------|----------|
| No, append-only | No flag or command removes rows; manual SQL for corrections | ✓ |
| `reset --drop-erasures` | Explicit flag on reset empties the ledger for the org | |

**User's choice:** No, append-only (recommended)

### Form of `--reason`

| Option | Description | Selected |
|--------|-------------|----------|
| Reference only | Short reference without whitespace; anything else refused | ✓ |
| Free text with a warning | Any text stored; help and README warn against personal data | |

**User's choice:** Reference only (recommended)

### Visibility of the ledger

| Option | Description | Selected |
|--------|-------------|----------|
| Load report plus status | Skipped per object in `archive load`; total in `check` and `/orglet/status` | ✓ |
| Load report only | Nothing in `check` or `/orglet/status` | |
| Silent | Loader skips without reporting | |

**User's choice:** Load report plus status (recommended)

---

## Claude's Discretion

- Refusal of `erase` in a live org and in an archive org that is not in the `loaded` state
- One transaction for the whole run
- How `erase` obtains the source org Id (no column in `_orglet.org_mode` today), including the
  fallback org Id case
- Ledger table name, columns and indexes; where the loader applies the skip
- Character set and length of `--reason`; form of `--operator`
- Format of `--ids-file`, repeatable `--id`, whether `--object` is needed
- Behaviour against an org being served by `orglet up`
- Output shape beyond the locked decisions; diagnostic area names
- Design of the generic leftover scan test

## Deferred Ideas

- Anonymise mode
- Nulling lookups or frozen formula values on referencing rows
- `--cascade=all`
- `reset --drop-erasures` or any CLI removal of ledger rows
- File erasure chain (ERASE-03, v2)
- Erase by person and verification report (ERASE-04, v2)
- Ids listed in a dry-run
- Todo "Archive UI shows the typed admin username instead of the archive reader" reviewed, left
  for Phase 20
