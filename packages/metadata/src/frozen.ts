/**
 * Archive orgs store formula and roll-up fields as columns holding backed-up values (ARCH-04). One
 * predicate decides "computed at read time" so every consumer branches the same way.
 */
import type { BuildResult } from "./build.js";
import { OrgSchemaImpl } from "./schema.js";
import type { FieldDef } from "./types.js";

/** True when the field's value is computed from its formula at read time (a live formula field). Frozen formulas are stored columns. */
export function isComputed(field: FieldDef): boolean {
  return field.formula !== undefined && field.frozen !== true;
}

/** Archive mode (Phase 17 D-19): every formula and roll-up field becomes a frozen stored column. Returns a copy; the input build and its FieldDefs are not mutated (OrgSchema is never mutated after build). */
export function freezeSchema(build: BuildResult): BuildResult {
  const s = build.schema;
  const isCalc = (f: FieldDef): boolean => f.formula !== undefined || f.rollup !== undefined;
  const objects = new Map(
    [...s.objects].map(([k, o]) => [k, o.fields.some(isCalc) ? { ...o, fields: o.fields.map((f) => (isCalc(f) ? { ...f, frozen: true as const } : f)) } : o] as const),
  );
  const schema = new OrgSchemaImpl(objects, s.globalValueSets, s.standardValueSets, s.labels);
  return { ...build, schema };
}
