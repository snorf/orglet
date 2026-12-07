/**
 * Phase 17 D-03/D-06: the archive org refuses every classified write route with one 403 code and changes nothing, while reads,
 * composite retrieve and Bulk query keep working; a live org on the same database is unaffected.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { loadOrgSchema } from "@orglet/metadata";
import { migrate, quote, type Pool } from "@orglet/schema";
import { openTestDb, type TestDb } from "../../../test/db.js";
import { bootstrapOrg, DmlEngine, READ_ONLY_STATUS_CODE, readOnlyArchive, type TriggerContext } from "@orglet/engine";
import { createApiServer } from "./server.js";
import { ROUTE_CLASSES, registeredRoutes, routeKey } from "./readonly.js";
import { dropBulkJobs, prepareBulk } from "./bulk/schema.js";

const ACME = fileURLToPath(new URL("../../../examples/acme/", import.meta.url));
const orgSchema = `test_${randomBytes(4).toString("hex")}`;
const AS_OF = "2026-02-28T00:00:00.000+0000";
const V = "/services/data/v59.0";
const ARCHIVE_ONLY = "POST /services/Soap/:api/:version/:orgId";

let testDb: TestDb;
let pool: Pool;
let archive: FastifyInstance;
let live: FastifyInstance;
let token = "";
let accountId = "";
let executorCalls = 0;
let liveEngine: DmlEngine;
let archiveEngine: DmlEngine;

type Json = Record<string, unknown>;
const json = (res: { body: string }) => JSON.parse(res.body) as Json;
const arr = (res: { body: string }) => JSON.parse(res.body) as Json[];
const headers = () => ({ authorization: `Bearer ${token}`, "content-type": "application/json" });

async function login(app: FastifyInstance): Promise<string> {
  const res = await app.inject({
    method: "POST",
    url: "/services/oauth2/token",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    payload: "grant_type=password&username=admin%40orglet.local&password=secret",
  });
  return String(json(res)["access_token"]);
}

async function rowCounts(): Promise<Record<string, number>> {
  const tables = await pool.query<{ table_name: string }>("SELECT table_name FROM information_schema.tables WHERE table_schema = $1 ORDER BY table_name", [orgSchema]);
  const out: Record<string, number> = {};
  for (const t of tables.rows) {
    const c = await pool.query<{ n: string }>(`SELECT count(*) AS n FROM ${quote(orgSchema)}.${quote(t.table_name)}`);
    out[t.table_name] = Number(c.rows[0]?.n);
  }
  return out;
}

/** Substitute the pattern's params with values that resolve to an existing record. */
const concrete = (pattern: string): string =>
  pattern.replace("v:version", "v59.0").replace(":type", "Account").replace(":id", accountId).replace(":field", "Id").replace(":value", accountId);

beforeAll(async () => {
  testDb = await openTestDb();
  pool = testDb.pool;
  const schema = (await loadOrgSchema({ projectDir: ACME })).schema;
  await migrate(pool, schema, { orgSchema });
  const boot = await bootstrapOrg(pool, schema, { orgSchema });
  await prepareBulk(pool, orgSchema);
  liveEngine = new DmlEngine(pool, schema, { orgSchema });
  const seeded = await liveEngine.insert(boot.session, "Account", [{ Name: "Archived Co" }]);
  accountId = String(seeded[0]?.id);

  const spy = {
    run: () => {
      executorCalls++;
      return Promise.resolve();
    },
  } satisfies { run(ctx: TriggerContext): Promise<void> };
  archiveEngine = new DmlEngine(pool, schema, { orgSchema, mode: "archive", asOf: AS_OF, executors: [spy] });
  const common = {
    organizationId: boot.session.organizationId,
    recordTypeIds: boot.recordTypeIds,
    auth: { mode: "list", users: [{ username: "admin@orglet.local", password: "secret" }] } as const,
  };
  archive = createApiServer({ ...common, engine: archiveEngine, orgMode: { mode: "archive", asOf: AS_OF } });
  live = createApiServer({ ...common, engine: liveEngine });
  await archive.ready();
  await live.ready();
  token = await login(archive);
});

