/** _orglet.erasure_ledger (Phase 19 ERASE-02): value-free, append-only, keyed by the first 15 characters of the source org Id. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomBytes, randomInt } from "node:crypto";
import { openPgliteDb, openTestDb, type TestDb } from "../../../test/db.js";
import { withTransaction } from "./db.js";
import { appendErasures, countErasures, ensureErasureLedger, ledgerKey, readErasedIdSet } from "./erasures.js";
import { toCaseSafeId } from "./ids.js";
import { writeOrgMode } from "./modes.js";

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const randomId = (prefix: string, len: number): string => {
  let s = prefix;
  while (s.length < len) s += BASE62.charAt(randomInt(62));
  return toCaseSafeId(s);
};
const orgIds: string[] = [];
const freshOrgId = () => {
  const id = randomId("00D", 15);
  orgIds.push(ledgerKey(id));
  return id;
};
const orgSchemas: string[] = [];
const freshSchema = () => {
  const s = `e_${randomBytes(4).toString("hex")}`;
  orgSchemas.push(s);
  return s;
};
const contactId = () => randomId("003", 15);

let testDb: TestDb;
const META = (sourceOrgId: string, orgSchema = "x") => ({ sourceOrgId, reason: "TICKET-1", operator: "op", orgSchema });
const append = (sourceOrgId: string, records: { recordId: string; objectName: string }[]) =>
  withTransaction(testDb.pool, async (client) => {
    await ensureErasureLedger(client);
    return appendErasures(client, META(sourceOrgId), records);
  });
const rowCount = async (sourceOrgId: string) =>
  Number((await testDb.pool.query<{ n: string }>(`SELECT count(*)::text AS n FROM "_orglet"."erasure_ledger" WHERE source_org_id = $1`, [ledgerKey(sourceOrgId)])).rows[0]?.n);

beforeAll(async () => {
  testDb = await openTestDb();
});

afterAll(async () => {
  await testDb.pool.query(`DELETE FROM "_orglet"."erasure_ledger" WHERE source_org_id = ANY($1)`, [orgIds]);
  await testDb.pool.query(`DELETE FROM "_orglet"."org_mode" WHERE org_schema = ANY($1)`, [orgSchemas]);
  await testDb.close();
});

describe("erasure ledger", () => {
  it("readers_never_create_the_ledger_table", async () => {
    // Dedicated instance: on a shared Postgres another test file may already have created the table.
    const fresh = await openPgliteDb();
    try {
      expect(await readErasedIdSet(fresh.pool, freshOrgId())).toEqual(new Set());
      expect(await countErasures(fresh.pool, "x")).toBeNull();
      const res = await fresh.pool.query<{ t: string | null }>(`SELECT to_regclass('_orglet.erasure_ledger')::text AS t`);
      expect(res.rows[0]?.t).toBeNull();
    } finally {
      await fresh.close();
    }
  });

  it("append_is_idempotent_per_source_org_and_record", async () => {
    const org = freshOrgId();
    const c1 = { recordId: contactId(), objectName: "Contact" };
    const c2 = { recordId: contactId(), objectName: "Contact" };
    const a1 = { recordId: randomId("001", 15), objectName: "Account" };
    expect(await append(org, [c1, c2])).toEqual(new Map([["Contact", 2]]));
    expect(await append(org, [c1, c2, a1])).toEqual(new Map([["Account", 1]]));
    expect(await rowCount(org)).toBe(3);
  });

  it("the_ledger_key_is_the_first_15_characters_of_the_org_id", async () => {
    const org = freshOrgId();
    expect(org).toHaveLength(18);
    const records = [{ recordId: contactId(), objectName: "Contact" }];
    await append(org, records);
    expect(await readErasedIdSet(testDb.pool, org.slice(0, 15))).toEqual(new Set(records.map((r) => r.recordId.slice(0, 15))));
    const keys = await testDb.pool.query<{ n: number }>(`SELECT length(source_org_id) AS n FROM "_orglet"."erasure_ledger" WHERE source_org_id = $1`, [org.slice(0, 15)]);
    expect(keys.rows.map((r) => Number(r.n))).toEqual([15]);
  });

  it("a_ledger_row_for_one_org_id_is_invisible_to_another", async () => {
    const a = freshOrgId();
    const b = freshOrgId();
    await append(a, [{ recordId: contactId(), objectName: "Contact" }]);
    expect((await readErasedIdSet(testDb.pool, a)).size).toBe(1);
    expect((await readErasedIdSet(testDb.pool, b)).size).toBe(0);
  });

  it("the_ledger_has_no_column_for_record_values", async () => {
    await append(freshOrgId(), []);
    const cols = await testDb.pool.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_schema = '_orglet' AND table_name = 'erasure_ledger' ORDER BY ordinal_position`,
    );
    expect(cols.rows.map((r) => r.column_name)).toEqual(["source_org_id", "record_id", "object_name", "erased_at", "reason", "operator", "org_schema"]);
  });

  it("append_refuses_a_record_id_that_is_not_canonical", async () => {
    const short = contactId();
    expect(short).toHaveLength(18);
    const id15 = short.slice(0, 15);
    let message = "";
    try {
      await append(freshOrgId(), [{ recordId: id15, objectName: "Contact" }]);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).not.toBe("");
    expect(message).not.toContain(id15);
  });

  it("count_erasures_is_null_without_a_recorded_source_org_and_counts_rows_with_one", async () => {
    const org = freshOrgId();
    const noOrg = freshSchema();
    const live = freshSchema();
    const archive = freshSchema();
    await writeOrgMode(testDb.pool, noOrg, { mode: "archive" });
    await writeOrgMode(testDb.pool, live, { mode: "live", sourceOrgId: org });
    await writeOrgMode(testDb.pool, archive, { mode: "archive", sourceOrgId: org });
    await append(org, [
      { recordId: contactId(), objectName: "Contact" },
      { recordId: contactId(), objectName: "Contact" },
    ]);
    expect(await countErasures(testDb.pool, noOrg)).toBeNull();
    expect(await countErasures(testDb.pool, live)).toBeNull();
    expect(await countErasures(testDb.pool, archive)).toBe(2);
  });
});
