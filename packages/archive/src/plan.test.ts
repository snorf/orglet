import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { freezeSchema, loadOrgSchema, type SObjectDef } from "@orglet/metadata";
import { beforeAll, describe, expect, it } from "vitest";
import { planCsvColumns } from "./plan.js";

const ACME = fileURLToPath(new URL("../../../examples/acme/", import.meta.url));
const STORE = fileURLToPath(new URL("../../../examples/acme-archive/store/", import.meta.url));

let objects: ReadonlyMap<string, SObjectDef>;

const obj = (name: string): SObjectDef => {
  const o = objects.get(name.toLowerCase());
  if (!o) throw new Error(`no ${name}`);
  return o;
};

async function csvFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await csvFiles(p)));
    else if (e.name.endsWith(".csv") && !p.includes("/files/")) out.push(p); // files/ holds blob bodies, not object exports
  }
  return out;
}

beforeAll(async () => {
  const build = freezeSchema(await loadOrgSchema({ projectDir: ACME }));
  objects = build.schema.objects;
});

describe("planCsvColumns", () => {
  it("fixture_headers_match_every_column_except_the_derived_name", async () => {
    const files = await csvFiles(STORE);
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const text = await readFile(file, "utf8");
      const first = text.split("\n")[0] ?? "";
      const header = first.replace(/\r$/, "").split(",").map((h) => h.replace(/^"|"$/g, ""));
      const folder = file.split("/").at(-2) ?? "";
      const name = folder.replace(/_deleted$/, "");
      const plan = planCsvColumns(obj(name), header);
      expect(plan.lacking, file).toEqual([]);
      expect(plan.duplicates, file).toEqual([]);
      expect(plan.derived, file).toEqual(name === "Contact" || name === "User" ? ["Name"] : []);
    }
  });

  it("csv_columns_the_retrieve_lacks_are_classified_lacking", () => {
    const plan = planCsvColumns(obj("Contact"), ["Id", "Legacy_Col__c", "LastName"]);
    expect(plan.lacking).toEqual(["Legacy_Col__c"]);
    expect(plan.columns.filter((c) => c.index >= 0).map((c) => c.field.name)).toEqual(["Id", "LastName"]);
  });

  it("headers_match_fields_case_insensitively_in_any_order", () => {
    const plan = planCsvColumns(obj("Contact"), ["lastname", "ID", "SystemModstamp"]);
    expect(plan.idIndex).toBe(1);
    expect(plan.modstampIndex).toBe(2);
    expect(plan.columns.filter((c) => c.index >= 0).map((c) => c.index)).toEqual([0, 1, 2]);
    expect(plan.columns[0]?.field.name).toBe("LastName");
  });

  it("a_repeated_header_is_written_once_and_the_repeat_is_classified_duplicate", () => {
    const plan = planCsvColumns(obj("Contact"), ["Id", "LastName", "LastName"]);
    expect(plan.duplicates).toEqual(["LastName"]);
    expect(plan.columns.filter((c) => c.field.name === "LastName")).toHaveLength(1);
  });

  it("a_header_without_id_has_id_index_minus_one", () => {
    expect(planCsvColumns(obj("Contact"), ["LastName"]).idIndex).toBe(-1);
  });

  it("is_deleted_is_always_written_and_marked_supplied_when_the_csv_lacks_it", () => {
    const plan = planCsvColumns(obj("Contact"), ["Id", "LastName"]);
    expect(plan.isDeletedColumn).toBeDefined();
    const col = plan.columns[plan.isDeletedColumn ?? -1];
    expect(col?.field.name).toBe("IsDeleted");
    expect(col?.index).toBe(-1);
  });

  it("blob_and_compound_fields_are_derived_not_written", () => {
    const plan = planCsvColumns(obj("ContentVersion"), ["Id", "VersionData"]);
    expect(plan.derived).toEqual(["VersionData"]);
    expect(plan.columns.some((c) => c.field.name === "VersionData")).toBe(false);
  });
});
