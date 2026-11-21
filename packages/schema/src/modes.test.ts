/** _orglet.org_mode (Phase 17 D-13): per-org mode row, live by default, read never creates the table. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { openPgliteDb, openTestDb, type TestDb } from "../../../test/db.js";
import { normalizeId } from "./ids.js";
import { ARCHIVE_FALLBACK_ORG_ID, ARCHIVE_READER, dropOrgMode, markArchiveLoaded, readOrgMode, writeOrgMode } from "./modes.js";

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