afterAll(async () => {
  await archive.close();
  await live.close();
  await dropBulkJobs(pool, orgSchema);
  await pool.query(`DROP SCHEMA IF EXISTS ${quote(orgSchema)} CASCADE`);
  await testDb.close();
});

describe("route classification", () => {
  it("every registered non-GET route is classified", () => {
    const keys = (app: FastifyInstance) =>
      registeredRoutes(app)
        .filter((r) => !["GET", "HEAD", "OPTIONS"].includes(r.method.toUpperCase()))
        .map((r) => routeKey(r.method, r.url));
    const archiveKeys = keys(archive);
    for (const k of archiveKeys) expect(ROUTE_CLASSES.has(k), `unclassified route: ${k}`).toBe(true);
    for (const k of ROUTE_CLASSES.keys()) expect(archiveKeys, `stale classification: ${k}`).toContain(k);
    // The live server registers every key except the archive-only SOAP route.
    expect(keys(live).sort()).toEqual([...ROUTE_CLASSES.keys()].filter((k) => k !== ARCHIVE_ONLY).sort());
  });
});

describe("archive org", () => {
  it("refuses every write route with 403 and the read-only code and changes nothing", async () => {
    const before = await rowCounts();
    const writes = [...ROUTE_CLASSES].filter(([, c]) => c === "write").map(([k]) => k);
    expect(writes.length).toBe(14);
    for (const key of writes) {
      const [method, pattern] = key.split(" ") as [string, string];
      const csv = method === "PUT";
      const res = await archive.inject({
        method: method as "POST" | "PUT" | "PATCH" | "DELETE",
        url: concrete(pattern),
        headers: { authorization: `Bearer ${token}`, "content-type": csv ? "text/csv" : "application/json" },
        payload: csv ? "Name\nx\n" : JSON.stringify({ Name: "Nope", records: [{ Name: "Nope" }], object: "Account", operation: "insert" }),
      });
      expect(res.statusCode, key).toBe(403);
      expect(arr(res), key).toEqual([{ errorCode: READ_ONLY_STATUS_CODE, message: readOnlyArchive(AS_OF).message }]);
    }
    expect(await rowCounts()).toEqual(before);
    const jobs = await archive.inject({ method: "GET", url: `${V}/jobs/ingest`, headers: headers() });
    expect(jobs.statusCode).toBe(200);
    expect(json(jobs)["records"] ?? []).toEqual([]);
    expect(executorCalls).toBe(0);
  });

  // Phase 19 success criterion 2: no HTTP path erases (ERASE-01).
  it("bulk_ingest_hard_delete_is_refused_in_an_archive_org_and_creates_no_job", async () => {
    const res = await archive.inject({ method: "POST", url: `${V}/jobs/ingest`, headers: headers(), payload: JSON.stringify({ object: "Account", operation: "hardDelete" }) });
    expect(res.statusCode).toBe(403);
    expect(arr(res)).toEqual([{ errorCode: READ_ONLY_STATUS_CODE, message: readOnlyArchive(AS_OF).message }]);
    const jobs = await pool.query<{ n: string }>('SELECT count(*) AS n FROM "_orglet"."bulk_ingest_jobs" WHERE org_schema = $1', [orgSchema]);
    expect(Number(jobs.rows[0]?.n)).toBe(0);
    const row = await pool.query<{ n: string }>(`SELECT count(*) AS n FROM ${quote(orgSchema)}."account" WHERE "id" = $1`, [accountId]);
    expect(Number(row.rows[0]?.n)).toBe(1);
  });

  // Phase 19 success criterion 2: no HTTP path erases (ERASE-01).
  it("no_archive_route_erases_through_empty_recycle_bin", () => {
    expect(registeredRoutes(archive).filter((r) => /emptyrecyclebin/i.test(r.url))).toEqual([]);
  });

  it("answers 401 before the read-only refusal when there is no session", async () => {
    const res = await archive.inject({ method: "POST", url: `${V}/sobjects/Account`, headers: { "content-type": "application/json" }, payload: "{}" });
    expect(res.statusCode).toBe(401);
    expect(arr(res)[0]).toMatchObject({ errorCode: "INVALID_SESSION_ID" });
  });

  it("keeps reads, composite retrieve and Bulk query working", async () => {
    const retrieve = await archive.inject({ method: "POST", url: `${V}/composite/sobjects/Account`, headers: headers(), payload: JSON.stringify({ ids: [accountId], fields: ["Name"] }) });
    expect(retrieve.statusCode).toBe(200);
    expect(arr(retrieve)[0]).toMatchObject({ Name: "Archived Co" });

    const job = await archive.inject({ method: "POST", url: `${V}/jobs/query`, headers: headers(), payload: JSON.stringify({ operation: "query", query: "SELECT Id FROM Account" }) });
    expect(job.statusCode).toBe(200);
    expect(json(job)["state"]).toBe("JobComplete");

    for (const url of [`${V}/query?q=${encodeURIComponent("SELECT Id FROM Account")}`, `${V}/queryAll?q=${encodeURIComponent("SELECT Id FROM Account")}`, `${V}/sobjects/Account/describe`, `${V}/limits`]) {
      const res = await archive.inject({ method: "GET", url, headers: headers() });
      expect(res.statusCode, url).toBe(200);
    }
  });

  it("composite wrappers answer 200 with a 403 per write subrequest", async () => {
    const composite = await archive.inject({
      method: "POST",
      url: `${V}/composite`,
      headers: headers(),
      payload: JSON.stringify({
        compositeRequest: [
          { method: "GET", url: `${V}/sobjects/Account/${accountId}`, referenceId: "r1" },
          { method: "POST", url: `${V}/sobjects/Account`, referenceId: "r2", body: { Name: "Nope" } },
        ],
      }),
    });
    expect(composite.statusCode).toBe(200);
    const responses = json(composite)["compositeResponse"] as { httpStatusCode: number; body: unknown }[];
    expect(responses[0]?.httpStatusCode).toBe(200);
    expect(responses[1]?.httpStatusCode).toBe(403);
    expect(responses[1]?.body).toEqual([{ errorCode: READ_ONLY_STATUS_CODE, message: readOnlyArchive(AS_OF).message }]);

    const batch = await archive.inject({
      method: "POST",
      url: `${V}/composite/batch`,
      headers: headers(),
      payload: JSON.stringify({ batchRequests: [{ method: "PATCH", url: `v59.0/sobjects/Account/${accountId}`, richInput: { Name: "Nope" } }] }),
    });
    expect(batch.statusCode).toBe(200);
    expect((json(batch)["results"] as { statusCode: number }[])[0]?.statusCode).toBe(403);
    expect(executorCalls).toBe(0);
  });
});

describe("live org", () => {
  it("a live org registers no guard", async () => {
    const liveToken = await login(live);
    const res = await live.inject({ method: "POST", url: `${V}/sobjects/Account`, headers: { authorization: `Bearer ${liveToken}`, "content-type": "application/json" }, payload: JSON.stringify({ Name: "Live Co" }) });
    expect(res.statusCode).toBe(201);
  });

  it("createApiServer refuses an org mode that differs from the engine's", () => {
    const opts = { organizationId: "x", recordTypeIds: new Map<string, string>() };
    expect(() => createApiServer({ ...opts, engine: liveEngine, orgMode: { mode: "archive" } })).toThrow(/does not match/);
    expect(() => createApiServer({ ...opts, engine: archiveEngine })).toThrow(/does not match/);
  });
});
