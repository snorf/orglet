/**
 * Phase 17 D-15: an archive org has one synthetic reader. Every login grant yields it, no backed-up user can be impersonated and no
 * User row is read or written; live logins are unchanged.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { loadOrgSchema } from "@orglet/metadata";
import { migrate, quote, type Pool } from "@orglet/schema";
import { openTestDb, type TestDb } from "../../../test/db.js";
import { bootstrapOrg, DmlEngine } from "@orglet/engine";
import { createApiServer } from "./server.js";

const ACME = fileURLToPath(new URL("../../../examples/acme/", import.meta.url));
const orgSchema = `test_${randomBytes(4).toString("hex")}`;
const READER_ID = "005000000000000AAA";
const FORM = { "content-type": "application/x-www-form-urlencoded" };

let testDb: TestDb;
let pool: Pool;
let archive: FastifyInstance;
let archiveList: FastifyInstance;
let live: FastifyInstance;
let orgId = "";

type Json = Record<string, unknown>;
const json = (res: { body: string }) => JSON.parse(res.body) as Json;

const token = (app: FastifyInstance, payload: string) => app.inject({ method: "POST", url: "/services/oauth2/token", headers: FORM, payload });
const identityOf = async (app: FastifyInstance, access: string, userId: string) =>
  json(await app.inject({ method: "GET", url: `/id/${orgId}/${userId}`, headers: { authorization: `Bearer ${access}` } }));
const userCount = async () => Number((await pool.query<{ n: string }>(`SELECT count(*) AS n FROM ${quote(orgSchema)}."user"`)).rows[0]?.n);

beforeAll(async () => {
  testDb = await openTestDb();
  pool = testDb.pool;
  const schema = (await loadOrgSchema({ projectDir: ACME })).schema;
  await migrate(pool, schema, { orgSchema });
  const boot = await bootstrapOrg(pool, schema, { orgSchema });
  orgId = boot.session.organizationId;
  const common = { organizationId: orgId, recordTypeIds: boot.recordTypeIds };
  const archiveEngine = new DmlEngine(pool, schema, { orgSchema, mode: "archive", asOf: "2026-02-28T00:00:00.000+0000" });
  const orgMode = { mode: "archive", asOf: "2026-02-28T00:00:00.000+0000" } as const;
  archive = createApiServer({ ...common, engine: archiveEngine, orgMode });
  archiveList = createApiServer({ ...common, engine: archiveEngine, orgMode, auth: { mode: "list", users: [{ username: "reader", password: "pw" }] } });
  live = createApiServer({ ...common, engine: new DmlEngine(pool, schema, { orgSchema }) });
  await Promise.all([archive.ready(), archiveList.ready(), live.ready()]);
});

afterAll(async () => {
  await Promise.all([archive.close(), archiveList.close(), live.close()]);
  await pool.query(`DROP SCHEMA IF EXISTS ${quote(orgSchema)} CASCADE`);
  await testDb.close();
});

describe("archive logins", () => {
  it("every login in an archive org yields the synthetic reader", async () => {
    const pw = await token(archive, "grant_type=password&username=admin%40orglet.local&password=x");
    expect(pw.statusCode).toBe(200);
    const body = json(pw);
    const access = String(body["access_token"]);
    const id = await identityOf(archive, access, READER_ID);
    expect(id["user_id"]).toBe(READER_ID);
    expect(id["username"]).toBe("archive.viewer@orglet.invalid");
    expect(id["display_name"]).toBe("Archive Viewer");

    const info = json(await archive.inject({ method: "GET", url: "/services/oauth2/userinfo", headers: { authorization: `Bearer ${access}` } }));
    expect(info["user_id"]).toBe(READER_ID);

    const refreshed = json(await token(archive, `grant_type=refresh_token&refresh_token=${encodeURIComponent(String(body["refresh_token"]))}`));
    expect((await identityOf(archive, String(refreshed["access_token"]), READER_ID))["user_id"]).toBe(READER_ID);

    const cc = json(await token(archive, "grant_type=client_credentials&client_id=a&client_secret=b"));
    expect((await identityOf(archive, String(cc["access_token"]), READER_ID))["user_id"]).toBe(READER_ID);

    const soap = await archive.inject({
      method: "POST",
      url: "/services/Soap/u/59.0",
      headers: { "content-type": "text/xml" },
      payload: `<?xml version="1.0"?><soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/"><soapenv:Body><login xmlns="urn:partner.soap.sforce.com"><username>admin@orglet.local</username><password>x</password></login></soapenv:Body></soapenv:Envelope>`,
    });
    expect(soap.statusCode).toBe(200);
    expect(soap.body).toContain(`<userId>${READER_ID}</userId>`);
    expect(soap.body).toContain("<userFullName>Archive Viewer</userFullName>");
  });

  it("no one logs in as a backed-up user", async () => {
    const wrong = await token(archiveList, "grant_type=password&username=reader&password=nope");
    expect(wrong.statusCode).toBe(400);
    expect(json(wrong)["error"]).toBe("invalid_grant");
    // A username that is a real User row but not in the list is refused as before; one in the list gets the reader even without a row.
    const ok = await token(archiveList, "grant_type=password&username=reader&password=pw");
    expect(ok.statusCode).toBe(200);
    expect((await identityOf(archiveList, String(json(ok)["access_token"]), READER_ID))["user_id"]).toBe(READER_ID);
  });

  it("logins write and add no User row", async () => {
    const before = await userCount();
    const access = String(json(await token(archive, "grant_type=password&username=admin%40orglet.local&password=x"))["access_token"]);
    await token(archiveList, "grant_type=password&username=reader&password=pw");
    const q = json(await archive.inject({ method: "GET", url: "/services/data/v59.0/query?q=SELECT+Id+FROM+User", headers: { authorization: `Bearer ${access}` } }));
    const ids = (q["records"] as { Id: string }[]).map((r) => r.Id);
    expect(ids).not.toContain(READER_ID);
    expect(await userCount()).toBe(before);
  });

  it("live logins are unchanged", async () => {
    const res = await token(live, "grant_type=password&username=admin%40orglet.local&password=x");
    expect(res.statusCode).toBe(200);
    const real = await pool.query<{ id: string }>(`SELECT id FROM ${quote(orgSchema)}."user" WHERE username = 'admin@orglet.local'`);
    const id = await identityOf(live, String(json(res)["access_token"]), "x");
    expect(id["username"]).toBe("admin@orglet.local");
    expect(String(id["user_id"])).not.toBe(READER_ID);
    expect(real.rows.length).toBe(1);
    const unknown = await token(live, "grant_type=password&username=nobody%40example.com&password=x");
    expect(unknown.statusCode).toBe(400);
  });
});
