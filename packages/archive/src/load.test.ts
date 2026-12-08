/** Archive load against examples/acme-archive: the index lives in its own pglite instance, the target is the ordinary test database. */
import { randomBytes } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DmlEngine, runQuery } from "@orglet/engine";
import { freezeSchema, loadOrgSchema, type OrgSchema } from "@orglet/metadata";
import {
  ARCHIVE_READER,
  appendErasures,
  columnName,
  dropOrgMode,
  ensureErasureLedger,
  isVirtual,
  normalizeId,
  quote,
  readOrgMode,
  reconcileKeyPrefixes,
  tableName,
  toCaseSafeId,
  withTransaction,
} from "@orglet/schema";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { dropLedgerRows, dropTestArchiveOrg } from "../../../test/archive.js";
import { openTestDb, usingPglite, type TestDb } from "../../../test/db.js";
import { FIXTURE_ORG_ID, FIXTURE_STORE_ROOT, openFixtureIndex } from "../../../test/heimdall.js";
import { randomOrgId } from "../../../test/ids.js";
import { parseBulkCsv, type BulkCsv } from "./csv.js";
import { epochSeconds } from "./keys.js";
import { loadArchive, type LoadOptions, type LoadReport } from "./load.js";
import { FsObjectStore, blobStoreConfigFor, type StoreLocation } from "./objectstore.js";
import { streamWinners, type IndexWinner } from "./select.js";

const ACME = fileURLToPath(new URL("../../../examples/acme/", import.meta.url));
const location: StoreLocation = { kind: "fs", root: FIXTURE_STORE_ROOT };

let target: TestDb;
let index: TestDb;
let store: FsObjectStore;
const schemas: string[] = [];
const freshSchema = (): string => {
  const s = `load_${randomBytes(4).toString("hex")}`;
  schemas.push(s);
  return s;
};

async function runLoad(orgSchema: string, extra: Partial<LoadOptions> = {}): Promise<LoadReport> {
  const build = await loadOrgSchema({ projectDir: ACME });
  return loadArchive(target.pool, build, { orgSchema, index: index.pool, store, location, ...extra });
}

async function frozen(): Promise<OrgSchema> {
  return freezeSchema(await loadOrgSchema({ projectDir: ACME })).schema;
}

async function baseTables(orgSchema: string): Promise<string[]> {
  const res = await target.pool.query<{ table_name: string }>(
    "SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_type = 'BASE TABLE' ORDER BY table_name",
    [orgSchema],
  );
  return res.rows.map((r) => r.table_name);
}

