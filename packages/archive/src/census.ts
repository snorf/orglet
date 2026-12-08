/**
 * Archive orgs have no foreign keys (Phase 17 D-08): a reference to a record outside the backup keeps its Id and is counted here after the
 * load as UNSUPPORTED:archive-dangling-reference (LOAD-06). Read-only.
 */
import type { OrgSchema } from "@orglet/metadata";
import { columnName, isVirtual, quote, tableName, type Queryable } from "@orglet/schema";

export interface DanglingCount {
  object: string;
  field: string;
  count: number;
}

const byName = (a: { name: string }, b: { name: string }): number => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

/**
 * Per object and reference field, how many non-null values name no row in any modelled target table. Soft-deleted parents exist as rows and
 * so are not dangling. A reference whose targets are all unmodelled counts every non-null value (D-14). Only non-zero counts are listed.
 */
export async function danglingReferenceCensus(db: Queryable, schema: OrgSchema, orgSchema: string): Promise<DanglingCount[]> {
  const out: DanglingCount[] = [];
  const objects = [...schema.objects.values()].filter((o) => !o.customMetadata).sort(byName);
  for (const obj of objects) {
    const fields = obj.fields.filter((f) => (f.type === "Lookup" || f.type === "MasterDetail") && !isVirtual(f) && (f.referenceTo?.length ?? 0) > 0).sort(byName);
    for (const field of fields) {
      const col = `c.${quote(columnName(field))}`;
      const targets = (field.referenceTo ?? []).flatMap((n) => {
        const t = schema.getObject(n);
        return t ? [t] : [];
      });
      const anti = targets.map((t) => `AND NOT EXISTS (SELECT 1 FROM ${quote(orgSchema)}.${quote(tableName(t))} t WHERE t."id" = ${col})`).join("\n  ");
      const sql = `SELECT count(*)::int AS n FROM ${quote(orgSchema)}.${quote(tableName(obj))} c\nWHERE ${col} IS NOT NULL\n  ${anti}`;
      const res = await db.query<{ n: number }>(sql);
      const count = Number(res.rows[0]?.n ?? 0);
      if (count > 0) out.push({ object: obj.name, field: field.name, count });
    }
  }
  return out;
}
