import type { FieldDef, FieldType } from "@orglet/metadata";
import { describe, expect, it } from "vitest";
import { archiveCoerce, isCalendarDate, type CoerceIssue } from "./coerce.js";

function field(type: FieldType, extra: Partial<FieldDef> = {}): FieldDef {
  return { name: "F__c", label: "F", type, nillable: true, ...extra } as FieldDef;
}
const picklist = (...v: string[]) => ({ restricted: true, sorted: false, values: v.map((value) => ({ value, label: value, default: false, active: true })) });

type Row = [string, FieldDef, string, string | null, CoerceIssue | undefined];
const rows: Row[] = [
  ["empty text", field("Text"), "", null, undefined],
  ["empty date", field("Date"), "", null, undefined],
  ["empty number", field("Number"), "", null, undefined],
  ["datetime utc", field("DateTime"), "2026-01-31T02:00:00.000+0000", "2026-01-31T02:00:00.000+0000", undefined],
  ["datetime +0100", field("DateTime"), "2026-01-31T03:00:00.000+0100", "2026-01-31T02:00:00.000+0000", undefined],
  ["datetime -0500", field("DateTime"), "2026-01-30T21:00:00.000-0500", "2026-01-31T02:00:00.000+0000", undefined],
  ["datetime Z", field("DateTime"), "2026-01-31T02:00:00Z", "2026-01-31T02:00:00.000+0000", undefined],
  ["datetime impossible day", field("DateTime"), "2026-02-31T10:00:00.000+0000", null, "uncoercible"],
  ["datetime word", field("DateTime"), "yesterday", null, "uncoercible"],
  ["date ok", field("Date"), "2026-02-28", "2026-02-28", undefined],
  ["date feb 31", field("Date"), "2026-02-31", null, "uncoercible"],
  ["date month 13", field("Date"), "2026-13-01", null, "uncoercible"],
  ["date leap day", field("Date"), "2024-02-29", "2024-02-29", undefined],
  ["time ok", field("Time"), "13:45:00.000Z", "13:45:00.000Z", undefined],
  ["time hour 25", field("Time"), "25:00:00.000Z", null, "uncoercible"],
  ["checkbox true", field("Checkbox"), "true", "true", undefined],
  ["checkbox false", field("Checkbox"), "false", "false", undefined],
  ["checkbox True", field("Checkbox"), "True", "true", undefined],
  ["checkbox yes", field("Checkbox"), "yes", null, "uncoercible"],
  ["number precise", field("Number"), "4999.123456789012345678", "4999.123456789012345678", undefined],
  ["number exponent", field("Currency"), "1.0E3", "1.0E3", undefined],
  ["number negative", field("Percent"), "-0.5", "-0.5", undefined],
  ["number junk", field("Number"), "12abc", null, "uncoercible"],
  ["number NaN", field("Number"), "NaN", null, "uncoercible"],
  ["number Infinity", field("Number"), "Infinity", null, "uncoercible"],
  ["id 15", field("Id"), "001000000000001", "001000000000001AAA", undefined],
  ["id short junk", field("Lookup"), "001BAD", null, "uncoercible"],
  ["id 18 wrong checksum", field("Lookup"), "001000000000001ZZZ", null, "uncoercible"],
  ["text NUL", field("Text"), "a\u0000b", null, "uncoercible"],
  ["text too long", field("Text", { length: 5 }), "abcdefgh", "abcdefgh", "length"],
  ["picklist outside set", field("Picklist", { picklist: picklist("A", "B") }), "C", "C", "picklist"],
  ["picklist inside set", field("Picklist", { picklist: picklist("A", "B") }), "A", "A", undefined],
  ["multiselect outside set", field("MultiselectPicklist", { picklist: picklist("A", "B") }), "A;C", "A;C", "picklist"],
  ["empty required", field("Text", { nillable: false }), "", null, "required"],
];

describe("archiveCoerce", () => {
  it.each(rows)("bulk_csv_cells_coerce_to_archive_values_or_null_with_a_count: %s", (_name, f, cell, value, issue) => {
    const got = archiveCoerce(f, cell);
    expect(got.value).toBe(value);
    expect(got.issue).toBe(issue);
  });

  it("an_18_character_id_is_kept_in_canonical_form", () => {
    expect(archiveCoerce(field("Id"), "001000000000001AAA").value).toBe("001000000000001AAA");
  });

  it.each(["Date", "Number", "Checkbox", "Id"] as const)("coerce_results_never_contain_the_raw_cell_when_the_cell_is_rejected: %s", (type) => {
    const got = archiveCoerce(field(type), "SENTINEL-7f3c");
    expect(got.issue).toBe("uncoercible");
    expect(JSON.stringify(got)).not.toContain("SENTINEL");
  });

  it("calendar_dates_are_never_rolled_over", () => {
    expect(isCalendarDate("2026-02-31")).toBe(false);
    expect(isCalendarDate("2026-13-01")).toBe(false);
    expect(isCalendarDate("2023-02-29")).toBe(false);
    expect(isCalendarDate("2024-02-29")).toBe(true);
  });
});
