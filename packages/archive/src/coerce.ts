/**
 * Lenient coercion of Bulk 2.0 CSV cells for archive loads (Phase 18 D-11, D-12, D-18): a cell that is not its column's type
 * becomes NULL and is counted, values that only breach metadata are kept and reported; the strict engine coercer stays untouched.
 */
import { normalizeDatetime } from "@orglet/engine";
import type { FieldDef } from "@orglet/metadata";
import { normalizeId } from "@orglet/schema";

/** uncoercible: stored as NULL (D-11, UNSUPPORTED:archive-uncoercible). picklist/length/required: stored as read, info only (D-12). */
export type CoerceIssue = "uncoercible" | "picklist" | "length" | "required";
export interface ArchiveCoerced {
  value: string | null;
  issue?: CoerceIssue;
}

const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;
const NUMBER_RE = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;
const TIME_RE = /^(\d{2}):(\d{2})(:(\d{2})(\.\d{1,3})?)?Z?$/;
const DT_TIME_RE = /^\d{4}-\d{2}-\d{2}T(\d{2}):(\d{2})(?::(\d{2}))?/;

/** YYYY-MM-DD naming a real calendar day; Date.parse would roll 2026-02-31 into March. */
export function isCalendarDate(ymd: string): boolean {
  if (!YMD_RE.test(ymd)) return false;
  const y = Number(ymd.slice(0, 4));
  const m = Number(ymd.slice(5, 7));
  const d = Number(ymd.slice(8, 10));
  const t = new Date(Date.UTC(y, m - 1, d));
  // setUTCFullYear semantics: years 0-99 map to 1900+ in the constructor, so compare via the round trip on a fixed-year date.
  t.setUTCFullYear(y);
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}

const bad: ArchiveCoerced = { value: null, issue: "uncoercible" };
const clockOk = (h: number, mi: number, s: number): boolean => h < 24 && mi < 60 && s < 60;

export function archiveCoerce(field: FieldDef, cell: string): ArchiveCoerced {
  if (cell === "") {
    return field.nillable === false && field.type !== "Checkbox" ? { value: null, issue: "required" } : { value: null };
  }
  switch (field.type) {
    case "Id":
    case "Lookup":
    case "MasterDetail": {
      const id = normalizeId(cell);
      return id === undefined ? bad : { value: id };
    }
    case "Checkbox":
      return /^(true|false)$/i.test(cell) ? { value: cell.toLowerCase() } : bad;
    case "Number":
    case "Currency":
    case "Percent":
      return NUMBER_RE.test(cell) ? { value: cell } : bad;
    case "Date":
      return isCalendarDate(cell) ? { value: cell } : bad;
    case "DateTime": {
      if (!isCalendarDate(cell.slice(0, 10))) return bad;
      const m = DT_TIME_RE.exec(cell);
      if (!m || !clockOk(Number(m[1]), Number(m[2]), Number(m[3] ?? 0))) return bad;
      const normalized = normalizeDatetime(cell);
      return normalized === undefined ? bad : { value: normalized };
    }
    case "Time": {
      const m = TIME_RE.exec(cell);
      if (!m || !clockOk(Number(m[1]), Number(m[2]), Number(m[4] ?? 0))) return bad;
      return { value: cell };
    }
    case "Base64":
    case "Address":
    case "Name":
    case "Location":
      return bad;
    default: {
      if (cell.includes("\u0000")) return bad;
      if (field.length !== undefined && cell.length > field.length) return { value: cell, issue: "length" };
      const values = field.picklist?.values;
      if (values && values.length > 0) {
        const known = new Set(values.map((v) => v.value));
        if (field.type === "Picklist" && !known.has(cell)) return { value: cell, issue: "picklist" };
        if (field.type === "MultiselectPicklist" && cell.split(";").some((p) => !known.has(p))) return { value: cell, issue: "picklist" };
      }
      return { value: cell };
    }
  }
}
