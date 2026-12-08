/** Pins the text of `orglet archive load` output and that summary mode carries counts only. */
import { describe, expect, it } from "vitest";
import type { LoadReport } from "@orglet/archive";
import { formatLoadReport, formatLoadSummary, summariseLoadReport } from "./load-report.js";

const report = (over: Partial<LoadReport> = {}): LoadReport => ({
  version: 1,
  state: "loaded",
  asOf: null,
  sink: "insert",
  objects: [
    { object: "Contact", csvFiles: 2, loaded: 7, deleted: 1, skippedVersions: 3, ties: 0, rejected: 0, dangling: 2 },
    { object: "Widget__c", csvFiles: 1, loaded: 5, deleted: 0, skippedVersions: 0, ties: 1, rejected: 1, dangling: 0 },
  ],
  ledgerSkipped: [],
  totals: { objects: 2, loaded: 12, deleted: 1, skippedVersions: 3, ties: 1, rejected: 1, dangling: 2, unmodelledRecords: 0, ledgerSkipped: 0 },
  blobs: { references: 4, resolved: 3, missing: 1, invalidKey: 0, distinctBlobs: 3, distinctMissing: 1 },
  diagnostics: [
    { area: "archive-uncoercible", object: "Contact", field: "Birthdate", message: "Contact.Birthdate: 1 cells" },
    { area: "archive-dangling-reference", object: "Contact", field: "AccountId", message: "Contact.AccountId: 2 references" },
    { area: "archive-uncoercible", object: "Widget__c", field: "Size__c", message: "Widget__c.Size__c: 4 cells" },
  ],
  warnings: [],
  info: [{ severity: "info", area: "archive-picklist-value", object: "Contact", field: "Level__c", message: "Contact.Level__c: 2 values outside the picklist kept" }],
  abort: null,
  ...over,
});

describe("archive load report", () => {
  it("the_default_report_lists_every_object_with_its_counts", () => {
    const lines = formatLoadReport(report());
    expect(lines).toEqual([
      "  Contact  loaded 7 (deleted 1), versions skipped 3, ties 0, rejected 0, dangling 2",
      "  Widget__c  loaded 5 (deleted 0), versions skipped 0, ties 1, rejected 1, dangling 0",
      "blobs: 4 file references, 3 resolved, 1 missing (3 distinct blobs)",
      "info: Contact.Level__c: 2 values outside the picklist kept",
      "archive load: loaded - 12 records in 2 objects",
    ]);
    expect(formatLoadReport(report({ asOf: "2026-01-31T23:59:59.999+0000" })).at(-1)).toBe("archive load: loaded - 12 records in 2 objects as of 2026-01-31T23:59:59.999+0000");
  });

  it("the_summary_has_totals_and_area_counts_but_no_names", () => {
    const r = report();
    const summary = summariseLoadReport(r);
    expect(Object.keys(summary).sort()).toEqual(["areas", "asOf", "blobs", "sink", "state", "totals", "version"]);
    const text = formatLoadSummary(summary).join("\n") + JSON.stringify(summary);
    for (const o of r.objects) expect(text).not.toContain(o.object);
    for (const d of [...r.diagnostics, ...r.info]) expect(text).not.toContain(d.field ?? "\u0000");
    expect(formatLoadSummary(summary)).toContain("  archive-dangling-reference warning 1");
  });

  it("area_counts_count_diagnostics_and_info_separately", () => {
    const r = report({ info: [...report().info, { severity: "info", area: "archive-uncoercible", message: "x" }] });
    expect(summariseLoadReport(r).areas).toEqual([
      { area: "archive-dangling-reference", severity: "warning", count: 1 },
      { area: "archive-picklist-value", severity: "info", count: 1 },
      { area: "archive-uncoercible", severity: "info", count: 1 },
      { area: "archive-uncoercible", severity: "warning", count: 2 },
    ]);
  });

  it("the_summary_totals_line_counts_records_skipped_by_the_ledger", () => {
    const base = report();
    const r = report({ totals: { ...base.totals, ledgerSkipped: 4 } });
    expect(formatLoadSummary(summariseLoadReport(r))[0]).toBe("totals: loaded 12 (deleted 1), versions skipped 3, ties 1, rejected 1, dangling 2, erased-skipped 4");
  });

  it("the_summary_never_names_an_object_skipped_by_the_ledger", () => {
    const base = report();
    const r = report({
      ledgerSkipped: [{ object: "Secret__c", count: 2 }],
      info: [...base.info, { severity: "info", area: "archive-ledger-skipped", object: "Secret__c", message: "Secret__c: 2 records in the backup not loaded; the erasure ledger lists them" }],
    });
    const summary = summariseLoadReport(r);
    expect(formatLoadSummary(summary).join("\n") + JSON.stringify(summary)).not.toContain("Secret__c");
    expect(summary.areas).toContainEqual({ area: "archive-ledger-skipped", severity: "info", count: 1 });
  });
});