/** md5 of every table's rows in id order; __mdt tables by row count only (they are seeded, not loaded). */
async function tableHashes(orgSchema: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const t of await baseTables(orgSchema)) {
    const from = `${quote(orgSchema)}.${quote(t)}`;
    if (t.endsWith("__mdt")) {
      const r = await target.pool.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${from}`);
      out[t] = `count:${r.rows[0]?.n ?? "?"}`;
      continue;
    }
    const r = await target.pool.query<{ h: string }>(`SELECT md5(coalesce(string_agg(t::text, E'\\n' ORDER BY t.id), '')) AS h FROM ${from} t`);
    out[t] = r.rows[0]?.h ?? "";
  }
  return out;
}

async function resetOrg(orgSchema: string): Promise<void> {
  // What `orglet reset --confirm-archive-reset` does: drop the schema and the mode row, key prefixes are kept.
  await target.pool.query(`DROP SCHEMA ${quote(orgSchema)} CASCADE`);
  await dropOrgMode(target.pool, orgSchema);
}

beforeAll(async () => {
  target = await openTestDb();
  index = await openFixtureIndex();
  store = new FsObjectStore(FIXTURE_STORE_ROOT);
});

afterAll(async () => {
  for (const s of schemas) await dropTestArchiveOrg(target.pool, s);
  await index.close();
  await target.close();
});

describe("archive load of examples/acme-archive", () => {
  it("latest_version_of_every_record_is_loaded_with_ids_normalised_to_18", async () => {
    const S = freshSchema();
    const report = await runLoad(S);
    expect(report.abort).toBeNull();
    expect(report.state).toBe("loaded");
    expect(report.totals).toMatchObject({ loaded: 68, deleted: 3, skippedVersions: 20, ties: 0, rejected: 0, unmodelledRecords: 0 });

    const schema = await frozen();
    let compared = 0;
    const maxVersion = new Map<string, number>();
    const rows = await index.pool.query<{ object_name: string; k: string; v: number }>("SELECT object_name, left(id, 15) AS k, max(version) AS v FROM objects GROUP BY 1, 2");
    for (const r of rows.rows) maxVersion.set(`${r.object_name}|${r.k}`, Number(r.v));

    for (const o of report.objects) {
      const obj = schema.getObject(o.object);
      expect(obj).toBeDefined();
      if (!obj) continue;
      const from = `${quote(S)}.${quote(tableName(obj))}`;
      const n = await target.pool.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${from}`);
      expect(Number(n.rows[0]?.n)).toBe(o.loaded);
      for (const f of obj.fields.filter((x) => (x.type === "Id" || x.type === "Lookup" || x.type === "MasterDetail") && !isVirtual(x))) {
        const vals = await target.pool.query<{ v: string }>(`SELECT ${quote(columnName(f))} AS v FROM ${from} WHERE ${quote(columnName(f))} IS NOT NULL`);
        for (const { v } of vals.rows) {
          expect(v).toHaveLength(18);
          expect(normalizeId(v)).toBe(v);
        }
      }
      if (obj.fields.some((f) => f.name === "SystemModstamp")) {
        const stamps = await target.pool.query<{ k: string; s: string }>(`SELECT left("id", 15) AS k, floor(extract(epoch FROM "systemmodstamp"))::bigint::text AS s FROM ${from}`);
        for (const r of stamps.rows) {
          expect(Number(r.s)).toBe(maxVersion.get(`${o.object}|${r.k}`));
          compared += 1;
        }
      }
    }
    expect(compared).toBeGreaterThan(60);

    const mode = await readOrgMode(target.pool, S);
    expect(mode.loadState).toBe("loaded");
    expect(mode.loadedAt).toBeDefined();
    expect(mode.source).toBe("heimdall backup (fs store)");
    expect(mode.blobStore).toEqual(blobStoreConfigFor(location, FIXTURE_ORG_ID));

    expect(report.blobs?.missing).toBe(0);
    expect(report.blobs?.resolved).toBe(report.blobs?.references);
    expect(report.info.some((i) => i.area === "archive-backup-run-failed" && i.object === "ContentDocumentLink")).toBe(true);
    expect(report.info.some((i) => i.area === "archive-column-derived" && i.object === "Contact" && i.field === "Name")).toBe(true);
    expect(report.info.some((i) => i.area === "archive-column-derived" && i.object === "User" && i.field === "Name")).toBe(true);
    expect(report.diagnostics.filter((d) => d.area === "archive-column" || d.area === "archive-uncoercible")).toEqual([]);
  });

  it("load_reset_load_gives_identical_table_hashes", async () => {
    const S = freshSchema();
    expect((await runLoad(S)).state).toBe("loaded");
    const first = await tableHashes(S);
    expect(Object.keys(first).length).toBeGreaterThan(10);
    await resetOrg(S);
    expect((await runLoad(S)).state).toBe("loaded");
    expect(await tableHashes(S)).toEqual(first);
  });

  it("as_of_loads_latest_version_not_after_date_and_persists_it", async () => {
    // Every period-2601 version is on or before 2026-01-18 and every period-2602 version on or after 2026-02-03 (checked against the
    // fixture index), so the bare date 2026-01-31 separates the periods.
    const S = freshSchema();
    const report = await runLoad(S, { asOf: "2026-01-31" });
    const asOf = "2026-01-31T23:59:59.999+0000";
    expect(report.state).toBe("loaded");
    expect(report.asOf).toBe(asOf);
    expect((await readOrgMode(target.pool, S)).asOf).toBe(asOf);
    const bound = epochSeconds(asOf);

    const schema = await frozen();
    for (const o of report.objects) {
      const obj = schema.getObject(o.object);
      if (!obj) continue;
      const from = `${quote(S)}.${quote(tableName(obj))}`;
      if (obj.fields.some((f) => f.name === "SystemModstamp")) {
        const late = await target.pool.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${from} WHERE "systemmodstamp" > '2026-01-31T23:59:59.999Z'`);
        expect(Number(late.rows[0]?.n)).toBe(0);
      }
      const expected = await index.pool.query<{ n: string }>("SELECT count(DISTINCT left(id, 15))::text AS n FROM objects WHERE version <= $1 AND object_name = $2", [bound, o.object]);
      expect(o.loaded).toBe(Number(expected.rows[0]?.n));
    }
    const deleted = await index.pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM (SELECT DISTINCT ON (object_name, left(id, 15)) is_deleted FROM objects WHERE version <= $1
         ORDER BY object_name, left(id, 15), version DESC, is_deleted DESC) w WHERE is_deleted`,
      [bound],
    );
    expect(report.totals.deleted).toBe(Number(deleted.rows[0]?.n));
    expect(report.totals.loaded).toBeLessThan(68);
  });

  it("deleted_winner_row_is_invisible_to_query_and_visible_to_queryall", async () => {
    const S = freshSchema();
    expect((await runLoad(S)).state).toBe("loaded");
    const schema = await frozen();
    const contact = schema.getObject("Contact");
    expect(contact).toBeDefined();
    if (!contact) return;
    const del = await target.pool.query<{ id: string }>(`SELECT "id" FROM ${quote(S)}.${quote(tableName(contact))} WHERE "isdeleted" = true`);
    expect(del.rows).toHaveLength(1);
    const deletedId = del.rows[0]?.id ?? "";
    const engine = new DmlEngine(target.pool, schema, { orgSchema: S, mode: "archive" });
    const session = { userId: ARCHIVE_READER.userId, organizationId: FIXTURE_ORG_ID, profileId: ARCHIVE_READER.profileId };
    const ids = (page: Awaited<ReturnType<typeof runQuery>>): unknown[] => page.records.map((r) => r["Id"]);
    expect(ids(await runQuery(engine, session, "SELECT Id FROM Contact"))).not.toContain(deletedId);
    expect(ids(await runQuery(engine, session, "SELECT Id FROM Contact", { includeDeleted: true }))).toContain(deletedId);
  });

  it("the_org_is_in_the_loading_state_while_objects_load", async () => {
    const S = freshSchema();
    const seen: (string | undefined)[] = [];
    const loadedAts: (string | undefined)[] = [];
    const report = await runLoad(S, {
      onObject: async () => {
        const mode = await readOrgMode(target.pool, S);
        seen.push(mode.loadState);
        loadedAts.push(mode.loadedAt);
      },
    });
    expect(report.state).toBe("loaded");
    expect(seen.length).toBe(report.objects.length);
    expect(seen.every((s) => s === "loading")).toBe(true);
    expect(loadedAts.every((s) => s === undefined)).toBe(true);
  });

  it("copy_and_insert_sinks_load_identical_tables_from_the_fixture", async ({ skip }) => {
    skip(usingPglite, "Postgres-only: the copy sink is compared on a real Postgres server (research D3; plan 01 spike result in 18-01-SUMMARY)");
    const A = freshSchema();
    const B = freshSchema();
    const a = await runLoad(A, { sink: "copy" });
    const b = await runLoad(B, { sink: "insert" });
    expect(a.state).toBe("loaded");
    expect(b.state).toBe("loaded");
    expect(a.sink).toBe("copy");
    expect(b.sink).toBe("insert");
    expect(await tableHashes(A)).toEqual(await tableHashes(B));
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
// Aborts, refusals and adversarial values. Every case edits a private copy of the fixture store.
// ---------------------------------------------------------------------------------------------------------------------------------

function writeBulkCsv(header: readonly string[], rows: readonly (readonly string[])[]): string {
  const cell = (c: string): string => (/[,"\n]/.test(c) ? `"${c.replaceAll('"', '""')}"` : c);
  return [header, ...rows].map((r) => `${r.map(cell).join(",")}\n`).join("");
}

async function winnersOf(db: TestDb, object: string): Promise<IndexWinner[]> {
  const out: IndexWinner[] = [];
  for await (const w of streamWinners(db.pool, FIXTURE_ORG_ID, undefined)) if (w.objectName === object) out.push(w);
  return out;
}

async function pathOf(db: TestDb, csvId: number): Promise<string> {
  const r = await db.pool.query<{ s3path: string }>("SELECT s3path FROM csvfiles WHERE csv_id = $1", [csvId]);
  return r.rows[0]?.s3path ?? "";
}

/** Rows of a fixture CSV that are the winning version of a record, with their position in `rows`. */
function winnerRowIndexes(csv: BulkCsv, winners: IndexWinner[]): number[] {
  const id = csv.header.indexOf("Id");
  const ms = csv.header.indexOf("SystemModstamp");
  const byId = new Map(winners.map((w) => [w.id.slice(0, 15), w.version] as const));
  const out: number[] = [];
  csv.rows.forEach((r, i) => {
    const version = byId.get((r[id] ?? "").slice(0, 15));
    if (version !== undefined && epochSeconds(r[ms] ?? "") === version) out.push(i);
  });
  return out;
}

interface Candidate {
  csvId: number;
  key: string;
  winners: IndexWinner[];
  csv: BulkCsv;
}

/** Fixture CSVs of an object that hold at least one winner, most winners first. */
async function candidates(object: string): Promise<Candidate[]> {
  const byCsv = new Map<number, IndexWinner[]>();
  for (const w of await winnersOf(index, object)) {
    if (w.csvId === null) continue;
    byCsv.set(w.csvId, [...(byCsv.get(w.csvId) ?? []), w]);
  }
  const out: Candidate[] = [];
  for (const [csvId, winners] of byCsv) {
    const key = await pathOf(index, csvId);
    out.push({ csvId, key, winners, csv: parseBulkCsv(await readFile(join(FIXTURE_STORE_ROOT, key), "utf8")) });
  }
  return out.sort((a, b) => b.winners.length - a.winners.length || a.csvId - b.csvId);
}

describe("archive load aborts and refusals", () => {
  const dirs: string[] = [];

  async function copyOfStore(): Promise<{ dir: string; store: FsObjectStore; location: StoreLocation }> {
    const dir = await mkdtemp(join(tmpdir(), "orglet-load-"));
    dirs.push(dir);
    await cp(FIXTURE_STORE_ROOT, dir, { recursive: true });
    return { dir, store: new FsObjectStore(dir), location: { kind: "fs", root: dir } };
  }

  afterAll(async () => {
    for (const d of dirs) await rm(d, { recursive: true, force: true });
  });

  async function expectFailed(S: string, report: LoadReport): Promise<void> {
    expect(report.state).toBe("failed");
    expect(report.abort?.hint).toBe("reset");
    const mode = await readOrgMode(target.pool, S);
    expect(mode.loadState).toBe("failed");
    expect(mode.loadedAt).toBeUndefined();
  }

  it("a_csv_missing_from_the_store_aborts_and_leaves_the_org_failed", async () => {
    const S = freshSchema();
    const copy = await copyOfStore();
    const [pick] = await candidates("Contact");
    expect(pick).toBeDefined();
    if (!pick) return;
    await rm(join(copy.dir, pick.key));
    const report = await runLoad(S, copy);
    await expectFailed(S, report);
    expect(report.abort?.reason).toContain("Contact");
    expect(report.abort?.reason).toContain(pick.key);
  });

  it("a_truncated_csv_aborts_naming_object_and_key", async () => {
    const S = freshSchema();
    const copy = await copyOfStore();
    const [pick] = await candidates("Account");
    if (!pick) throw new Error("no Account CSV");
    const path = join(copy.dir, pick.key);
    const buf = await readFile(path);
    await writeFile(path, buf.subarray(0, buf.length - 1 - 5));
    const report = await runLoad(S, copy);
    await expectFailed(S, report);
    expect(report.abort?.reason).toContain("cannot be read to its end");
    expect(report.abort?.reason).toContain(pick.key);
  });

  it("a_record_the_index_promises_but_the_csv_lacks_aborts", async () => {
    const S = freshSchema();
    const copy = await copyOfStore();
    const [pick] = await candidates("Account");
    if (!pick) throw new Error("no Account CSV");
    const drop = winnerRowIndexes(pick.csv, pick.winners)[0];
    expect(drop).toBeDefined();
    await writeFile(join(copy.dir, pick.key), writeBulkCsv(pick.csv.header, pick.csv.rows.filter((_, i) => i !== drop)));
    const report = await runLoad(S, copy);
    await expectFailed(S, report);
    expect(report.abort?.reason).toContain("records the index lists are missing");
  });

  it("a_non_empty_target_is_refused_before_anything_is_written", async () => {
    const S = freshSchema();
    await target.pool.query(`CREATE SCHEMA ${quote(S)}`);
    await target.pool.query(`CREATE TABLE ${quote(S)}.keep_me (a int)`);
    const report = await runLoad(S);
    expect(report.state).toBe("refused");
    expect(report.abort?.hint).toBe("reset");
    expect((await readOrgMode(target.pool, S)).mode).toBe("live");
    expect(await baseTables(S)).toEqual(["keep_me"]);
  });

  it("a_key_prefix_conflict_aborts_before_any_table_or_row_exists", async () => {
    const S = freshSchema();
    const observed = await index.pool.query<{ p: string }>("SELECT DISTINCT left(id, 3) AS p FROM objects WHERE object_name = 'Project__c'");
    const other = observed.rows.some((r) => r.p === "a9Z") ? "a9Y" : "a9Z";
    await reconcileKeyPrefixes(target.pool, await frozen(), { orgSchema: S, mapping: { Project__c: other } });
    const report = await runLoad(S);
    expect(report.state).toBe("refused");
    expect(report.abort?.hint).toBe("key-prefix");
    expect(await baseTables(S)).toEqual([]);
    expect((await readOrgMode(target.pool, S)).mode).toBe("live");
  });

  it("an_index_with_two_org_ids_is_refused_without_org_id", async () => {
    const S = freshSchema();
    const two = await openFixtureIndex();
    try {
      await two.pool.query(`INSERT INTO objects (id, period, version, org_id, object_name, name) VALUES ('001000000000099AAA', 2601, 1, '00D000000000002EAA', 'Account', 'x')`);
      const report = await runLoad(S, { index: two.pool });
      expect(report.state).toBe("refused");
      expect(report.abort?.reason).toContain("2 org ids");
      expect(await baseTables(S)).toEqual([]);
    } finally {
      await two.close();
    }
  });

  it("values_the_schema_cannot_hold_are_counted_and_never_echoed", async () => {
    const S = freshSchema();
    const copy = await copyOfStore();
    const schema = await frozen();
    const contact = schema.getObject("Contact");
    const [pick] = await candidates("Contact");
    if (!pick || !contact) throw new Error("no Contact CSV");
    const rows = winnerRowIndexes(pick.csv, pick.winners);
    expect(rows.length).toBeGreaterThanOrEqual(3);
    const header = pick.csv.header;
    const dateCol = header.indexOf("Birthdate");
    const picklist = contact.fields.find((f) => f.type === "Picklist" && (f.picklist?.values.length ?? 0) > 0 && header.includes(f.name));
    expect(dateCol).toBeGreaterThanOrEqual(0);
    expect(picklist).toBeDefined();
    if (!picklist) return;
    const pickCol = header.indexOf(picklist.name);
    const idCol = header.indexOf("Id");
    const [dateRow, pickRow, idRow] = rows as [number, number, number];
    const edited = pick.csv.rows.map((r) => [...r, "SENTINEL-l3g"]);
    edited[dateRow]![dateCol] = "SENTINEL-d4t3";
    edited[pickRow]![pickCol] = "SENTINEL-p1ck";
    const badId = `${(edited[idRow]![idCol] ?? "").slice(0, 15)}x`;
    edited[idRow]![idCol] = badId;
    await writeFile(join(copy.dir, pick.key), writeBulkCsv([...header, "Legacy_Col__c"], edited));
    const dateRowId = pick.csv.rows[dateRow]![idCol] ?? "";
    const pickRowId = pick.csv.rows[pickRow]![idCol] ?? "";

    const report = await runLoad(S, copy);
    expect(report.state).toBe("loaded");
    expect(report.totals.loaded).toBe(67);
    expect(report.totals.rejected).toBe(1);

    const uncoercible = report.diagnostics.filter((d) => d.area === "archive-uncoercible" && d.object === "Contact" && d.field === "Birthdate");
    expect(uncoercible).toHaveLength(1);
    expect(uncoercible[0]?.message).toContain("1 cells");
    const column = report.diagnostics.filter((d) => d.area === "archive-column" && d.object === "Contact" && d.field === "Legacy_Col__c");
    expect(column).toHaveLength(1);
    expect(column[0]?.message).toContain(`${rows.length - 1} loaded rows`);
    const rejected = report.diagnostics.filter((d) => d.area === "archive-row-rejected" && d.object === "Contact");
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.message).toContain("1 rows");
    expect(report.info.some((i) => i.area === "archive-picklist-value" && i.object === "Contact" && i.field === picklist.name)).toBe(true);

    const from = `${quote(S)}.${quote(tableName(contact))}`;
    const dateStored = await target.pool.query<{ v: string | null }>(`SELECT ${quote(columnName(contact.fields.find((f) => f.name === "Birthdate")!))} AS v FROM ${from} WHERE "id" = $1`, [normalizeId(dateRowId)]);
    expect(dateStored.rows).toHaveLength(1);
    expect(dateStored.rows[0]?.v).toBeNull();
    const pickStored = await target.pool.query<{ v: string | null }>(`SELECT ${quote(columnName(picklist))} AS v FROM ${from} WHERE "id" = $1`, [normalizeId(pickRowId)]);
    expect(pickStored.rows[0]?.v).toBe("SENTINEL-p1ck");

    const json = JSON.stringify(report);
    expect(json).not.toContain("SENTINEL");
    const org = FIXTURE_ORG_ID.slice(0, 15);
    const ids = await index.pool.query<{ id: string }>("SELECT DISTINCT id FROM objects");
    for (const { id } of ids.rows) {
      if (id.slice(0, 15) === org) continue;
      for (const form of new Set([id, id.slice(0, 15), toCaseSafeId(id.slice(0, 15))])) expect(json).not.toContain(form);
    }
  });

  it("winner_without_csv_id_aborts_the_load_before_commit", async () => {
    const S = freshSchema();
    const broken = await openFixtureIndex();
    try {
      const [victim] = await winnersOf(broken, "Account");
      if (!victim) throw new Error("no Account winner");
      await broken.pool.query("UPDATE objects SET csv_id = NULL WHERE object_name = 'Account' AND id = $1 AND version = $2", [victim.id, victim.version]);
      const report = await runLoad(S, { index: broken.pool });
      await expectFailed(S, report);
      expect(report.abort?.reason).toContain("Account");
      expect(report.abort?.reason).toContain("1 records whose latest version has no CSV file in the index");
      expect(report.abort?.reason).not.toContain(victim.id.slice(0, 15));
      const n = await target.pool.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${quote(S)}.${quote(tableName((await frozen()).getObject("Account")!))}`);
      expect(Number(n.rows[0]?.n)).toBe(0);
    } finally {
      await broken.close();
    }
  });

  it("multiple_rows_for_a_winner_without_modstamp_abort_the_load", async () => {
    const S = freshSchema();
    const copy = await copyOfStore();
    const [pick] = await candidates("Contact");
    if (!pick) throw new Error("no Contact CSV");
    const ms = pick.csv.header.indexOf("SystemModstamp");
    const winnerRow = pick.csv.rows[winnerRowIndexes(pick.csv, pick.winners)[0]!]!;
    const strip = (r: readonly string[]): string[] => r.filter((_, i) => i !== ms);
    const rows = [...pick.csv.rows.map(strip), strip(winnerRow)];
    await writeFile(join(copy.dir, pick.key), writeBulkCsv(strip(pick.csv.header), rows));
    const report = await runLoad(S, copy);
    await expectFailed(S, report);
    expect(report.abort?.reason).toContain("Contact");
    expect(report.abort?.reason).toContain(pick.key);
    expect(report.abort?.reason).toContain("the version cannot be verified");
    const n = await target.pool.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${quote(S)}.${quote(tableName((await frozen()).getObject("Contact")!))}`);
    expect(Number(n.rows[0]?.n)).toBe(0);
    expect(report.info.some((i) => i.area === "archive-no-modstamp")).toBe(false);
  });

  it("a_csv_without_modstamp_holding_each_winner_once_still_loads", async () => {
    const S = freshSchema();
    const copy = await copyOfStore();
    const once = (await candidates("Contact")).filter((c) => {
      const id = c.csv.header.indexOf("Id");
      const ids = c.csv.rows.map((r) => (r[id] ?? "").slice(0, 15));
      return new Set(ids).size === ids.length;
    });
    const pick = once[0];
    expect(pick).toBeDefined();
    if (!pick) return;
    const ms = pick.csv.header.indexOf("SystemModstamp");
    const strip = (r: readonly string[]): string[] => r.filter((_, i) => i !== ms);
    await writeFile(join(copy.dir, pick.key), writeBulkCsv(strip(pick.csv.header), pick.csv.rows.map(strip)));
    const report = await runLoad(S, copy);
    expect(report.state).toBe("loaded");
    expect(report.totals.loaded).toBe(68);
    const noMs = report.info.filter((i) => i.area === "archive-no-modstamp");
    expect(noMs).toHaveLength(1);
    expect(noMs[0]?.object).toBe("Contact");
    expect(noMs[0]?.message).toContain(pick.key);
    expect(report.diagnostics.filter((d) => ["archive-column", "archive-uncoercible", "archive-row-rejected"].includes(d.area))).toEqual([]);
  });

  it("the_abort_report_carries_no_cell_value", async () => {
    const S = freshSchema();
    const copy = await copyOfStore();
    const [pick] = await candidates("Account");
    if (!pick) throw new Error("no Account CSV");
    const rows = pick.csv.rows.map((r) => [...r]);
    const last = rows[rows.length - 1]!;
    last[last.length - 1] = "SENTINEL-tr7";
    const text = writeBulkCsv(pick.csv.header, rows);
    // Cut inside the sentinel cell: drop the newline and the last four characters of the cell.
    await writeFile(join(copy.dir, pick.key), text.slice(0, text.length - 5));
    const report = await runLoad(S, copy);
    await expectFailed(S, report);
    expect(JSON.stringify(report)).not.toContain("SENTINEL");
  });
});

describe("erasure ledger", () => {
  // Never FIXTURE_ORG_ID: the ledger is cross-schema, and other describes and files load that org Id and assert exact counts.
  const LEDGER_ORG = randomOrgId();
  let ledgerIndex: TestDb;

  beforeAll(async () => {
    ledgerIndex = await openFixtureIndex({ orgId: LEDGER_ORG });
  });
  afterEach(async () => {
    await dropLedgerRows(target.pool, LEDGER_ORG);
  });
  afterAll(async () => {
    await ledgerIndex.close();
  });

  async function loadFrom(from: TestDb, orgSchema: string): Promise<LoadReport> {
    return runLoad(orgSchema, { index: from.pool });
  }

  async function ledger(org: string, ids: { recordId: string; objectName: string }[]): Promise<void> {
    await withTransaction(target.pool, async (c) => {
      await ensureErasureLedger(c);
      await appendErasures(c, { sourceOrgId: org, reason: "T-1", operator: "test", orgSchema: "n/a" }, ids);
    });
  }

  async function countRows(orgSchema: string, objectName: string): Promise<number> {
    const obj = (await frozen()).getObject(objectName);
    if (!obj) throw new Error(`no ${objectName}`);
    const r = await target.pool.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${quote(orgSchema)}.${quote(tableName(obj))}`);
    return Number(r.rows[0]?.n);
  }

  it("the_loader_records_the_source_org_id_on_the_mode_row", async () => {
    const S = freshSchema();
    expect((await loadFrom(ledgerIndex, S)).state).toBe("loaded");
    expect((await readOrgMode(target.pool, S)).sourceOrgId).toBe(LEDGER_ORG);
  });

  it("ledgered_records_are_skipped_on_load_and_never_written", async () => {
    const B = freshSchema();
    const baseline = await loadFrom(ledgerIndex, B);
    expect(baseline.state).toBe("loaded");
    const contact = (await frozen()).getObject("Contact");
    if (!contact) throw new Error("no Contact");
    const picked = await target.pool.query<{ id: string }>(`SELECT id FROM ${quote(B)}.${quote(tableName(contact))} WHERE isdeleted = false ORDER BY id LIMIT 2`);
    const ids = picked.rows.map((r) => r.id);
    expect(ids).toHaveLength(2);
    await ledger(LEDGER_ORG, ids.map((recordId) => ({ recordId, objectName: "Contact" })));

    const S = freshSchema();
    const report = await loadFrom(ledgerIndex, S);
    expect(report.state).toBe("loaded");
    const left = await target.pool.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${quote(S)}.${quote(tableName(contact))} WHERE id = ANY($1)`, [ids]);
    expect(Number(left.rows[0]?.n)).toBe(0);
    expect(report.ledgerSkipped).toEqual([{ object: "Contact", count: 2 }]);
    expect(report.totals.ledgerSkipped).toBe(2);
    expect(report.totals.loaded).toBe(baseline.totals.loaded - 2);
    const infos = report.info.filter((i) => i.area === "archive-ledger-skipped");
    expect(infos).toHaveLength(1);
    expect(infos[0]?.object).toBe("Contact");
    expect(report.diagnostics.some((d) => d.area === "archive-ledger-skipped")).toBe(false);
    expect(report.warnings.length).toBe(baseline.warnings.length);
  });

  it("a_fifteen_character_index_id_is_skipped_by_an_eighteen_character_ledger_row", async () => {
    const ORG2 = randomOrgId();
    const second = await openFixtureIndex({ orgId: ORG2 });
    try {
      const baseline = await loadFrom(second, freshSchema());
      const baseCount = baseline.objects.find((o) => o.object === "Opportunity")?.loaded ?? 0;
      const pick = await second.pool.query<{ id: string }>("SELECT DISTINCT id FROM objects WHERE object_name = 'Opportunity' ORDER BY id LIMIT 1");
      const x = pick.rows[0]?.id;
      if (x === undefined) throw new Error("no Opportunity in the index");
      await second.pool.query("UPDATE objects SET id = left(id, 15) WHERE id = $1", [x]);
      await ledger(ORG2, [{ recordId: toCaseSafeId(x.slice(0, 15)), objectName: "Opportunity" }]);

      const S = freshSchema();
      const report = await loadFrom(second, S);
      expect(report.state).toBe("loaded");
      expect(await countRows(S, "Opportunity")).toBe(baseCount - 1);
      expect(report.ledgerSkipped).toEqual([{ object: "Opportunity", count: 1 }]);
    } finally {
      await second.close();
      await dropLedgerRows(target.pool, ORG2);
    }
  });

  it("an_object_whose_every_record_is_ledgered_loads_no_rows_and_reports_the_skip", async () => {
    const ids = await ledgerIndex.pool.query<{ id: string }>("SELECT DISTINCT id FROM objects WHERE object_name = 'UpsertTable__c'");
    const distinct = new Set(ids.rows.map((r) => r.id.slice(0, 15)));
    expect(distinct.size).toBeGreaterThan(0);
    await ledger(LEDGER_ORG, ids.rows.map((r) => ({ recordId: normalizeId(r.id), objectName: "UpsertTable__c" })));

    const S = freshSchema();
    const report = await loadFrom(ledgerIndex, S);
    expect(report.state).toBe("loaded");
    expect(await countRows(S, "UpsertTable__c")).toBe(0);
    expect(report.ledgerSkipped).toContainEqual({ object: "UpsertTable__c", count: distinct.size });
  });

  it("ledger_rows_of_another_source_org_are_ignored", async () => {
    const OTHER = randomOrgId();
    try {
      const B = freshSchema();
      const baseline = await loadFrom(ledgerIndex, B);
      const contact = (await frozen()).getObject("Contact");
      if (!contact) throw new Error("no Contact");
      const picked = await target.pool.query<{ id: string }>(`SELECT id FROM ${quote(B)}.${quote(tableName(contact))} ORDER BY id LIMIT 1`);
      const id = picked.rows[0]?.id;
      if (id === undefined) throw new Error("no Contact row");
      await ledger(OTHER, [{ recordId: id, objectName: "Contact" }]);

      const S = freshSchema();
      const report = await loadFrom(ledgerIndex, S);
      expect(report.ledgerSkipped).toEqual([]);
      expect(report.totals.loaded).toBe(baseline.totals.loaded);
      expect(await countRows(S, "Contact")).toBe(await countRows(B, "Contact"));
    } finally {
      await dropLedgerRows(target.pool, OTHER);
    }
  });
});
