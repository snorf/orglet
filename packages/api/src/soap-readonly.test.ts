/**
 * Phase 17 D-04: SOAP write operations answer the read-only fault in an archive org, on the login path and on the advertised
 * serverUrl path; everything else answers as in a live org.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { loadOrgSchema } from "@orglet/metadata";
import { migrate, quote, type Pool } from "@orglet/schema";
import { openTestDb, type TestDb } from "../../../test/db.js";
import { bootstrapOrg, DmlEngine, READ_ONLY_STATUS_CODE, runQuery } from "@orglet/engine";
import { createApiServer } from "./server.js";

const ACME = fileURLToPath(new URL("../../../examples/acme/", import.meta.url));
const orgSchema = `test_${randomBytes(4).toString("hex")}`;
const AS_OF = "2026-02-28T00:00:00.000+0000";
const WRITES = ["create", "update", "upsert", "delete", "undelete", "emptyRecycleBin", "merge"];

let testDb: TestDb;
let pool: Pool;
let archive: FastifyInstance;
let live: FastifyInstance;
let orgId = "";
let liveEngine: DmlEngine;
let archiveEngine: DmlEngine;
let session: Awaited<ReturnType<typeof bootstrapOrg>>["session"];

const envelope = (op: string, prefix = "urn") => {
  const name = prefix ? `${prefix}:${op}` : op;
  return (
    `<?xml version="1.0"?><soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:urn="urn:partner.soap.sforce.com">` +
    `<soapenv:Header><urn:SessionHeader><urn:sessionId>x</urn:sessionId></urn:SessionHeader></soapenv:Header><soapenv:Body><${name}/></soapenv:Body></soapenv:Envelope>`
  );
};
const loginEnvelope = `<?xml version="1.0"?><soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:urn="urn:partner.soap.sforce.com"><soapenv:Body><urn:login><urn:username>admin@orglet.local</urn:username><urn:password>secret</urn:password></urn:login></soapenv:Body></soapenv:Envelope>`;
const soap = (app: FastifyInstance, url: string, payload: string) => app.inject({ method: "POST", url, headers: { "content-type": "text/xml" }, payload });

async function totalRows(): Promise<number> {
  const tables = await pool.query<{ table_name: string }>("SELECT table_name FROM information_schema.tables WHERE table_schema = $1", [orgSchema]);
  let n = 0;
  for (const t of tables.rows) n += Number((await pool.query<{ n: string }>(`SELECT count(*) AS n FROM ${quote(orgSchema)}.${quote(t.table_name)}`)).rows[0]?.n);
  return n;
}

beforeAll(async () => {
  testDb = await openTestDb();
  pool = testDb.pool;
  const schema = (await loadOrgSchema({ projectDir: ACME })).schema;
  await migrate(pool, schema, { orgSchema });
  const boot = await bootstrapOrg(pool, schema, { orgSchema });
  orgId = boot.session.organizationId;
  session = boot.session;
  archiveEngine = new DmlEngine(pool, schema, { orgSchema, mode: "archive", asOf: AS_OF });
  liveEngine = new DmlEngine(pool, schema, { orgSchema });
  const common = { organizationId: orgId, recordTypeIds: boot.recordTypeIds, auth: { mode: "list", users: [{ username: "admin@orglet.local", password: "secret" }] } as const };
  archive = createApiServer({ ...common, engine: archiveEngine, orgMode: { mode: "archive", asOf: AS_OF } });
  live = createApiServer({ ...common, engine: liveEngine });
  await archive.ready();
  await live.ready();
});

afterAll(async () => {
  await archive.close();
  await live.close();
  await pool.query(`DROP SCHEMA IF EXISTS ${quote(orgSchema)} CASCADE`);
  await testDb.close();
});

describe("SOAP in an archive org", () => {
  it("each SOAP write operation answers the read-only fault with 403", async () => {
    const before = await totalRows();
    for (const path of ["/services/Soap/u/59.0", `/services/Soap/u/59.0/${orgId}`]) {
      for (const op of WRITES) {
        for (const prefix of ["urn", ""]) {
          const res = await soap(archive, path, envelope(op, prefix));
          expect(res.statusCode, `${path} ${op}`).toBe(403);
          expect(res.headers["content-type"]).toContain("text/xml");
          expect(res.body).toContain(`<faultcode>sf:${READ_ONLY_STATUS_CODE}</faultcode>`);
          expect(res.body).toContain("sf:UnexpectedErrorFault");
        }
      }
    }
    expect(await totalRows()).toBe(before);
  });

  // Phase 19 success criterion 2: no HTTP path erases (ERASE-01).
  it("empty_recycle_bin_in_an_archive_org_leaves_the_deleted_record_in_place", async () => {
    const inserted = await liveEngine.insert(session, "Account", [{ Name: "Deleted Co" }]);
    const id = String(inserted[0]?.id);
    await liveEngine.delete(session, "Account", [id]);
    const body =
      `<?xml version="1.0"?><soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:urn="urn:partner.soap.sforce.com">` +
      `<soapenv:Header><urn:SessionHeader><urn:sessionId>x</urn:sessionId></urn:SessionHeader></soapenv:Header>` +
      `<soapenv:Body><urn:emptyRecycleBin><urn:ids>${id}</urn:ids></urn:emptyRecycleBin></soapenv:Body></soapenv:Envelope>`;
    const res = await soap(archive, "/services/Soap/u/59.0", body);
    expect(res.statusCode).toBe(403);
    expect(res.body).toContain(`<faultcode>sf:${READ_ONLY_STATUS_CODE}</faultcode>`);
    const row = await pool.query<{ n: string }>(`SELECT count(*) AS n FROM ${quote(orgSchema)}."account" WHERE "id" = $1 AND "isdeleted" = true`, [id]);
    expect(Number(row.rows[0]?.n)).toBe(1);
    const all = await runQuery(archiveEngine, session, "SELECT Id FROM Account", { includeDeleted: true });
    expect(JSON.stringify(all)).toContain(id);
  });

  it("SOAP login and other operations answer as in a live org", async () => {
    const login = await soap(archive, "/services/Soap/u/59.0", loginEnvelope);
    expect(login.statusCode).toBe(200);
    expect(login.body).toContain("<loginResponse>");

    const query = envelope("query");
    const a = await soap(archive, "/services/Soap/u/59.0", query);
    const l = await soap(live, "/services/Soap/u/59.0", query);
    expect(a.statusCode).toBe(500);
    expect([a.statusCode, a.body]).toEqual([l.statusCode, l.body]);

    const aPath = await soap(archive, `/services/Soap/u/59.0/${orgId}`, query);
    const lPath = await soap(live, `/services/Soap/u/59.0/${orgId}`, query);
    expect(aPath.statusCode).toBe(404);
    expect(JSON.parse(aPath.body)).toEqual([{ message: "The requested resource does not exist", errorCode: "NOT_FOUND" }]);
    expect([aPath.statusCode, aPath.body]).toEqual([lPath.statusCode, lPath.body]);
  });

  it("a live org answers SOAP writes exactly as before", async () => {
    const onLogin = await soap(live, "/services/Soap/u/59.0", envelope("create"));
    expect(onLogin.statusCode).toBe(500);
    expect(onLogin.body).toContain("INVALID_LOGIN");
    expect(onLogin.body).toContain("sf:LoginFault");
    const onAdvertised = await soap(live, `/services/Soap/u/59.0/${orgId}`, envelope("create"));
    expect(onAdvertised.statusCode).toBe(404);
    expect(JSON.parse(onAdvertised.body)).toEqual([{ message: "The requested resource does not exist", errorCode: "NOT_FOUND" }]);
  });
});
