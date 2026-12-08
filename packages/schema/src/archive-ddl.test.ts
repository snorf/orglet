/** Archive DDL (Phase 17 D-08..D-14): constraint-free tables, stored frozen columns, additive-only migrate with no backfill. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { freezeSchema, loadOrgSchema, type OrgSchema } from "@orglet/metadata";
import { openTestDb, type TestDb } from "../../../test/db.js";
import { archiveColumnFor, archiveSqlTypeFor, quote } from "./columns.js";
import { planSchema, planTable } from "./ddl.js";
import { migrate } from "./migrate.js";

const ACME = fileURLToPath(new URL("../../../examples/acme/", import.meta.url));

describe("archive planner", () => {
  let live: OrgSchema;
  let frozen: OrgSchema;
  beforeAll(async () => {
    const build = await loadOrgSchema({ projectDir: ACME });
    live = build.schema;
    frozen = freezeSchema(build).schema;
  });

  const col = (schema: OrgSchema, object: string, name: string) => {
    const obj = schema.getObject(object);
    if (!obj) throw new Error(`no ${object}`);
    return planTable(schema, obj, { archive: true }).columns.find((c) => c.name === name);
  };

  it("archive tables carry no foreign key, unique index, sequence or NOT NULL", () => {
    for (const plan of planSchema(frozen, { archive: true })) {
      expect(plan.foreignKeys, plan.table).toEqual([]);
      expect(plan.sequences, plan.table).toEqual([]);
      expect(plan.indexes.filter((i) => i.unique), plan.table).toEqual([]);
      expect(plan.columns.filter((c) => c.notNull || c.default !== undefined), plan.table).toEqual([]);
      for (const c of plan.columns) expect(c.sqlType, `${plan.table}.${c.name}`).not.toMatch(/[()]/);
    }
    const account = planSchema(frozen, { archive: true }).find((p) => p.table === "account");
    expect(account?.indexes.map((i) => i.name)).toContain("ix_account_ownerid");
  });

  it("frozen formulas get a column typed from the return type", () => {
    expect(col(frozen, "Opportunity", "weighted_amount__c")?.sqlType).toBe("numeric");
    expect(col(frozen, "Project__c", "is_overdue__c")?.sqlType).toBe("boolean");
    expect(col(frozen, "Account", "total_budget__c")?.sqlType).toBe("numeric");
    expect(col(live, "Opportunity", "weighted_amount__c")).toBeUndefined();
  });

  it("ContentVersion.ContentDocumentId is nullable in archive DDL", () => {
    expect(col(frozen, "ContentVersion", "contentdocumentid")?.notNull).toBe(false);
    const liveCv = planTable(live, live.getObject("ContentVersion")!);
    expect(liveCv.columns.find((c) => c.name === "contentdocumentid")?.notNull).toBe(true);
  });

  it("references and Ids are text, never fixed-width", () => {
    const fields = frozen.getObject("Opportunity")!.fields;
    const ref = fields.find((f) => f.type === "Lookup")!;
    expect(archiveSqlTypeFor(ref)).toBe("text");
    expect(archiveColumnFor(ref)?.notNull).toBe(false);
  });

  it("live planning is unchanged by the option's existence", () => {
    expect(planSchema(live, {})).toEqual(planSchema(live));
  });
});

describe("archive migrate", () => {
  let testDb: TestDb;
  let frozen: OrgSchema;
  const schemas: string[] = [];
  const fresh = () => {
    const s = `a_${randomBytes(4).toString("hex")}`;
    schemas.push(s);
    return s;
  };
  const t = (s: string, table: string) => `${quote(s)}.${quote(table)}`;

  beforeAll(async () => {
    testDb = await openTestDb();
    frozen = freezeSchema(await loadOrgSchema({ projectDir: ACME })).schema;
  });
  afterAll(async () => {
    for (const s of schemas) await testDb.pool.query(`DROP SCHEMA IF EXISTS ${quote(s)} CASCADE`);
    await testDb.close();
  });

  it("creates constraint-free tables with unconstrained frozen columns", async () => {
    const s = fresh();
    await migrate(testDb.pool, frozen, { orgSchema: s, archive: true });
    const cons = await testDb.pool.query<{ contype: string }>(
      `SELECT c.contype FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace WHERE n.nspname = $1 AND c.contype IN ('f','u')`,
      [s],
    );
    expect(cons.rows).toEqual([]);
    const notNull = await testDb.pool.query<{ table_name: string; column_name: string }>(
      `SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = $1 AND is_nullable = 'NO' AND column_name <> 'id'`,
      [s],
    );
    expect(notNull.rows).toEqual([]);
    const types = await testDb.pool.query<{ column_name: string; data_type: string; numeric_precision: number | null; table_name: string }>(
      `SELECT table_name, column_name, data_type, numeric_precision FROM information_schema.columns WHERE table_schema = $1 AND ((table_name = 'opportunity' AND column_name = 'weighted_amount__c') OR (table_name = 'user' AND column_name = 'username'))`,
      [s],
    );
    expect(types.rows).toContainEqual({ table_name: "opportunity", column_name: "weighted_amount__c", data_type: "numeric", numeric_precision: null });
    expect(types.rows.find((r) => r.column_name === "username")?.data_type).toBe("text");
  });

  it("a second archive migrate changes nothing and reports no drop or narrow", async () => {
    const s = fresh();
    await migrate(testDb.pool, frozen, { orgSchema: s, archive: true });
    const second = await migrate(testDb.pool, frozen, { orgSchema: s, archive: true });
    expect(second.statements.filter((x) => /^(CREATE (UNIQUE )?(TABLE|INDEX|SEQUENCE)|ALTER TABLE|DROP)/.test(x))).toEqual([]);
    expect(second.warnings).toEqual([]);
  });

  it("force never drops or narrows in an archive org", async () => {
    const s = fresh();
    await migrate(testDb.pool, frozen, { orgSchema: s, archive: true });
    await testDb.pool.query(`INSERT INTO ${t(s, "account")} ("id", "name") VALUES ('001000000000001AAA', 'Kept')`);
    await testDb.pool.query(`ALTER TABLE ${t(s, "account")} ADD COLUMN legacy__c text`);
    await testDb.pool.query(`ALTER TABLE ${t(s, "account")} ALTER COLUMN "name" TYPE varchar(10)`);
    const r = await migrate(testDb.pool, frozen, { orgSchema: s, archive: true, force: true });
    expect(r.statements.filter((x) => /DROP|ALTER COLUMN/.test(x))).toEqual([]);
    expect(r.diagnostics.map((d) => d.area)).toEqual(["archive-schema-kept", "archive-schema-kept"]);
    expect(r.warnings.some((w) => w.includes("account.legacy__c"))).toBe(true);
    expect(r.warnings.some((w) => w.includes("account.name"))).toBe(true);
    const cols = await testDb.pool.query<{ column_name: string; character_maximum_length: number | null }>(
      `SELECT column_name, character_maximum_length FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'account' AND column_name IN ('legacy__c','name')`,
      [s],
    );
    expect(cols.rows.find((c) => c.column_name === "name")?.character_maximum_length).toBe(10);
    expect(cols.rows.map((c) => c.column_name).sort()).toEqual(["legacy__c", "name"]);
    const n = await testDb.pool.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${t(s, "account")}`);
    expect(n.rows[0]?.n).toBe("1");
  });

  it("a roll-up column added to an archive is not backfilled", async () => {
    const s = fresh();
    await migrate(testDb.pool, frozen, { orgSchema: s, archive: true });
    await testDb.pool.query(`INSERT INTO ${t(s, "account")} ("id", "name") VALUES ('001000000000001AAA', 'A')`);
    await testDb.pool.query(`ALTER TABLE ${t(s, "account")} DROP COLUMN total_budget__c`);
    const r = await migrate(testDb.pool, frozen, { orgSchema: s, archive: true });
    expect(r.statements.some((x) => /^ALTER TABLE .* ADD COLUMN "total_budget__c"/.test(x))).toBe(true);
    expect(r.statements.some((x) => /^UPDATE/.test(x))).toBe(false);
    expect(r.pendingBackfills).toEqual([]);
    const v = await testDb.pool.query<{ total_budget__c: string | null }>(`SELECT total_budget__c FROM ${t(s, "account")}`);
    expect(v.rows.map((x) => x.total_budget__c)).toEqual([null]);
  });
});
