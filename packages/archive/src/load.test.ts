/** Archive load against examples/acme-archive: the index lives in its own pglite instance, the target is the ordinary test database. */
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { DmlEngine, runQuery } from "@orglet/engine";
import { freezeSchema, loadOrgSchema, type OrgSchema } from "@orglet/metadata";
import { ARCHIVE_READER, columnName, dropOrgMode, isVirtual, normalizeId, quote, readOrgMode, tableName } from "@orglet/schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dropTestArchiveOrg } from "../../../test/archive.js";
import { openTestDb, usingPglite, type TestDb } from "../../../test/db.js";
import { FIXTURE_ORG_ID, FIXTURE_STORE_ROOT, openFixtureIndex } from "../../../test/heimdall.js";
import { epochSeconds } from "./keys.js";
import { loadArchive, type LoadOptions, type LoadReport } from "./load.js";
import { FsObjectStore, blobStoreConfigFor, type StoreLocation } from "./objectstore.js";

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
