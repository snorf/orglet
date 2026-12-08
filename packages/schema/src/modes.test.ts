/** _orglet.org_mode (Phase 17 D-13): per-org mode row, live by default, read never creates the table. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { openPgliteDb, openTestDb, type TestDb } from "../../../test/db.js";
import { normalizeId } from "./ids.js";
import { ARCHIVE_FALLBACK_ORG_ID, ARCHIVE_READER, dropOrgMode, markArchiveLoaded, readOrgMode, setArchiveLoadState, setSourceOrgId, writeOrgMode } from "./modes.js";

let testDb: TestDb;
const orgs: string[] = [];
const freshOrg = () => {
  const s = `m_${randomBytes(4).toString("hex")}`;
  orgs.push(s);
  return s;
};

beforeAll(async () => {
  testDb = await openTestDb();
});

afterAll(async () => {
  await testDb.pool.query(`DELETE FROM "_orglet"."org_mode" WHERE org_schema = ANY($1)`, [orgs]);
  await testDb.close();
});

describe("org mode", () => {
  it("reads live without creating the table when none exists", async () => {
    // Dedicated instance: on a shared Postgres another test file may already have created the table.
    const fresh = await openPgliteDb();
    try {
      expect(await readOrgMode(fresh.pool, "x")).toEqual({ mode: "live" });
      expect(await dropOrgMode(fresh.pool, "x")).toBe(0);
      await markArchiveLoaded(fresh.pool, "x", "2026-03-01T12:00:00.000Z");
      const res = await fresh.pool.query<{ t: string | null }>(`SELECT to_regclass('_orglet.org_mode')::text AS t`);
      expect(res.rows[0]?.t).toBeNull();
    } finally {
      await fresh.close();
    }
  });

  it("round-trips mode, as-of, source and blob store", async () => {
    const org = freshOrg();
    const blobStore = { kind: "fs" as const, root: "/tmp/store", prefix: "OrgId=00D000000000001EAA/Period=0" };
    await writeOrgMode(testDb.pool, org, { mode: "archive", asOf: "2026-02-28T00:00:00.000Z", source: "acme fixture", blobStore });
    expect(await readOrgMode(testDb.pool, org)).toEqual({ mode: "archive", asOf: "2026-02-28T00:00:00.000+0000", source: "acme fixture", blobStore });
  });

  it("an_s3_blob_store_config_round_trips_without_credentials", async () => {
    const org = freshOrg();
    const blobStore = { kind: "s3" as const, bucket: "b", prefix: "p", endpoint: "http://127.0.0.1:9000" };
    await writeOrgMode(testDb.pool, org, { mode: "archive", blobStore });
    expect((await readOrgMode(testDb.pool, org)).blobStore).toEqual(blobStore);
    const tainted = { ...blobStore, secretAccessKey: "do-not-keep" };
    await testDb.pool.query(`UPDATE "_orglet"."org_mode" SET blob_store = $2 WHERE org_schema = $1`, [org, JSON.stringify(tainted)]);
    expect((await readOrgMode(testDb.pool, org)).blobStore).toEqual(blobStore);
  });

  it("keeps one row per org_schema and leaves other orgs live", async () => {
    const a = freshOrg();
    const b = freshOrg();
    await writeOrgMode(testDb.pool, a, { mode: "archive", source: "first" });
    await writeOrgMode(testDb.pool, a, { mode: "archive", source: "second" });
    const n = await testDb.pool.query<{ n: string }>(`SELECT count(*)::text AS n FROM "_orglet"."org_mode" WHERE org_schema = $1`, [a]);
    expect(n.rows[0]?.n).toBe("1");
    expect((await readOrgMode(testDb.pool, a)).source).toBe("second");
    expect(await readOrgMode(testDb.pool, b)).toEqual({ mode: "live" });
  });

  it("a loaded-at stamp appears only after markArchiveLoaded", async () => {
    const org = freshOrg();
    await writeOrgMode(testDb.pool, org, { mode: "archive" });
    expect((await readOrgMode(testDb.pool, org)).loadedAt).toBeUndefined();
    await markArchiveLoaded(testDb.pool, org, "2026-03-01T12:00:00.000Z");
    expect((await readOrgMode(testDb.pool, org)).loadedAt).toBe("2026-03-01T12:00:00.000+0000");
  });

  it("dropOrgMode removes only that org's row and reverts it to live", async () => {
    const a = freshOrg();
    const b = freshOrg();
    await writeOrgMode(testDb.pool, a, { mode: "archive" });
    await writeOrgMode(testDb.pool, b, { mode: "archive" });
    expect(await dropOrgMode(testDb.pool, a)).toBe(1);
    expect(await dropOrgMode(testDb.pool, a)).toBe(0);
    expect(await readOrgMode(testDb.pool, a)).toEqual({ mode: "live" });
    expect((await readOrgMode(testDb.pool, b)).mode).toBe("archive");
  });

  it("the database rejects a mode other than live or archive", async () => {
    await expect(testDb.pool.query(`INSERT INTO "_orglet"."org_mode" (org_schema, mode) VALUES ($1, 'bogus')`, [freshOrg()])).rejects.toThrow();
  });

  it("the synthetic reader and fallback org carry valid 18-character Ids of the right entity", () => {
    expect(normalizeId(ARCHIVE_READER.userId)).toBe(ARCHIVE_READER.userId);
    expect(normalizeId(ARCHIVE_READER.profileId)).toBe(ARCHIVE_READER.profileId);
    expect(normalizeId(ARCHIVE_FALLBACK_ORG_ID)).toBe(ARCHIVE_FALLBACK_ORG_ID);
    expect(ARCHIVE_READER.userId.startsWith("005")).toBe(true);
    expect(ARCHIVE_READER.profileId.startsWith("00e")).toBe(true);
    expect(ARCHIVE_FALLBACK_ORG_ID.startsWith("00D")).toBe(true);
  });
});

describe("archive load state", () => {
  it("the_load_state_round_trips_and_is_absent_for_a_never_loaded_archive", async () => {
    const a = freshOrg();
    const b = freshOrg();
    await writeOrgMode(testDb.pool, a, { mode: "archive" });
    await writeOrgMode(testDb.pool, b, { mode: "archive", loadState: "loading" });
    expect(await readOrgMode(testDb.pool, a)).toEqual({ mode: "archive" });
    expect((await readOrgMode(testDb.pool, b)).loadState).toBe("loading");
  });

  it("set_archive_load_state_moves_loading_to_failed", async () => {
    const org = freshOrg();
    await writeOrgMode(testDb.pool, org, { mode: "archive", loadState: "loading" });
    await setArchiveLoadState(testDb.pool, org, "failed");
    const mode = await readOrgMode(testDb.pool, org);
    expect(mode.loadState).toBe("failed");
    expect(mode.loadedAt).toBeUndefined();
  });

  it("mark_archive_loaded_sets_loaded_state_and_loaded_at", async () => {
    const org = freshOrg();
    await writeOrgMode(testDb.pool, org, { mode: "archive", loadState: "loading" });
    await markArchiveLoaded(testDb.pool, org, "2026-03-01T12:00:00.000Z");
    const mode = await readOrgMode(testDb.pool, org);
    expect(mode.loadState).toBe("loaded");
    expect(mode.loadedAt).toBe("2026-03-01T12:00:00.000+0000");
  });

  const PHASE_17_DDL = `CREATE TABLE "_orglet"."org_mode" (
    org_schema text PRIMARY KEY, mode text NOT NULL CHECK (mode IN ('live', 'archive')), as_of timestamptz, source text,
    loaded_at timestamptz, blob_store jsonb, created_at timestamptz NOT NULL DEFAULT now())`;
  const columnCount = async (db: TestDb) =>
    Number((await db.pool.query<{ n: string }>(`SELECT count(*)::text AS n FROM information_schema.columns WHERE table_schema = '_orglet' AND table_name = 'org_mode'`)).rows[0]?.n);

  it("a_phase_17_org_mode_table_without_load_state_still_reads", async () => {
    const old = await openPgliteDb();
    try {
      await old.pool.query(`CREATE SCHEMA "_orglet"`);
      await old.pool.query(PHASE_17_DDL);
      await old.pool.query(`INSERT INTO "_orglet"."org_mode" (org_schema, mode, source) VALUES ('legacy', 'archive', 'old')`);
      const before = await columnCount(old);
      expect(await readOrgMode(old.pool, "legacy")).toEqual({ mode: "archive", source: "old" });
      expect(await columnCount(old)).toBe(before);
    } finally {
      await old.close();
    }
  });

  it("write_org_mode_adds_the_column_to_a_phase_17_table", async () => {
    const old = await openPgliteDb();
    try {
      await old.pool.query(`CREATE SCHEMA "_orglet"`);
      await old.pool.query(PHASE_17_DDL);
      const before = await columnCount(old);
      await writeOrgMode(old.pool, "legacy", { mode: "archive", loadState: "loading" });
      // load_state (Phase 18) and source_org_id (Phase 19).
      expect(await columnCount(old)).toBe(before + 2);
      expect((await readOrgMode(old.pool, "legacy")).loadState).toBe("loading");
    } finally {
      await old.close();
    }
  });
});

describe("archive source org Id", () => {
  it("source_org_id_round_trips_and_is_absent_when_not_written", async () => {
    const a = freshOrg();
    const b = freshOrg();
    await writeOrgMode(testDb.pool, a, { mode: "archive", sourceOrgId: "00D000000000002EAA" });
    await writeOrgMode(testDb.pool, b, { mode: "archive" });
    expect(await readOrgMode(testDb.pool, a)).toEqual({ mode: "archive", sourceOrgId: "00D000000000002EAA" });
    expect(await readOrgMode(testDb.pool, b)).toEqual({ mode: "archive" });
  });

  it("a_phase_18_org_mode_table_without_source_org_id_still_reads", async () => {
    const old = await openPgliteDb();
    try {
      await old.pool.query(`CREATE SCHEMA "_orglet"`);
      await old.pool.query(`CREATE TABLE "_orglet"."org_mode" (
        org_schema text PRIMARY KEY, mode text NOT NULL CHECK (mode IN ('live', 'archive')), as_of timestamptz, source text,
        loaded_at timestamptz, blob_store jsonb, created_at timestamptz NOT NULL DEFAULT now(),
        load_state text CHECK (load_state IN ('loading', 'failed', 'loaded')))`);
      await old.pool.query(`INSERT INTO "_orglet"."org_mode" (org_schema, mode, source) VALUES ('legacy', 'archive', 'old')`);
      expect(await readOrgMode(old.pool, "legacy")).toEqual({ mode: "archive", source: "old" });
      await writeOrgMode(old.pool, "legacy", { mode: "archive", sourceOrgId: "00D000000000003EAA" });
      expect((await readOrgMode(old.pool, "legacy")).sourceOrgId).toBe("00D000000000003EAA");
    } finally {
      await old.close();
    }
  });

  it("set_source_org_id_fills_only_an_empty_value", async () => {
    const archive = freshOrg();
    const live = freshOrg();
    await writeOrgMode(testDb.pool, archive, { mode: "archive" });
    await writeOrgMode(testDb.pool, live, { mode: "live" });
    expect(await setSourceOrgId(testDb.pool, archive, "00D000000000004EAA")).toBe(1);
    expect((await readOrgMode(testDb.pool, archive)).sourceOrgId).toBe("00D000000000004EAA");
    expect(await setSourceOrgId(testDb.pool, archive, "00D000000000005EAA")).toBe(0);
    expect((await readOrgMode(testDb.pool, archive)).sourceOrgId).toBe("00D000000000004EAA");
    expect(await setSourceOrgId(testDb.pool, live, "00D000000000004EAA")).toBe(0);
  });
});
