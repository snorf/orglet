# Phase 17: Archive Mode & Read-Only - Discussion Log

> **Audit trail only.** Do not use as input to planning, research, or execution agents.
> Decisions are captured in CONTEXT.md — this log preserves the alternatives considered.

**Date:** 2026-11-21
**Phase:** 17-archive-mode-read-only
**Areas discussed:** Refusal contract (D1), Foreign keys and stubs (D2), Archive `up` and session, Frozen fields and visibility

---

## Refusal contract (D1)

### Status code

| Option | Description | Selected |
|--------|-------------|----------|
| `INSERT_UPDATE_DELETE_NOT_ALLOWED_DURING_MAINTENANCE` | Describes an org-wide write block; in restforce's error list; does not suggest a permission fix | ✓ |
| `INSUFFICIENT_ACCESS_OR_READONLY` | Documented StatusCode member, but in practice means object/record/FLS permission | |
| Read the official doc first | Build with the maintenance code as one constant, Johan reads the StatusCode page before execution | |

**User's choice:** `INSERT_UPDATE_DELETE_NOT_ALLOWED_DURING_MAINTENANCE`
**Notes:** None of the candidates is verified against official documentation.

### `UNSUPPORTED:` marker

| Option | Description | Selected |
|--------|-------------|----------|
| No marker | Read-only is a deliberate state; `UNSUPPORTED:` keeps meaning "feature not implemented" | ✓ |
| `UNSUPPORTED:archive-readonly` | Follows "real code, marker in message" literally | |

**User's choice:** No marker

### SOAP writes and `emptyRecycleBin` (no routes exist today)

| Option | Description | Selected |
|--------|-------------|----------|
| Recognise write calls | In archive mode, known SOAP write operations answer the read-only fault; everything else as today | ✓ |
| Leave as today | No new code; the route-table test documents the absence; reword ARCH-02 | |
| Refuse all non-login SOAP | Simplest, but a SOAP query would get a misleading "read-only" | |

**User's choice:** Recognise write calls

---

## Foreign keys and stubs (D2)

### FK policy

| Option | Description | Selected |
|--------|-------------|----------|
| No FKs in archive DDL | Plain indexed reference columns; post-load anti-join census in Phase 18 | ✓ |
| Keep FKs + pre-commit audit | Deferred FKs kept; loader must resolve every dangler before COMMIT | |

**User's choice:** No FKs in archive DDL

### Stub rows

| Option | Description | Selected |
|--------|-------------|----------|
| No stubs, count only | Id value stays, traversal yields null, counted as `UNSUPPORTED:archive-dangling-reference` | ✓ |
| Labelled stub rows | "Unknown ..." rows listed in `_orglet.archive_stubs` | |

**User's choice:** No stubs, count only

### `ContentVersion.ContentDocumentId`

| Option | Description | Selected |
|--------|-------------|----------|
| Nullable in archive DDL | No NOT NULL in archive mode; describe unchanged | ✓ |
| Stub ContentDocument | Loader synthesises a document per missing Id | |

**User's choice:** Nullable in archive DDL

### Other constraints

| Option | Description | Selected |
|--------|-------------|----------|
| Drop everything except the PK | No NOT NULL, no unique indexes, no length limits | ✓ |
| Keep live constraints | Loader must reject or count rows that do not fit | |
| You decide | Planner decides per constraint type | |

**User's choice:** Drop everything except the PK

---

## Archive `up` and session

### Session identity

| Option | Description | Selected |
|--------|-------------|----------|
| Fixed synthetic reader | One synthetic identity with no User row; permissive credentials as today | ✓ |
| Backup's User if present | Username looked up among loaded users, else synthetic | |

**User's choice:** Fixed synthetic reader

### How an org becomes archive before the loader exists

| Option | Description | Selected |
|--------|-------------|----------|
| Internal function, no CLI | `@orglet/archive` exports the function; tests and Phase 18 use it | ✓ |
| `orglet archive init` | Visible CLI command creating an empty archive org | |

**User's choice:** Internal function, no CLI

### Schema drift on `up`

| Option | Description | Selected |
|--------|-------------|----------|
| Additive only | New columns/tables added empty; never drop/narrow, not even with `--force` | ✓ |
| No DDL at all, warn | Differences reported; fix is a reload | |
| Refuse to start on drift | `up` exits with an error | |

**User's choice:** Additive only

### `__mdt` rows

| Option | Description | Selected |
|--------|-------------|----------|
| Seeded once at archive creation | Written from the retrieve once; never synced by `up` | ✓ |
| Empty `__mdt` tables | Archive holds only what the backup has | |

**User's choice:** Seeded once at archive creation

---

## Frozen fields and visibility

### SOQL on frozen fields

| Option | Description | Selected |
|--------|-------------|----------|
| Everything a stored column allows | SELECT/WHERE/ORDER BY/GROUP BY and parent relationships | ✓ |
| Own object only | Parent path stays UNSUPPORTED as in live mode | |

**User's choice:** Everything a stored column allows

### Where mode and as-of date are exposed

| Option | Description | Selected |
|--------|-------------|----------|
| Own `/orglet/status` | New endpoint outside `/services`; `/limits` untouched | ✓ |
| Extra key in `/limits` | No new endpoint, but a non-Salesforce field in a Salesforce response | |
| Both | | |

**User's choice:** Own `/orglet/status`

### External blob store scope

| Option | Description | Selected |
|--------|-------------|----------|
| Filesystem now, S3 in Phase 18 | Read-only `ExternalBlobStore` over a local directory, tested against the fixture | ✓ |
| Everything in Phase 18 | Only the seam in Phase 17 | |
| Filesystem and S3 now | Larger phase, AWS SDK earlier | |

**User's choice:** Filesystem now, S3 in Phase 18

### `orglet reset` on an archive org

| Option | Description | Selected |
|--------|-------------|----------|
| Require an explicit flag | Refuses without confirmation; with it, removes data and the mode row | ✓ |
| As today | Same behaviour in both modes | |

**User's choice:** Require an explicit flag

---

## Claude's Discretion

- Naming of the storage concept (`frozen` flag versus storage enum)
- Code location of the refusal (engine `refuse()`, `Store` guard, hook for Bulk ingest)
- Mode table name and columns, refusal message wording, synthetic reader Id/name, reset flag name
- Whether `/orglet/status` requires a session
- SQL type mapping for frozen formulas beyond text/numeric
- Diagnostic area names for `__mdt` drift and additive drift

## Deferred Ideas

- Stub rows for missing supporting records (rejected for v1.2)
- Formula filtering and parent-path access in live mode (999.12 / SOQLF-01)
- Mode key in `/limits` or a response header
- `orglet archive init` command
- Logging in as a backed-up user / real authentication (AUTH-01)
- S3-compatible object store (Phase 18)
- Full SOAP data API
