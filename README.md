# orglet

[![CI](https://github.com/snorf/orglet/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/snorf/orglet/actions/workflows/ci.yml)

A self-hosted, single-tenant emulator of the Salesforce platform. Point it at an SFDX
project and it builds the org in Postgres and speaks the Salesforce REST API, so existing
clients such as `jsforce` and `simple-salesforce` work unchanged.

Think "LocalStack, but for Salesforce": a local org for development, integration tests and
CI, with the long-term goal of a small self-hosted CRM you can later migrate to the real thing.

orglet is not affiliated with, sponsored by or endorsed by Salesforce, Inc. Salesforce, Apex,
Lightning and SOQL are trademarks of Salesforce, Inc. Everything here is built from public
documentation and open-source client SDKs; no Salesforce service is used for benchmarking.
The author's own retrieved metadata is used as local test input only; no Salesforce org is contacted by orglet or its tests, and orglet's behaviour is never compared with an org's.

## Status

Phase 0, headless, is complete: the REST API works end to end against Postgres and the
upstream SDK suites pass for everything phase 0 covers (see `conformance/`).

| Milestone | Scope | State |
|---|---|---|
| M0 | Repo skeleton, toolchain, Postgres via docker compose | done |
| M1 | SFDX source-format metadata parser, built-in standard objects | done |
| M2 | Postgres schema generation and migration, Salesforce IDs | done |
| M3 | Formula engine (validation rules, formula fields) on vendored sigha | done |
| M4 | DML engine implementing the documented order of execution | done |
| M5 | SOQL to SQL compiler with Salesforce result shaping | done |
| M6 | REST API: login, sobjects, query, describe, composite | done |
| M7 | Conformance: `simple-salesforce` 29/29 incl. Bulk API 2.0, `jsforce` e2e subset 51 + 12 Bulk API 2.0 passing, 0 failing (Bulk v1, SOSL, UI API excluded; see [conformance/](conformance/README.md)) | done |

Later phases: UI API + LWC/SLDS front end, Flows, change events to Kafka/SQS, Apex.

## Quick start

```sh
pnpm db:up
pnpm build
node packages/cli/dist/index.js up --project examples/acme
```

Then point any Salesforce client at `http://localhost:8080`:

```sh
curl -s -X POST http://localhost:8080/services/oauth2/token \
  -d 'grant_type=password&client_id=x&client_secret=y&username=admin@orglet.local&password=anything'
# -> { "access_token": "...", "instance_url": "http://localhost:8080", ... }

curl -s -H "Authorization: Bearer $TOKEN" \
  'http://localhost:8080/services/data/v59.0/query?q=SELECT+Id,Name+FROM+Account'
```

`--project` takes the output of `sf project retrieve` (SFDX source format). Objects, fields,
validation rules, record types and value sets are read from it; standard objects come from the
built-in baseline. Anything not supported is logged as `UNSUPPORTED:<area>` rather than faked.

## Custom-object key prefixes

The first three characters of a Salesforce Id identify the object (`001` is Account). Standard
objects use their documented prefixes. Custom objects get `a00`, `a01`, ... assigned the first
time `orglet up` sees them against a database, and the assignment is stored in the
`_orglet.key_prefixes` table next to the org schema. From then on it is permanent for that object
name in that org: adding, removing or renaming other custom objects never changes it, so no existing
Id changes meaning. A database created before this feature keeps the prefixes its records already
carry.

- `orglet check` has no database, so the prefixes it prints are labelled `(provisional)`.
- `orglet check` prints a census, a one-line verdict and a table of findings per `UNSUPPORTED:<area>`; formula and roll-up failures caused by an upstream skip are listed under their root cause. `--summary` prints only counts (no names, safe to share), `--json` prints the same report as JSON, and `--strict` exits 1 on any warning (informational lines never count).
- `orglet reset` drops the org's tables but keeps the prefix assignments; `orglet reset --drop-prefixes`
  forgets them too (the next `up` assigns fresh ones).
- A prefix that would collide with a standard object or with another custom object's assignment
  fails `orglet up` with an error naming both objects. Nothing is written in that case.

To import records from a real org and keep their Ids valid, seed the prefixes that org uses:

```sh
cat > key-prefixes.json <<'EOF'
{ "Project__c": "a0X", "Milestone__c": "a0Y" }
EOF
node packages/cli/dist/index.js up --project my-sfdx-project --key-prefixes key-prefixes.json --import
```

The file maps custom-object API names to 3-character prefixes. It is consulted only for objects
that have no assignment yet and never overrides a stored one. orglet never connects to Salesforce;
read the values from your own org, for example
`sf sobject describe --sobject Project__c --json | jq -r '.result.keyPrefix'`.

## Thin standard objects

Besides the fully modelled standard objects, the baseline carries 14 objects a Developer Edition
org references but orglet models only thinly: BusinessHours, BusinessProcess, CallCenter,
DandBCompany, Entitlement, ExternalDataSource, IdeaTheme, Individual, OperatingHours,
OpportunityHistory, ServiceAppointment, ServiceContract, SocialPost and UserLicense. Each has its
documented key prefix, its name field (OpportunityHistory has none), the system fields and, where
the object is owned, `OwnerId`; no other business fields yet. Lookups to them are checked on save
like any other lookup.

DML follows the Object Reference's supported calls. A call an object does not support fails with
`INVALID_TYPE_FOR_OPERATION` (HTTP 400 over REST):

| Object | create | update | delete |
|---|---|---|---|
| ExternalDataSource, OpportunityHistory, UserLicense | no | no | no |
| CallCenter | yes | no | no |
| BusinessHours, BusinessProcess | yes | yes | no |
| the other eight | yes | yes | yes |

- `orglet up --import` bypasses these rules, so rows of read-only objects can be migrated from a
  real org.
- `orglet up` creates one default BusinessHours ("Default") and one UserLicense ("Salesforce") and
  points the System Administrator profile at it, once; existing rows are never changed.
- Every object gets the same system fields, so BusinessHours, BusinessProcess, CallCenter and
  UserLicense describe an `IsDeleted` field the real objects lack, UserLicense also `CreatedById`
  and `LastModifiedById`, and OpportunityHistory `LastModifiedDate` and `LastModifiedById`.
- Upgrading an existing database adds foreign keys for lookups that were unchecked before. If a
  row already holds an Id with no matching record (typically a lookup loaded with `--import`
  whose target was not imported), `orglet up` stops with
  `cannot add foreign key <name>: <schema>.<table>.<column> holds values with no matching row in ...`;
  clear or fix those values and run it again.

## Bulk API 2.0

Ingest jobs (insert, update, upsert, delete, hardDelete) and query jobs (query, queryAll) are served
on `/services/data/vXX.X/jobs/ingest` and `/jobs/query`. Processing is synchronous inside the request
that completes the upload or creates the query job, which answers with the final state. Bulk API v1
(`/services/async`) is not implemented.

- Jobs, the uploaded CSV and all results are stored in Postgres, in the `_orglet` schema
  (`_orglet.bulk_ingest_jobs`, `bulk_ingest_results`, `bulk_query_jobs`, `bulk_query_rows`), keyed by
  org schema, and survive a restart. Each 200-record chunk commits together with its results.
- On startup `orglet up` marks jobs a previous run left in `UploadComplete` or `InProgress` as `Failed`
  (message starting `ServerRestarted :`); `unprocessedrecords` then lists exactly the rows that were
  not processed.
- Jobs older than 7 days (from `createdDate`, in any state) are deleted at startup and on every `/jobs`
  request, as Salesforce does. The window is not configurable.
- `orglet reset` deletes the org's jobs along with its records; key prefixes still survive unless
  `--drop-prefixes`.
- Query jobs reject what Bulk API 2.0 does not support (TYPEOF, GROUP BY, OFFSET, aggregate functions,
  compound address and geolocation fields, FIELDS(), parent-to-child subqueries) with
  `400 FEATURE_NOT_ENABLED`; REST `/query` is unaffected.
- Limit: a job's uploaded CSV is held in one Postgres `text` value and in memory while it is processed
  (Postgres caps a value at 1 GB); split very large loads across jobs.
- Security: job data, including uploaded CSV, now outlives restarts. With the default permissive login
  anyone who can reach the port can read it; use `--users` outside a local machine.

## Files

ContentVersion is the upload path. Inserting a ContentVersion with base64 `VersionData` in a JSON body creates its ContentDocument (or adds a version to the one named by `ContentDocumentId`), and the server computes `Checksum`, `ContentSize`, `FileType` and `FileExtension`. Records, composite collection reads and SOQL carry `/services/data/vXX.X/sobjects/ContentVersion/{id}/VersionData` instead of bytes; fetch that URL (jsforce `record.blob()`, simple-salesforce `get_base64()`) to download.

- Downloads are always `Content-Disposition: attachment` with `X-Content-Type-Options: nosniff` and `Accept-Ranges: none`; the Content-Type comes from the file extension only. A version stored without bytes answers 404.
- Limits: 52,428,800 base64 characters (37.5 MiB decoded) per insert and a 64 MiB request body. Both answer 413 `MAXIMUM_SIZE_OF_DOCUMENT` with an `UNSUPPORTED:content-size` message. Bytes are stored inline as `bytea`, one value per version, so this is a practical cap.
- Multipart upload is not supported and answers 415 `UNSUPPORTED:content-multipart`; send `VersionData` as base64 JSON.
- ContentDocumentLink queries need an `=` or `IN` filter on `Id`, `ContentDocumentId` or `LinkedEntityId`, otherwise `MALFORMED_QUERY`. orglet always enforces this, since it has no "Query All Files" permission.
- Deleting a ContentDocument soft-deletes its versions and links; undelete restores them. Links are undeleted only together with their document or linked record.

## Archive mode (read-only)

An archive org holds what a backup holds and nothing else: no stub rows, no invented users, nothing recomputed. It is an org whose mode row in `_orglet.org_mode` says `archive`.

- Loading: `orglet archive load --index <postgres-url> --store <dir|s3://bucket/prefix> [--project <sfdx-dir>] [--db <url>] [--org-schema <name>]` creates the archive org in an empty schema and fills it from a Heimdall backup (the index tables `objects`, `csvfiles`, `backup_runs` plus the object store). A non-empty schema is refused; there is no replace or resume: after a failed or interrupted load run `orglet reset --org-schema <name> --confirm-archive-reset` and load again (`orglet up` refuses an org whose load is in progress or failed). The index URL may be given as `ORGLET_ARCHIVE_INDEX_URL` so it stays out of the process list; the index is only read. `--store` is a directory mirroring the bucket root or `s3://bucket/prefix`; `--s3-endpoint` selects an S3-compatible service; credentials come only from the AWS SDK default chain (environment, profile) and `orglet up` needs the same environment to serve files from S3. `--org-id` chooses an org when the index holds several. With a pglite target the index must be on a different server (pglite-socket serves one session). No flag starts an archive org writable, and `orglet up --import` is refused on one.
- Versions: the latest version of each record is loaded; `--as-of <date|datetime>` loads the latest version with `SystemModstamp` not after it (a bare date means the end of that day, UTC; the index has one-second resolution) and is stored as the org's as-of date. Ties are resolved in this order: higher version; a deleted row before an active row with the same version; a regular period before an `Archive-` period; the later period; the higher `csv_id`; the Id spelling; inside one CSV the first row. Resolved ties are counted in the report. Deleted records are loaded with `IsDeleted = true` and appear only through `queryAll`. 15-character Ids are stored as 18 characters.
- Report: per object rows loaded, deleted, versions skipped, ties, rejected rows and dangling references, plus file references resolved/missing; `--summary` and `--json` work as in `orglet check`, `--strict` exits 1 on any warning, an abort exits 1. Nothing the backup holds is printed: messages carry object names, field names, store keys and counts. Warning areas: `archive-uncoercible` (a cell that is not its column's type, stored as NULL), `archive-column` (a CSV column the retrieve does not have, not loaded), `archive-object-unmodelled`, `archive-row-rejected` (an Id that is not a valid Id; the row is not loaded, the load continues), `archive-dangling-reference` (a reference to a record not in the archive, kept as written), `archive-blob-missing`. Info only: values outside a picklist, over-long text and empty required fields are kept as backed up; derived columns such as a compound `Name` are not stored.
- Aborts: the load stops with exit 1 and leaves the org in the failed state (reset, then load again) when a CSV the index names is missing from the store or cannot be read to its end, when a record the index lists is absent from its CSV, when a record's latest version has no CSV file in the index, or when a CSV without a `SystemModstamp` column holds more than one row for a record (its version cannot be verified, so the loader does not guess). A CSV without `SystemModstamp` that holds each record once is loaded, with an info line. Abort messages name the object, the store key and counts, never an Id or a value.
- Memory: each CSV is streamed once and rows are written in batches (`COPY` on Postgres, batched `INSERT` on pglite); memory grows with the number of records in the largest single CSV file (their Ids are held while that file is read), not with row content or the size of the backup.
- Erasure: `orglet archive erase --id <id> [--id <id>...] [--ids-file <file>] [--cascade] [--confirm-erase --reason <ref> --operator <name>] [--org-id <id>] [--project <dir>] [--db <url>] [--org-schema <name>] [--summary] [--json]` removes the named records permanently from a loaded archive org, with SQL and outside the DML pipeline: no validation rules, triggers or roll-up recompute. Only the command line erases; no HTTP path does (`emptyRecycleBin`, Bulk `hardDelete` and every other write are refused in an archive org).
  - Dry run by default: without `--confirm-erase` (or with `--dry-run`) it prints the plan and changes nothing. A real run needs `--reason` (a short reference such as a ticket number: 1-64 characters of `A-Z a-z 0-9 . _ : / # -`, starting with a letter or digit, no spaces; the narrative belongs in the ticket system) and `--operator` (who runs it; never taken from the OS user). The whole run is one transaction.
  - Input: `--id` is repeatable; `--ids-file` holds one Id per line (15 or 18 characters; blank lines and lines starting with `#` are skipped; repeats are counted). The object comes from the Id's key prefix. An invalid Id, an Id whose key prefix no object of the retrieve has, or a custom metadata record aborts the whole run before anything is erased, naming only the line number. An Id that is not in the org (never loaded, or outside the as-of date) is still recorded, so a later load cannot bring it in.
  - Cascade: a record with master-detail detail records (or children through lookups whose delete constraint is Cascade) is refused unless `--cascade` is given, which erases those descendants recursively. Lookups on other records that point at an erased record keep the Id and are counted per object and field; nothing else is changed. ContentVersion, ContentDocument and ContentDocumentLink Ids erase exactly the named row: other versions, the document and its links are kept unless named too.
  - What remains, and is the operator's responsibility: values copied from an erased record into other records (formula values frozen at backup time, free text); the file bytes in the backup store and the backup itself (orglet never writes to it); dead row versions, WAL and backups of the Postgres database (orglet runs no `VACUUM`). Every Bulk query job of the org and its stored results are removed by a real run. Stop `orglet up` for the org before erasing: a Bulk query job running during the erase could store its result afterwards.
  - Ledger: every erased or named Id is appended to `_orglet.erasure_ledger` (source org Id, record Id, object, time, reason, operator, org schema; never a field value). It is keyed by the backed-up org's Id, so `orglet archive load` skips those records on every later load of that org into any org schema and reports them as `archive-ledger-skipped` info counts. `orglet reset` never touches it (also not with `--drop-prefixes` or `--confirm-archive-reset`), and no command removes rows. A wrong row is corrected by hand: `DELETE FROM "_orglet"."erasure_ledger" WHERE source_org_id = '<first 15 characters of the org Id>' AND record_id = '<18-character record Id>';` after which the next load of the unchanged backup brings that record back. `orglet check` and `GET /orglet/status` show how many records of an archive org have been erased.
  - Archives loaded before orglet recorded the source org Id: pass `--org-id <Id of the backed-up org>` to the first erase; it is recorded on the archive.
- Writes are refused: REST sobjects, composite collections and tree, every composite subrequest, Bulk API 2.0 ingest (at job creation) and the SOAP operations create, update, upsert, delete, undelete, emptyRecycleBin and merge all answer HTTP 403 with `INSERT_UPDATE_DELETE_NOT_ALLOWED_DURING_MAINTENANCE`. The code is a Salesforce error code; the 403 status is orglet's choice, because the public documentation does not state one. SOAP faults use 403 too (the SOAP login fault keeps 500). Reads work: query, queryAll, describe, limits, Bulk API 2.0 query, composite retrieve and `VersionData`. jsforce and simple-salesforce surface the code without retrying (conformance leg `archive-readonly`).
- Login: any credentials are accepted, as for a live org without `--users`, and give one synthetic reader, `Archive Viewer` (`005000000000000AAA`, `archive.viewer@orglet.invalid`). It has no User row; nobody logs in as a backed-up user.
- Formula and roll-up fields are stored columns holding the backed-up values ("as of backup", including formulas that use `TODAY` or `$User`). In SOQL they can be selected, filtered, sorted, grouped and reached through parent relationships. In a live org formula fields stay computed, and `WHERE`, `ORDER BY`, `GROUP BY` or parent-path use answers `UNSUPPORTED:soql-formula`. Describe is identical in both modes: `calculated: true`, and `filterable` and `sortable` keep their metadata values even where archive SOQL can filter.
- Schema: archive tables have only the primary key on `Id`: no foreign keys, `NOT NULL`, unique indexes or length limits, and Ids and references are `text`. `orglet up` on an archive org applies additive DDL only and never drops or alters, even with `--force`; columns it keeps are reported as `archive-schema-kept`. Custom metadata (`__mdt`) rows are seeded once; a retrieve that differs from the stored rows gives an `archive-cmdt-drift` warning and changes nothing.
- Status: `GET /orglet/status` needs no session and answers `mode`, `asOf`, `source`, `loadedAt`, `loaded` and `loadState`. `source` is free text chosen by whoever created the archive and is visible to anyone who can reach the server, so keep secrets out of it; the blob-store configuration is never shown. `orglet check` prints a `mode:` line (also in `--summary` and `--json`) and the built-in page shows the mode in its header.
- Files: an archive org reads file bytes from a local directory (or an S3 bucket, see Loading) laid out like the backup store (`files/<checksum[0:4]>/<checksum>.<ext>`), configured in the mode row as `{ "kind": "fs", "root": ..., "prefix": ... }`. Uploads are refused; a file that is not in the directory answers 404.
- Reset: `orglet reset` refuses an archive org unless `--confirm-archive-reset` is given, because reloading one can take hours. With the flag the data and the mode row are removed and the schema is an ordinary empty org.

## Layout

```
packages/metadata   SFDX source format + standard objects -> OrgSchema
packages/schema     OrgSchema -> Postgres DDL, migrations, ID generation
packages/formula    Salesforce formula language bound to record context
packages/soql       SOQL AST -> parameterised SQL, result shaping
packages/engine     DML pipeline, order of execution, trigger hook interface
packages/api        Salesforce-compatible REST and login endpoints
packages/cli        orglet up / check / reset
examples/           SFDX fixture projects used by tests
conformance/        Runs upstream SDK test suites against orglet
```

## Development

Requires Node 22 (`.nvmrc`) and pnpm via corepack. Docker is optional: the tests run against an
embedded Postgres (pglite), so Docker is only needed to run the server with `orglet up` or to run the
tests against a real Postgres 16.

```sh
corepack enable pnpm
pnpm install
pnpm build
pnpm test         # embedded pglite, no Docker needed
pnpm lint
```

To run the same tests against real Postgres, as the `test-postgres` CI job does:

```sh
pnpm db:up        # Postgres 16 on localhost:5433
ORGLET_DATABASE_URL=postgres://orglet:orglet@localhost:5433/orglet pnpm test
```

## License

Apache-2.0. See `LICENSE`.
