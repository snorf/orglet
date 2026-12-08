/**
 * Phase 17 integration through orglet up's own start-up path (prepareUp): ARCH-01..04 and D-21 against the files of
 * examples/acme-archive/store. Rows are loaded through SQL because the loader is Phase 18.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ARCHIVE_READER } from "@orglet/schema";
import { createTestArchiveOrg, dropTestArchiveOrg, FIXTURE_STORE, insertRows } from "../../../test/archive.js";
import { openTestDb, type TestDb } from "../../../test/db.js";
import { prepareUp, type PreparedOrg } from "./main.js";

const ACME = fileURLToPath(new URL("../../../examples/acme/", import.meta.url));
const AS_OF = "2026-02-28T00:00:00.000Z";
const V = "/services/data/v59.0";
const md5 = (b: Buffer) => createHash("md5").update(b).digest("hex");

interface Blob {
  checksum: string;
  ext: string;
  path: string;
  bytes: Buffer;
}

type Json = Record<string, unknown>;
const json = (res: { body: string }) => JSON.parse(res.body) as Json;
const arr = (res: { body: string }) => JSON.parse(res.body) as Json[];

let db: TestDb;
let main: PreparedOrg;
let token = "";
const logLines: string[] = [];
const schemas: string[] = [];
const tmpDirs: string[] = [];
let blobs: Blob[] = [];

const newSchema = (): string => {
  const name = `api_${randomBytes(4).toString("hex")}`;
  schemas.push(name);
  return name;
};

async function fixtureBlobs(): Promise<Blob[]> {
  const root = join(FIXTURE_STORE.root, FIXTURE_STORE.prefix ?? "", "files");
  const out: Blob[] = [];
  for (const dir of await readdir(root)) {
    for (const file of await readdir(join(root, dir))) {
      const dot = file.indexOf(".");
      const path = join(root, dir, file);
      out.push({ checksum: file.slice(0, dot), ext: file.slice(dot + 1), path, bytes: await readFile(path) });
    }
  }
  return out.sort((a, b) => a.checksum.localeCompare(b.checksum));
}

async function startArchive(orgSchema: string, blobStore = FIXTURE_STORE, logs: string[] = logLines): Promise<PreparedOrg> {
  await createTestArchiveOrg(db.pool, { project: ACME, orgSchema, asOf: AS_OF, blobStore });
  const prepared = await prepareUp(
    { db: db.url, orgSchema, project: ACME, quiet: true },
    { force: false, auth: { mode: "permissive" }, importMode: false, keyPrefixesFile: undefined, logger: { level: "warn", stream: { write: (l: string) => void logs.push(l) } } },
  );
  if (typeof prepared === "number") throw new Error(`prepareUp returned ${prepared}`);
  return prepared;
}

async function login(app: PreparedOrg["app"]): Promise<string> {
  const res = await app.inject({
    method: "POST",
    url: "/services/oauth2/token",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    payload: "grant_type=password&username=anyone%40example.invalid&password=whatever",
  });
  expect(res.statusCode, res.body).toBe(200);
  return json(res)["access_token"] as string;
}

const headers = () => ({ authorization: `Bearer ${token}`, "content-type": "application/json" });
const get = (url: string) => main.app.inject({ method: "GET", url, headers: headers() });
const post = (url: string, body: unknown) => main.app.inject({ method: "POST", url, headers: headers(), payload: JSON.stringify(body) });
const query = async (soql: string): Promise<Json[]> => {
  const res = await get(`${V}/query?q=${encodeURIComponent(soql)}`);
  expect(res.statusCode, res.body).toBe(200);
  return json(res)["records"] as Json[];
};

async function insertVersions(orgSchema: string, rows: { id: string; blob: Blob; doc: string | null; title: string }[]): Promise<void> {
  const cols = new Set(
    (await db.pool.query<{ column_name: string }>(`SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'contentversion'`, [orgSchema])).rows.map((r) => r.column_name),
  );
  for (const r of rows) {
    const row: Record<string, unknown> = { id: r.id, title: r.title, pathonclient: `${r.title}.${r.blob.ext}`, checksum: r.blob.checksum, fileextension: r.blob.ext, contentsize: r.blob.bytes.length, contentdocumentid: r.doc, isdeleted: false };
    if (cols.has("islatest")) row["islatest"] = true;
    await insertRows(db.pool, orgSchema, "contentversion", [row]);
  }
}

beforeAll(async () => {
  db = await openTestDb();
  blobs = await fixtureBlobs();
  const orgSchema = newSchema();
  main = await startArchive(orgSchema);
  token = await login(main.app);
  const p = db.pool;
  await insertRows(p, orgSchema, "organization", [{ id: "00D000000000001EAA", name: "Acme Backup", isdeleted: false }]);
  await insertRows(p, orgSchema, "user", [{ id: "005000000000001AAA", username: "pat.archive@example.invalid", lastname: "Archive", isdeleted: false }]);
  await insertRows(p, orgSchema, "account", [{ id: "001000000000001AAA", name: "Acme", total_budget__c: 1234.5, isdeleted: false }]);
  await insertRows(p, orgSchema, "project__c", [
    { id: "a02000000000001AAA", name: "Apollo", account__c: "001000000000001AAA", end_date__c: "2020-01-01", status__c: "In Progress", is_overdue__c: false, isdeleted: false },
  ]);
  await insertRows(p, orgSchema, "opportunity", [
    { id: "006000000000001AAA", name: "Small", amount: 10, weighted_amount__c: 1, isdeleted: false },
    { id: "006000000000002AAA", name: "Big", amount: 1000, weighted_amount__c: 7, isdeleted: false },
    { id: "006000000000003AAA", name: "Mid", amount: 100, weighted_amount__c: 3, isdeleted: false },
  ]);
  await insertRows(p, orgSchema, "milestone__c", [{ id: "a01000000000001AAA", name: "M1", project__c: "a02000000000001AAA", isdeleted: false }]);
  const docs = [...new Set(blobs.map((b) => b.checksum))];
  for (const [i, cs] of docs.entries()) await insertRows(p, orgSchema, "contentdocument", [{ id: `069000000000${String(i + 1).padStart(3, "0")}AAA`, title: cs, isdeleted: false }]);
  const versions = blobs.map((blob, i) => ({ id: `068000000000${String(i + 1).padStart(3, "0")}AAA`, blob, doc: `069000000000${String(i + 1).padStart(3, "0")}AAA`, title: `File ${i + 1}` }));
  // Two versions share one checksum (as "Price list" and "Price list copy"), and one has no document (D-10).
  const first = blobs[0];
  if (!first) throw new Error("fixture has no blobs");
  versions.push({ id: "068000000000900AAA", blob: first, doc: "069000000000001AAA", title: "Shared copy" });
  versions.push({ id: "068000000000901AAA", blob: first, doc: null, title: "Orphan version" });
  await insertVersions(orgSchema, versions);
});

afterAll(async () => {
  await main.app.close();
  await main.pool.end();
  for (const s of schemas) await dropTestArchiveOrg(db.pool, s);
  for (const d of tmpDirs) await rm(d, { recursive: true, force: true });
  await db.close();
});

describe("an archive org started through prepareUp", () => {
  it("an archive org logs in as the synthetic reader and shows only backup users", async () => {
    const id = await main.app.inject({ method: "GET", url: `/id/${main.organizationId}/${ARCHIVE_READER.userId}`, headers: { authorization: `Bearer ${token}` } });
    expect(id.statusCode, id.body).toBe(200);
    expect(json(id)["user_id"]).toBe(ARCHIVE_READER.userId);
    expect(ARCHIVE_READER.userId).toBe("005000000000000AAA");
    expect((await query("SELECT Id FROM User")).map((r) => r["Id"])).toEqual(["005000000000001AAA"]);
  });

  it("frozen formula and roll-up fields filter, sort and traverse parents", async () => {
    const ordered = await query("SELECT Id, Weighted_Amount__c FROM Opportunity WHERE Weighted_Amount__c > 1 ORDER BY Weighted_Amount__c DESC");
    expect(ordered.map((r) => r["Weighted_Amount__c"])).toEqual([7, 3]);
    const parent = await query("SELECT Id, Project__r.Is_Overdue__c FROM Milestone__c");
    expect(parent).toHaveLength(1);
    expect((parent[0]?.["Project__r"] as Json)["Is_Overdue__c"]).toBe(false);
    expect((await query("SELECT Id FROM Account WHERE Total_Budget__c = 1234.5")).map((r) => r["Id"])).toEqual(["001000000000001AAA"]);
    const all = await get(`${V}/queryAll?q=${encodeURIComponent("SELECT Id FROM Account")}`);
    expect(all.statusCode).toBe(200);
    const describe = json(await get(`${V}/sobjects/Opportunity/describe`));
    const field = (describe["fields"] as Json[]).find((f) => f["name"] === "Weighted_Amount__c");
    expect(field?.["calculated"]).toBe(true);
  });

  it("writes and Bulk ingest are refused, Bulk query works", async () => {
    const write = await post(`${V}/sobjects/Account`, { Name: "Nope" });
    expect(write.statusCode).toBe(403);
    expect(arr(write)[0]?.["errorCode"]).toBe("INSERT_UPDATE_DELETE_NOT_ALLOWED_DURING_MAINTENANCE");

    const ingest = await post(`${V}/jobs/ingest`, { object: "Account", operation: "insert", contentType: "CSV", lineEnding: "LF" });
    expect(ingest.statusCode).toBe(403);
    const jobs = await get(`${V}/jobs/ingest`);
    expect(jobs.statusCode).toBe(200);
    expect(json(jobs)["records"]).toEqual([]);

    const job = await post(`${V}/jobs/query`, { operation: "query", query: "SELECT Id, Name FROM Account" });
    expect(job.statusCode, job.body).toBe(200);
    expect(json(job)["state"]).toBe("JobComplete");
    const results = await get(`${V}/jobs/query/${String(json(job)["id"])}/results`);
    expect(results.statusCode).toBe(200);
    expect(results.body).toContain("001000000000001AAA");
  });

  it("VersionData streams from the filesystem store with MD5 equal to Checksum", async () => {
    expect(blobs.length).toBeGreaterThanOrEqual(4);
    const rows = await query("SELECT Id, Checksum, ContentSize, FileExtension, ContentDocumentId FROM ContentVersion");
    expect(rows).toHaveLength(blobs.length + 2);
    expect(rows.some((r) => r["ContentDocumentId"] === null)).toBe(true);
    for (const r of rows) {
      const res = await main.app.inject({ method: "GET", url: `${V}/sobjects/ContentVersion/${String(r["Id"])}/VersionData`, headers: { authorization: `Bearer ${token}` } });
      expect(res.statusCode, String(r["Id"])).toBe(200);
      const body = res.rawPayload;
      expect(res.headers["content-length"]).toBe(String(body.length));
      expect(md5(body)).toBe(r["Checksum"]);
      const blob = blobs.find((b) => b.checksum === r["Checksum"]);
      expect(body.equals(blob?.bytes ?? Buffer.alloc(0))).toBe(true);
    }
    expect(blobs.some((b) => b.ext === "png")).toBe(true);
  });

  it("a missing blob answers 404 with a blob-missing diagnostic", async () => {
    const orgSchema = schemas[0] ?? "";
    const id = "068000000000950AAA";
    const absent = md5(Buffer.from("no such blob"));
    await insertRows(db.pool, orgSchema, "contentversion", [{ id, title: "Gone", checksum: absent, fileextension: "txt", contentsize: 1, isdeleted: false }]);
    const res = await main.app.inject({ method: "GET", url: `${V}/sobjects/ContentVersion/${id}/VersionData`, headers: { authorization: `Bearer ${token}` } });
    expect(res.statusCode).toBe(404);
    expect(arr(res)[0]?.["errorCode"]).toBe("NOT_FOUND");
    expect(logLines.some((l) => l.includes(`blob-missing ContentVersion ${id}`))).toBe(true);
  });

  it("a blob whose bytes differ from Checksum is reported", async () => {
    const blob = blobs[0];
    if (!blob) throw new Error("fixture has no blobs");
    const root = await mkdtemp(join(tmpdir(), "orglet-blobs-"));
    tmpDirs.push(root);
    const prefix = "OrgId=X/Period=0";
    const dir = join(root, prefix, "files", blob.checksum.slice(0, 4));
    await mkdir(dir, { recursive: true });
    await copyFile(blob.path, join(dir, `${blob.checksum}.${blob.ext}`));
    await writeFile(join(dir, `${blob.checksum}.${blob.ext}`), "tampered bytes");
    expect((await stat(join(dir, `${blob.checksum}.${blob.ext}`))).size).toBe(14);

    const orgSchema = newSchema();
    const logs: string[] = [];
    const second = await startArchive(orgSchema, { kind: "fs", root, prefix }, logs);
    try {
      const id = "068000000000960AAA";
      await insertVersions(orgSchema, [{ id, blob, doc: null, title: "Tampered" }]);
      const t = await login(second.app);
      const res = await second.app.inject({ method: "GET", url: `${V}/sobjects/ContentVersion/${id}/VersionData`, headers: { authorization: `Bearer ${t}` } });
      expect(res.statusCode).toBe(200);
      expect(res.body).toBe("tampered bytes");
      expect(logs.some((l) => l.includes(`blob-checksum ContentVersion ${id}`))).toBe(true);
    } finally {
      await second.app.close();
      await second.pool.end();
    }
  });
});
