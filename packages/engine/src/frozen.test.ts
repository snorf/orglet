/** Phase 17 D-19: in an archive org formula and roll-up values are stored columns; nothing recomputes them. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { freezeSchema, loadOrgSchema, type OrgSchema } from "@orglet/metadata";
import { ARCHIVE_FALLBACK_ORG_ID, ARCHIVE_READER, dropKeyPrefixes, generateId, migrate, quote, reconcileKeyPrefixes, type Pool } from "@orglet/schema";
import { openTestDb, type TestDb } from "../../../test/db.js";
import { DmlEngine } from "./engine.js";
import { FormulaRegistry } from "./formulas.js";
import type { Session } from "./hooks.js";
import { runQuery } from "./query.js";
import { RollupRegistry } from "./rollups.js";

const ACME = fileURLToPath(new URL("../../../examples/acme/", import.meta.url));
const orgSchema = `test_${randomBytes(4).toString("hex")}`;
const s = quote(orgSchema);

let testDb: TestDb;
let pool: Pool;
let live: OrgSchema;
let frozen: OrgSchema;
let engine: DmlEngine;
let session: Session;
let accountId: string;
let projectId: string;
let oppId: string;

beforeAll(async () => {
  testDb = await openTestDb();
  pool = testDb.pool;
  const build = await loadOrgSchema({ projectDir: ACME });
  live = build.schema;
  frozen = freezeSchema(build).schema;
  await reconcileKeyPrefixes(pool, frozen, { orgSchema, mapping: { Project__c: "a0Z" } });
  await migrate(pool, frozen, { orgSchema, archive: true });
  accountId = generateId("001");
  projectId = generateId("a0Z");
  oppId = generateId("006");
  await pool.query(`INSERT INTO ${s}."account" ("id","name","total_budget__c","isdeleted") VALUES ($1,'Acme',1234.5,false)`, [accountId]);
  await pool.query(
    `INSERT INTO ${s}."project__c" ("id","name","account__c","status__c","end_date__c","budget__c","is_overdue__c","isdeleted") VALUES ($1,'P1',$2,'In Progress','2020-01-01',10,false,false)`,
    [projectId, accountId],
  );
  await pool.query(
    `INSERT INTO ${s}."opportunity" ("id","name","amount","probability","weighted_amount__c","isdeleted") VALUES ($1,'O1',1000,50,7,false)`,
    [oppId],
  );
  engine = new DmlEngine(pool, frozen, { orgSchema, mode: "archive" });
  session = { userId: ARCHIVE_READER.userId, profileId: ARCHIVE_READER.profileId, organizationId: ARCHIVE_FALLBACK_ORG_ID };
});

afterAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`);
  await dropKeyPrefixes(pool, orgSchema);
  await testDb.close();
});

const stored = async () => {
  const project = (await engine.retrieve(session, "Project__c", [projectId])).get(projectId);
  const opp = (await engine.retrieve(session, "Opportunity", [oppId])).get(oppId);
  const account = (await engine.retrieve(session, "Account", [accountId])).get(accountId);
  return { project, opp, account };
};

describe("frozen formula and roll-up values", () => {
  it("frozen formula values are returned as stored, not computed", async () => {
    const { project, opp, account } = await stored();
    expect(project?.Is_Overdue__c).toBe(false); // live would compute true: end date 2020, in progress
    expect(Number(opp?.Weighted_Amount__c)).toBe(7); // live would compute 500
    expect(Number(account?.Total_Budget__c)).toBe(1234.5); // live roll-up would be 10
  });

  it("frozen values are filterable and orderable through SOQL", async () => {
    const page = await runQuery(engine, session, "SELECT Id, Is_Overdue__c FROM Project__c WHERE Is_Overdue__c = false ORDER BY Name");
    expect(page.records.map((r) => [r.Id, r.Is_Overdue__c])).toEqual([[projectId, false]]);
  });

  it("frozen values stay when underlying rows change", async () => {
    await pool.query(`UPDATE ${s}."project__c" SET "end_date__c" = '2099-01-01', "budget__c" = 99`);
    const { project, account } = await stored();
    expect(project?.Is_Overdue__c).toBe(false);
    expect(Number(account?.Total_Budget__c)).toBe(1234.5);
    const page = await runQuery(engine, session, "SELECT Id, Is_Overdue__c FROM Project__c WHERE Is_Overdue__c = false");
    expect(page.records).toHaveLength(1);
  });

  it("the formula registry compiles no frozen formula", () => {
    const liveRegistry = new FormulaRegistry(live);
    const frozenRegistry = new FormulaRegistry(frozen);
    const names = (r: FormulaRegistry, obj: string) => r.formulaFields(live.getObject(obj)!).map((f) => f.field.name);
    expect(names(liveRegistry, "Opportunity")).toContain("Weighted_Amount__c");
    expect(names(frozenRegistry, "Opportunity")).toEqual([]);
    expect(names(frozenRegistry, "Project__c")).toEqual([]);
    expect(frozenRegistry.warnings.filter((w) => w.includes("Weighted_Amount__c") || w.includes("Is_Overdue__c"))).toEqual([]);
  });

  it("the roll-up registry maintains no frozen roll-up", () => {
    const liveField = live.getField("Account", "Total_Budget__c")!;
    const frozenField = frozen.getField("Account", "Total_Budget__c")!;
    expect(new RollupRegistry(live).binding(liveField)).toBeDefined();
    expect(new RollupRegistry(frozen).binding(frozenField)).toBeUndefined();
    expect(new RollupRegistry(frozen).all()).toEqual([]);
  });
});
