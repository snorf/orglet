import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { OrgSchema } from "@orglet/metadata";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestArchiveOrg, dropTestArchiveOrg, insertRows } from "../../../test/archive.js";
import { openTestDb, type TestDb } from "../../../test/db.js";
import { danglingReferenceCensus } from "./census.js";

const ACME = fileURLToPath(new URL("../../../examples/acme/", import.meta.url));
const ACCOUNT = "001000000000001AAA";
const ABSENT = "001000000000999AAA";

describe("dangling reference census", () => {
  let db: TestDb;
  const schemas: string[] = [];
  const fresh = async (): Promise<{ orgSchema: string; schema: OrgSchema }> => {
    const orgSchema = `arch_${randomBytes(4).toString("hex")}`;
    schemas.push(orgSchema);
    const { build } = await createTestArchiveOrg(db.pool, { project: ACME, orgSchema });
    return { orgSchema, schema: build.schema };
  };
  const contactsFor = (accountIds: (string | null)[], deleted = false): Record<string, unknown>[] =>
    accountIds.map((accountid, i) => ({ id: `003000000000${String(i + 1).padStart(3, "0")}AAA`, accountid, isdeleted: deleted }));

  beforeAll(async () => {
    db = await openTestDb();
  });
  afterAll(async () => {
    for (const s of schemas) await dropTestArchiveOrg(db.pool, s);
    await db.close();
  });

  it("dangling_references_are_counted_per_object_and_field_and_never_nulled", async () => {
    const { orgSchema, schema } = await fresh();
    await insertRows(db.pool, orgSchema, "account", [{ id: ACCOUNT, isdeleted: false }]);
    await insertRows(db.pool, orgSchema, "contact", contactsFor([ACCOUNT, ABSENT, null]));

    const census = await danglingReferenceCensus(db.pool, schema, orgSchema);
    expect(census).toContainEqual({ object: "Contact", field: "AccountId", count: 1 });

    const after = await db.pool.query<{ accountid: string | null }>(`SELECT accountid FROM ${orgSchema}.contact ORDER BY id`);
    expect(after.rows.map((r) => r.accountid)).toEqual([ACCOUNT, ABSENT, null]);
  });

  it("a_soft_deleted_parent_is_not_dangling", async () => {
    const { orgSchema, schema } = await fresh();
    await insertRows(db.pool, orgSchema, "account", [{ id: ACCOUNT, isdeleted: true }]);
    await insertRows(db.pool, orgSchema, "contact", contactsFor([ACCOUNT]));

    const census = await danglingReferenceCensus(db.pool, schema, orgSchema);
    expect(census.find((c) => c.object === "Contact" && c.field === "AccountId")).toBeUndefined();
  });

  it("a_reference_whose_targets_are_all_unmodelled_counts_every_value", async () => {
    // Contact.AccountId stands in: the real acme schema models every lookup target, so Account is hidden from getObject here.
    const { orgSchema, schema } = await fresh();
    await insertRows(db.pool, orgSchema, "account", [{ id: ACCOUNT, isdeleted: false }]);
    await insertRows(db.pool, orgSchema, "contact", contactsFor([ACCOUNT, ABSENT, null]));
    const hidden = { list: () => schema.list(), getObject: (n: string) => (n.toLowerCase() === "account" ? undefined : schema.getObject(n)) } as unknown as OrgSchema;

    const census = await danglingReferenceCensus(db.pool, hidden, orgSchema);
    expect(census).toContainEqual({ object: "Contact", field: "AccountId", count: 2 });
  });

  it("the_census_lists_only_non_zero_counts_in_object_then_field_order", async () => {
    const { orgSchema, schema } = await fresh();
    await insertRows(db.pool, orgSchema, "account", [{ id: ACCOUNT, isdeleted: false }]);
    await insertRows(db.pool, orgSchema, "contact", contactsFor([ACCOUNT, ACCOUNT]));
    expect(await danglingReferenceCensus(db.pool, schema, orgSchema)).toEqual([]);

    await insertRows(db.pool, orgSchema, "opportunity", [{ id: "006000000000001AAA", accountid: ABSENT, isdeleted: false }]);
    await insertRows(db.pool, orgSchema, "contact", [{ id: "003000000000900AAA", accountid: ABSENT, isdeleted: false }]);
    const census = await danglingReferenceCensus(db.pool, schema, orgSchema);
    expect(census).toEqual([
      { object: "Contact", field: "AccountId", count: 1 },
      { object: "Opportunity", field: "AccountId", count: 1 },
    ]);
  });
});
