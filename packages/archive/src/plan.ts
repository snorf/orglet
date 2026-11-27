/**
 * Maps one CSV header onto the archive table: which header positions are written to which column, and which are derived or lacking
 * (Phase 18 D-13, research Pitfall 4). Planned once per distinct header per object.
 */
import type { FieldDef, SObjectDef } from "@orglet/metadata";
import { archiveColumnFor, isBlob, isVirtual } from "@orglet/schema";

export interface WrittenColumn {
  field: FieldDef;
  /** Table column (columnName rule). */
  column: string;
  /** archiveSqlTypeFor(field): the sink's cast. */
  sqlType: string;
  /** CSV cell position; -1 when the loader supplies the value (IsDeleted absent from the CSV). */
  index: number;
}

export interface CsvColumnPlan {
  object: string;
  /** Header order, IsDeleted appended last when supplied. */
  columns: WrittenColumn[];
  /** -1 when the header has no Id. */
  idIndex: number;
  modstampIndex: number | undefined;
  /** Position in `columns`, undefined when the object has no IsDeleted field. */
  isDeletedColumn: number | undefined;
  /** Header names whose field exists but has no column (isVirtual or isBlob), info level. */
  derived: string[];
  /** Header names with no field in the retrieve, UNSUPPORTED:archive-column (D-13). */
  lacking: string[];
  /** Repeated header names after the first, UNSUPPORTED:archive-column. */
  duplicates: string[];
}

export function planCsvColumns(obj: SObjectDef, header: readonly string[]): CsvColumnPlan {
  const byName = new Map(obj.fields.map((f) => [f.name.toLowerCase(), f] as const));
  const plan: CsvColumnPlan = {
    object: obj.name,
    columns: [],
    idIndex: -1,
    modstampIndex: undefined,
    isDeletedColumn: undefined,
    derived: [],
    lacking: [],
    duplicates: [],
  };
  const seen = new Set<string>();
  header.forEach((h, index) => {
    const field = byName.get(h.toLowerCase());
    if (!field) {
      plan.lacking.push(h);
      return;
    }
    if (seen.has(field.name)) {
      plan.duplicates.push(h);
      return;
    }
    if (isVirtual(field) || isBlob(field)) {
      seen.add(field.name);
      plan.derived.push(h);
      return;
    }
    const spec = archiveColumnFor(field);
    if (!spec) {
      plan.derived.push(h);
      return;
    }
    seen.add(field.name);
    if (field.name === "Id") plan.idIndex = index;
    if (field.name === "SystemModstamp") plan.modstampIndex = index;
    plan.columns.push({ field, column: spec.name, sqlType: spec.sqlType, index });
  });
  const isDeleted = byName.get("isdeleted");
  if (isDeleted) {
    let at = plan.columns.findIndex((c) => c.field.name === isDeleted.name);
    const spec = archiveColumnFor(isDeleted);
    if (at < 0 && spec) {
      plan.columns.push({ field: isDeleted, column: spec.name, sqlType: spec.sqlType, index: -1 });
      at = plan.columns.length - 1;
    }
    if (at >= 0) plan.isDeletedColumn = at;
  }
  return plan;
}
