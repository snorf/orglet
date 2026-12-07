/** Pins the text of `orglet archive erase` output and that summary mode carries counts only. */
import { describe, expect, it } from "vitest";
import { ERASE_NOTICES, type EraseReport } from "@orglet/archive";
import { formatEraseReport, formatEraseSummary, summariseEraseReport } from "./erase-report.js";

const report = (over: Partial<EraseReport> = {}): EraseReport => ({
  version: 1,
  state: "erased",
  cascade: true,
  objects: [
    { object: "Account", named: 1, cascaded: 0, erased: 1, notPresent: 0, ledgered: 1, alreadyLedgered: 0 },
    { object: "Project__c", named: 0, cascaded: 2, erased: 2, notPresent: 0, ledgered: 2, alreadyLedgered: 0 },
  ],
  blockingChildren: [],
  references: [{ object: "Contact", field: "AccountId", count: 3 }],
  bulkJobsPurged: 1,
  duplicates: 1,
  notices: [ERASE_NOTICES.derived, ERASE_NOTICES.references],
  totals: { named: 1, cascaded: 2, erased: 3, notPresent: 0, ledgered: 3, alreadyLedgered: 0, references: 3 },
  abort: null,
  ...over,
});

describe("archive erase report", () => {
  it("the_default_report_lists_counts_per_object_field_and_notice", () => {
    expect(formatEraseReport(report())).toEqual([
      "  Account  named 1, cascaded 0, erased 1, not in the org 0, ledgered 1, already ledgered 0",
      "  Project__c  named 0, cascaded 2, erased 2, not in the org 0, ledgered 2, already ledgered 0",
      "  references kept: Contact.AccountId 3",
      "bulk: removed 1 job(s) of this org",
      "input: 1 duplicate Id(s) ignored",
      `note: ${ERASE_NOTICES.derived}`,
      `note: ${ERASE_NOTICES.references}`,
      "archive erase: erased - 3 records erased, 3 ledgered (0 already)",
    ]);
  });

  it("a_refused_plan_lists_the_blocking_detail_records", () => {
    const lines = formatEraseReport(report({ state: "refused", blockingChildren: [{ object: "Project__c", count: 2 }] }));
    expect(lines).toContain("  detail records: Project__c 2");
    expect(lines.at(-1)).toBe("archive erase: refused - nothing erased");
  });

  it("a_dry_run_verdict_says_would", () => {
    expect(formatEraseReport(report({ state: "planned" })).at(-1)).toBe("archive erase: dry run - 3 records would be erased, 3 would be ledgered (0 already)");
  });

  it("the_summary_has_totals_but_no_object_or_field_names", () => {
    const summary = summariseEraseReport(report());
    expect(Object.keys(summary).sort()).toEqual(["bulkJobsPurged", "cascade", "duplicates", "notices", "state", "totals", "version"]);
    const text = formatEraseSummary(summary);
    expect(text[0]).toBe("totals: named 1, cascaded 2, erased 3, not in the org 0, ledgered 3, already ledgered 0, references kept 3");
    for (const out of [text.join("\n"), JSON.stringify(summary)]) {
      for (const name of ["Account", "Project__c", "Contact", "AccountId"]) expect(out).not.toContain(name);
    }
  });
});
