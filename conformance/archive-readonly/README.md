# archive-readonly

Proves at SDK level that jsforce and simple-salesforce surface orglet's read-only refusal in an archive org
(Phase 17, ARCH-02 last clause) and do not retry it. Every refused write must carry
`INSERT_UPDATE_DELETE_NOT_ALLOWED_DURING_MAINTENANCE` and cost exactly one HTTP request.
Reads (query, describe) must keep working. The HTTP status of the refusal (403) is orglet's choice; the legs
check the code, not the status.

## Files

- `prepare.mjs`: creates a fresh archive org from `examples/acme` through `createArchiveOrg` (there is no CLI
  command for that yet) and inserts one Account, `Archived Co`. It drops and recreates the schema in `ORG_SCHEMA`
  and refuses to run when `ORG_SCHEMA` is empty or the default org schema.
- `jsforce.mjs`: jsforce leg, 5 checks, behind a counting proxy.
- `sf_readonly.py`: simple-salesforce leg, 5 checks, counting requests per method and path.

## What each check proves

Both legs (expected 5/5 each): `query-works`, `describe-works`, and `create-refused`, `update-refused`,
`delete-refused` (the code appears in the SDK error and exactly one request was sent for that call;
simple-salesforce raises `SalesforceRefusedRequest`).

## Running

```sh
ORG_SCHEMA=archive_readonly node conformance/archive-readonly/prepare.mjs
node packages/cli/dist/index.js up --project examples/acme --org-schema archive_readonly --port 8095 --quiet &
BASE_URL=http://localhost:8095 node conformance/archive-readonly/jsforce.mjs
BASE_URL=http://localhost:8095 conformance/python/.venv/bin/python conformance/archive-readonly/sf_readonly.py
```

Expected: `jsforce: 5/5 passed`, `simple-salesforce: 5/5 passed`. `conformance/run-all.sh` does all of this on
`ARCHIVE_SCHEMA` / `ARCHIVE_PORT`. Stop the server and remove the schema afterwards with
`node packages/cli/dist/index.js reset --org-schema archive_readonly --confirm-archive-reset --drop-prefixes`.
