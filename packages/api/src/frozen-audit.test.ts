/**
 * The durable guard for Phase 17 D-19 (PITFALLS P9): every place that branches on a formula must decide
 * live-computed versus frozen-stored. A new site must be classified in ALLOWED or this test fails.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { freezeSchema, loadOrgSchema, type OrgSchema } from "@orglet/metadata";
import { describeField } from "./describe.js";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const ACME = join(ROOT, "examples/acme/");
const SITE = /formula [!=]== undefined|isVirtual\(/;

const ALLOWED: Record<string, { count: number; reason: string }> = {
  "packages/api/src/describe.ts": { count: 1, reason: "D-07: describe reports metadata truth (calculated) regardless of mode" },
  "packages/engine/src/engine.ts": { count: 1, reason: "write path (required-field check); unreachable in archive, the engine refuses first" },
  "packages/engine/src/coerce.ts": { count: 2, reason: "write path; unreachable in archive" },
  "packages/engine/src/rollups.ts": { count: 1, reason: "child input of a non-frozen roll-up; frozen roll-ups are skipped" },
  "packages/engine/src/formulas.ts": { count: 1, reason: "defaults: no formula field has a default value" },
  "packages/engine/src/store.ts": { count: 1, reason: "isVirtual is frozen-aware" },
  "packages/schema/src/columns.ts": { count: 3, reason: "isVirtual definition and its column planners" },
  "packages/schema/src/rollup.ts": { count: 2, reason: "live roll-up SQL/backfill; migrate archive never reaches it" },
};

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return sources(p);
    return e.name.endsWith(".ts") && !e.name.endsWith(".test.ts") ? [p] : [];
  });
}

function measure(): Map<string, number> {
  const counts = new Map<string, number>();
  for (const pkg of ["engine", "soql", "schema", "api"]) {
    for (const file of sources(join(ROOT, "packages", pkg, "src"))) {
      const n = readFileSync(file, "utf8").split("\n").filter((l) => SITE.test(l)).length;
      if (n > 0) counts.set(relative(ROOT, file), n);
    }
  }
  return counts;
}

describe("formula site audit", () => {
  it("every formula / isVirtual branch is classified live-computed or frozen-stored", () => {
    const counts = measure();
    for (const [file, n] of counts) {
      const allowed = ALLOWED[file]?.count ?? 0;
      expect(n, `${file}: ${n} formula/isVirtual site(s), allow-list says ${allowed}; classify the new site (live-computed vs frozen-stored) and update ALLOWED`).toBe(allowed);
    }
    for (const [file, { count }] of Object.entries(ALLOWED)) {
      expect(counts.get(file) ?? 0, `${file}: allow-list says ${count} site(s) but source has ${counts.get(file) ?? 0}; the entry is stale`).toBe(count);
    }
  });

  it("the soql package branches only through isComputed", () => {
    expect([...measure().keys()].filter((f) => f.startsWith("packages/soql/"))).toEqual([]);
  });
});

describe("describe of frozen fields (D-07)", () => {
  let live: OrgSchema;
  let frozen: OrgSchema;
  beforeAll(async () => {
    const build = await loadOrgSchema({ projectDir: ACME });
    live = build.schema;
    frozen = freezeSchema(build).schema;
  });

  it.each([
    ["Opportunity", "Weighted_Amount__c"],
    ["Account", "Total_Budget__c"],
  ])("describe still reports %s.%s as calculated with the original formula, unchanged by the mode", (object, field) => {
    const d = (schema: OrgSchema) => describeField(schema, schema.getObject(object)!, schema.getField(object, field)!) as Record<string, unknown>;
    const f = d(frozen);
    const l = d(live);
    expect(f["calculated"]).toBe(true);
    expect(f["calculatedFormula"]).toBe(l["calculatedFormula"]);
    expect(f["filterable"]).toBe(l["filterable"]);
    expect(f["sortable"]).toBe(l["sortable"]);
  });
});
