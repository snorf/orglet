import { beforeAll, describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { freezeSchema, loadOrgSchema, type OrgSchema } from "@orglet/metadata";
import { compileSoql, type CompiledQuery } from "./compile.js";

const ACME = fileURLToPath(new URL("../../../examples/acme/", import.meta.url));
const now = new Date("2026-09-25T10:00:00Z");
let live: OrgSchema;
let frozen: OrgSchema;

beforeAll(async () => {
  const build = await loadOrgSchema({ projectDir: ACME });
  live = build.schema;
  frozen = freezeSchema(build).schema;
});

const compileWith = (schema: OrgSchema, soql: string): CompiledQuery => compileSoql(soql, { schema, orgSchema: "org", now });
const flat = (q: CompiledQuery) => q.sql.replace(/\s+/g, " ");

describe("frozen formula and roll-up fields (archive)", () => {
  it("selects a frozen formula as an ordinary column, not a computed one", () => {
    const q = compileWith(frozen, "SELECT Id, Weighted_Amount__c FROM Opportunity");
    expect(flat(q)).toContain('"weighted_amount__c"');
    expect(q.shape.kind === "sobject" && q.shape.computed).toEqual([]);
    expect(q.shape.kind === "sobject" && q.shape.fields.map((f) => f.name)).toEqual(["Id", "Weighted_Amount__c"]);
  });

  it("filters and orders by a frozen formula", () => {
    const sql = flat(compileWith(frozen, "SELECT Id FROM Opportunity WHERE Weighted_Amount__c > 100 ORDER BY Weighted_Amount__c DESC"));
    expect(sql).toContain('"weighted_amount__c" >');
    expect(sql).toMatch(/ORDER BY .*"weighted_amount__c" DESC/);
  });

  it("groups and aggregates over a frozen formula", () => {
    const sql = flat(compileWith(frozen, "SELECT StageName, SUM(Weighted_Amount__c) total FROM Opportunity GROUP BY StageName"));
    expect(sql).toContain('sum(t0."weighted_amount__c")');
    expect(sql).toContain('"weighted_amount__c"');
  });

  it("selects a frozen formula through a parent relationship", () => {
    const q = compileWith(frozen, "SELECT Id, Project__r.Is_Overdue__c FROM Milestone__c");
    expect(flat(q)).toContain('"is_overdue__c"');
    const shape = q.shape.kind === "sobject" ? q.shape : undefined;
    expect(shape?.parents.get("Project__r")?.fields.map((f) => f.name)).toEqual(["Is_Overdue__c"]);
  });

  it("filters a frozen formula on its own object", () => {
    expect(flat(compileWith(frozen, "SELECT Id FROM Project__c WHERE Is_Overdue__c = true"))).toContain('"is_overdue__c"');
  });

  it("filters and orders by a frozen roll-up", () => {
    const sql = flat(compileWith(frozen, "SELECT Id FROM Account WHERE Total_Budget__c > 0 ORDER BY Total_Budget__c"));
    expect(sql).toContain('"total_budget__c" >');
    expect(sql).toContain("ORDER BY");
  });
});

describe("live formula fields stay computed", () => {
  it.each([
    ["WHERE", "SELECT Id FROM Opportunity WHERE Weighted_Amount__c > 100"],
    ["ORDER BY", "SELECT Id FROM Opportunity ORDER BY Weighted_Amount__c"],
    ["GROUP BY", "SELECT Weighted_Amount__c, COUNT(Id) FROM Opportunity GROUP BY Weighted_Amount__c"],
    ["parent-path select", "SELECT Id, Project__r.Is_Overdue__c FROM Milestone__c"],
  ])("refuses a formula in %s with UNSUPPORTED:soql-formula", (_label, soql) => {
    expect(() => compileWith(live, soql)).toThrow(/UNSUPPORTED:soql-formula/);
  });

  it("still selects a formula on its own object as computed", () => {
    const q = compileWith(live, "SELECT Id, Weighted_Amount__c FROM Opportunity");
    expect(q.shape.kind === "sobject" && q.shape.computed).toEqual(["Weighted_Amount__c"]);
  });
});
