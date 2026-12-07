/**
 * Phase 17 D-20: GET /orglet/status reports mode, as-of, source and load state without a session and never the blob-store
 * configuration; Salesforce-shaped answers such as /limits are untouched.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { loadOrgSchema } from "@orglet/metadata";
import { appendErasures, dropOrgMode, ensureErasureLedger, migrate, quote, toCaseSafeId, withTransaction, writeOrgMode, type OrgMode, type Pool } from "@orglet/schema";
import { randomOrgId } from "../../../test/ids.js";
import { dropLedgerRows } from "../../../test/archive.js";
import { openTestDb, type TestDb } from "../../../test/db.js";
import { bootstrapOrg, DmlEngine } from "@orglet/engine";
import { createApiServer } from "./server.js";

const ACME = fileURLToPath(new URL("../../../examples/acme/", import.meta.url));
const orgSchema = `test_${randomBytes(4).toString("hex")}`;
const AS_OF = "2026-02-28T00:00:00.000+0000";
const LOADED = "2026-03-01T12:00:00.000+0000";

let testDb: TestDb;
let pool: Pool;
let live: FastifyInstance;
let archive: FastifyInstance;
let loaded: FastifyInstance;
let liveToken = "";
let archiveToken = "";

const archiveMode: OrgMode = {
  mode: "archive",
  asOf: AS_OF,
  source: "acme fixture",
  blobStore: { kind: "fs", root: "/srv/secret-store", prefix: "OrgId=00D000000000001EAA/Period=0" },
};

const login = async (app: FastifyInstance) =>
  String(
    (
      JSON.parse(
        (
          await app.inject({
            method: "POST",
            url: "/services/oauth2/token",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            payload: "grant_type=password&username=admin%40orglet.local&password=x",
          })
        ).body,
      ) as Record<string, unknown>
    )["access_token"],
  );

beforeAll(async () => {
  testDb = await openTestDb();
  pool = testDb.pool;
  const schema = (await loadOrgSchema({ projectDir: ACME })).schema;
  await migrate(pool, schema, { orgSchema });
  const boot = await bootstrapOrg(pool, schema, { orgSchema });
  const common = { organizationId: boot.session.organizationId, recordTypeIds: boot.recordTypeIds };
  const archiveEngine = new DmlEngine(pool, schema, { orgSchema, mode: "archive", asOf: AS_OF });
  live = createApiServer({ ...common, engine: new DmlEngine(pool, schema, { orgSchema }) });
  archive = createApiServer({ ...common, engine: archiveEngine, orgMode: archiveMode });
  loaded = createApiServer({ ...common, engine: archiveEngine, orgMode: { ...archiveMode, loadedAt: LOADED } });
  await Promise.all([live.ready(), archive.ready(), loaded.ready()]);
  liveToken = await login(live);
  archiveToken = await login(archive);
});

afterAll(async () => {
  await Promise.all([live.close(), archive.close(), loaded.close()]);
  await pool.query(`DROP SCHEMA IF EXISTS ${quote(orgSchema)} CASCADE`);
  await testDb.close();
});

describe("/orglet/status", () => {
  it("status answers mode, as-of, source and load state without a session", async () => {
    const a = await archive.inject({ method: "GET", url: "/orglet/status" });
    expect(a.statusCode).toBe(200);
    expect(JSON.parse(a.body)).toEqual({ mode: "archive", asOf: AS_OF, source: "acme fixture", loadedAt: null, loadState: null, loaded: false, erased: null });
    const l = await loaded.inject({ method: "GET", url: "/orglet/status" });
    expect(JSON.parse(l.body)).toEqual({ mode: "archive", asOf: AS_OF, source: "acme fixture", loadedAt: LOADED, loadState: null, loaded: true, erased: null });
    const v = await live.inject({ method: "GET", url: "/orglet/status" });
    expect(JSON.parse(v.body)).toEqual({ mode: "live", asOf: null, source: null, loadedAt: null, loadState: null, loaded: true, erased: null });
  });

  it("status_reports_the_load_state_of_an_archive_whose_load_failed", async () => {
    const f = createApiServer({ organizationId: "00D000000000001EAA", recordTypeIds: new Map(), engine: new DmlEngine(pool, (await loadOrgSchema({ projectDir: ACME })).schema, { orgSchema, mode: "archive", asOf: AS_OF }), orgMode: { ...archiveMode, loadState: "failed" } });
    await f.ready();
    try {
      expect((JSON.parse((await f.inject({ method: "GET", url: "/orglet/status" })).body) as { loadState: string }).loadState).toBe("failed");
    } finally {
      await f.close();
    }
  });

  it("status_reports_the_number_of_erased_records_and_never_an_id", async () => {
    const ORG = randomOrgId();
    const ids = [toCaseSafeId("003000000000001"), toCaseSafeId("003000000000002")];
    await writeOrgMode(pool, orgSchema, { mode: "archive", asOf: AS_OF, source: "acme fixture", sourceOrgId: ORG });
    try {
      await withTransaction(pool, async (client) => {
        await ensureErasureLedger(client);
        await appendErasures(client, { sourceOrgId: ORG, reason: "test", operator: "test", orgSchema }, ids.map((recordId) => ({ recordId, objectName: "Contact" })));
      });
      const a = (await archive.inject({ method: "GET", url: "/orglet/status" })).body;
      expect((JSON.parse(a) as { erased: number }).erased).toBe(2);
      for (const s of [...ids, ORG, ORG.slice(0, 15)]) expect(a).not.toContain(s);
      expect((JSON.parse((await live.inject({ method: "GET", url: "/orglet/status" })).body) as { erased: null }).erased).toBeNull();
    } finally {
      await dropOrgMode(pool, orgSchema);
      await dropLedgerRows(pool, ORG);
    }
  });

  it("status never exposes the blob-store configuration", async () => {
    const body = (await archive.inject({ method: "GET", url: "/orglet/status" })).body;
    for (const s of ["secret-store", "Period=0", "blobStore"]) expect(body).not.toContain(s);
  });

  it("limits are identical in live and archive orgs", async () => {
    const get = async (app: FastifyInstance, t: string) =>
      (await app.inject({ method: "GET", url: "/services/data/v59.0/limits", headers: { authorization: `Bearer ${t}` } })).body;
    expect(await get(archive, archiveToken)).toBe(await get(live, liveToken));
  });

  it("the built-in page reads the status endpoint", async () => {
    const res = await live.inject({ method: "GET", url: "/" });
    expect(res.body).toContain('fetch("/orglet/status")');
    expect(res.body).toContain("as of");
  });
});
