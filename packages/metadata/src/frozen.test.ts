/** Frozen storage for archive orgs (Phase 17 D-19): freezeSchema marks formula and roll-up fields, isComputed/isVirtual follow. */
import { describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { isVirtual } from "@orglet/schema";
import { freezeSchema, isComputed, loadOrgSchema } from "./index.js";

const ACME = fileURLToPath(new URL("../../../examples/acme/", import.meta.url));

describe("freezeSchema", () => {
  it("freezes every formula and roll-up field and nothing else", async () => {
    const frozen = freezeSchema(await loadOrgSchema({ projectDir: ACME }));
    for (const [o, f] of [["Opportunity", "Weighted_Amount__c"], ["Project__c", "Is_Overdue__c"], ["Account", "Total_Budget__c"], ["Project__c", "Milestone_Count__c"]] as const) {
      expect(frozen.schema.getField(o, f)?.frozen, `${o}.${f}`).toBe(true);
    }
    for (const obj of frozen.schema.list()) {
      for (const field of obj.fields) {
        if (field.formula === undefined && field.rollup === undefined) expect("frozen" in field).toBe(false);
        else expect(field.frozen).toBe(true);
      }
    }
  });

  it("keeps formula and rollup definitions so describe still says calculated", async () => {
    const live = await loadOrgSchema({ projectDir: ACME });
    const frozen = freezeSchema(live);
    expect(frozen.schema.getField("Opportunity", "Weighted_Amount__c")?.formula).toBe(live.schema.getField("Opportunity", "Weighted_Amount__c")?.formula);
    expect(frozen.schema.getField("Account", "Total_Budget__c")?.rollup).toEqual(live.schema.getField("Account", "Total_Budget__c")?.rollup);
  });

  it("does not mutate the input schema or later live loads", async () => {
    const live = await loadOrgSchema({ projectDir: ACME });
    freezeSchema(live);
    expect(live.schema.getField("Opportunity", "Weighted_Amount__c")?.frozen).toBeUndefined();
    const again = await loadOrgSchema({ projectDir: ACME });
    expect(again.schema.list().some((o) => o.fields.some((f) => f.frozen !== undefined))).toBe(false);
  });

  it("keeps warnings, diagnostics, info and custom metadata of the input build", async () => {
    const live = await loadOrgSchema({ projectDir: ACME });
    const frozen = freezeSchema(live);
    expect(frozen.warnings).toBe(live.warnings);
    expect(frozen.diagnostics).toBe(live.diagnostics);
    expect(frozen.info).toBe(live.info);
    expect(frozen.customMetadata).toBe(live.customMetadata);
  });

  it("a frozen formula field has a column, a live one does not", async () => {
    const live = await loadOrgSchema({ projectDir: ACME });
    const frozen = freezeSchema(live);
    const lf = live.schema.getField("Opportunity", "Weighted_Amount__c");
    const ff = frozen.schema.getField("Opportunity", "Weighted_Amount__c");
    if (!lf || !ff) throw new Error("fixture field missing");
    expect(isComputed(lf)).toBe(true);
    expect(isVirtual(lf)).toBe(true);
    expect(isComputed(ff)).toBe(false);
    expect(isVirtual(ff)).toBe(false);
  });

  it("compound fields stay virtual when frozen", async () => {
    const frozen = freezeSchema(await loadOrgSchema({ projectDir: ACME }));
    const compound = frozen.schema.getField("Account", "BillingAddress") ?? frozen.schema.getField("Account", "Name");
    if (!compound) throw new Error("fixture field missing");
    expect(isVirtual(compound)).toBe(true);
  });
});
