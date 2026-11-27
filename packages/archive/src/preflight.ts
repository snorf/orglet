/**
 * Phase 18 D-10 / LOAD-04: the custom-object key prefixes a backup's Ids carry are checked with the pure
 * planner before the archive org is created, so a conflict aborts with nothing written.
 */
import type { OrgSchema } from "@orglet/metadata";
import { KeyPrefixError, parseKeyPrefixMapping, planKeyPrefixes, type Queryable } from "@orglet/schema";

type Persisted = Map<string, { name: string; keyPrefix: string }>;

/** Custom (non-__mdt) objects modelled by the retrieve -> the single left(id,3) their index rows carry. Throws KeyPrefixError when an object has more than one. */
export function deriveKeyPrefixMapping(schema: OrgSchema, observed: Map<string, string[]>): Record<string, string> {
  const mapping: Record<string, string> = {};
  for (const [objectName, prefixes] of observed) {
    const obj = schema.getObject(objectName);
    // Unmodelled objects are skipped (D-14); custom metadata types are seeded by createArchiveOrg, never loaded.
    if (obj === undefined || !obj.custom || obj.customMetadata) continue;
    if (prefixes.length > 1) throw new KeyPrefixError(`${obj.name}: the backup's records carry ${prefixes.length} key prefixes (${prefixes.join(", ")}); one object has one prefix`);
    const [only] = prefixes;
    if (only !== undefined) mapping[obj.name] = only;
  }
  return mapping;
}

/** Rows of _orglet.key_prefixes for orgSchema, keyed by lower-cased object name; empty when the table does not exist (to_regclass check). Read-only. */
export async function readPersistedKeyPrefixes(db: Queryable, orgSchema: string): Promise<Persisted> {
  const exists = await db.query<{ t: string | null }>("SELECT to_regclass('_orglet.key_prefixes')::text AS t");
  if (exists.rows[0]?.t == null) return new Map();
  const res = await db.query<{ object_name: string; key_prefix: string }>('SELECT object_name, key_prefix FROM "_orglet"."key_prefixes" WHERE org_schema = $1', [orgSchema]);
  return new Map(res.rows.map((r) => [r.object_name.toLowerCase(), { name: r.object_name, keyPrefix: r.key_prefix }]));
}

/** Runs parseKeyPrefixMapping then planKeyPrefixes exactly as reconcileKeyPrefixes would on an empty target (observed empty). Throws KeyPrefixError. */
export function preflightKeyPrefixes(schema: OrgSchema, mapping: Record<string, string>, persisted: Persisted): void {
  const parsed = parseKeyPrefixMapping(mapping, schema);
  const all = [...schema.objects.values()];
  const custom = all
    .filter((o) => o.custom)
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((o) => {
      if (o.keyPrefix === null) throw new Error(`custom object ${o.name} has no provisional key prefix`);
      return { name: o.name, provisional: o.keyPrefix, pool: o.customMetadata ? ("m" as const) : ("a" as const) };
    });
  const standard = all.flatMap((o) => (!o.custom && o.keyPrefix !== null ? [{ name: o.name, keyPrefix: o.keyPrefix }] : []));
  planKeyPrefixes({
    custom,
    standard,
    persisted,
    observed: new Map(),
    mapping: new Map(Object.entries(parsed).map(([k, v]) => [k.toLowerCase(), v])),
  });
}
