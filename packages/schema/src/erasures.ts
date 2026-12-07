/**
 * Phase 19 ERASE-02: the erasure ledger lists every record orglet archive erase removed, keyed by the backed-up org's Id (D-14) and never by org
 * schema, so a reset followed by a load into any schema skips the same records. It holds Ids and bookkeeping only, never a value of an erased
 * record (D-17). Append-only (D-15): nothing in orglet updates or deletes its rows, and orglet reset names its own tables and so never touches this one.
 */
import { INTERNAL_SCHEMA, quote } from "./columns.js";
import type { PoolClient, Queryable } from "./db.js";
import { normalizeId } from "./ids.js";
import { ensureInternalSchema } from "./internal.js";
import { readOrgMode } from "./modes.js";

const TABLE = `${quote(INTERNAL_SCHEMA)}.${quote("erasure_ledger")}`;
const CREATE_TABLE = `CREATE TABLE IF NOT EXISTS ${TABLE} (
  source_org_id text        NOT NULL CHECK (length(source_org_id) = 15),
  record_id     text        NOT NULL CHECK (length(record_id) = 18),
  object_name   text        NOT NULL,
  erased_at     timestamptz NOT NULL DEFAULT now(),
  reason        text        NOT NULL,
  operator      text        NOT NULL,
  org_schema    text        NOT NULL,
  PRIMARY KEY (source_org_id, record_id)
)`;
const CHUNK = 5_000;

export interface ErasureMeta {
  sourceOrgId: string;
  reason: string;
  operator: string;
  /** Information only (D-14). */
  orgSchema: string;
}

export interface ErasureRecord {
  /** Canonical 18-character Id. */
  recordId: string;
  objectName: string;
}

/** 15- and 18-character spellings of one org Id meet on the first 15 characters, as the index's own record keys do. */
export function ledgerKey(sourceOrgId: string): string {
  return sourceOrgId.slice(0, 15);
}

export async function ensureErasureLedger(client: PoolClient): Promise<void> {
  await ensureInternalSchema(client);
  await client.query(CREATE_TABLE);
}

async function tableExists(db: Queryable): Promise<boolean> {
  const res = await db.query<{ t: string | null }>("SELECT to_regclass($1)::text AS t", [`${INTERNAL_SCHEMA}.erasure_ledger`]);
  return res.rows[0] !== undefined && res.rows[0].t !== null;
}

/** Appends rows; ON CONFLICT DO NOTHING makes a repeat a no-op (D-12). Returns newly ledgered rows per object. The table must exist (ensureErasureLedger in the same transaction). */
export async function appendErasures(db: Queryable, meta: ErasureMeta, records: readonly ErasureRecord[]): Promise<Map<string, number>> {
  // Never echo the Id: the ledger is the only place Ids are listed (D-13).
  for (const r of records) {
    if (normalizeId(r.recordId) !== r.recordId) throw new Error("appendErasures: record Ids must be canonical 18-character Ids");
  }
  const added = new Map<string, number>();
  for (let i = 0; i < records.length; i += CHUNK) {
    const chunk = records.slice(i, i + CHUNK);
    const res = await db.query<{ object_name: string }>(
      `INSERT INTO ${TABLE} (source_org_id, record_id, object_name, reason, operator, org_schema)
       SELECT $1, u.record_id, u.object_name, $2, $3, $4 FROM unnest($5::text[], $6::text[]) AS u(record_id, object_name)
       ON CONFLICT (source_org_id, record_id) DO NOTHING RETURNING object_name`,
      [ledgerKey(meta.sourceOrgId), meta.reason, meta.operator, meta.orgSchema, chunk.map((r) => r.recordId), chunk.map((r) => r.objectName)],
    );
    for (const row of res.rows) added.set(row.object_name, (added.get(row.object_name) ?? 0) + 1);
  }
  return added;
}

/** left(record_id, 15) of every ledger row of the org; empty when the table does not exist. Never creates it. */
export async function readErasedIdSet(db: Queryable, sourceOrgId: string): Promise<Set<string>> {
  if (!(await tableExists(db))) return new Set();
  const res = await db.query<{ k: string }>(`SELECT left(record_id, 15) AS k FROM ${TABLE} WHERE source_org_id = $1`, [ledgerKey(sourceOrgId)]);
  return new Set(res.rows.map((r) => r.k));
}

/** Erased records of the archive org's source org (D-18); null when the org is not an archive or has no recorded source org Id; 0 without the table. Never creates it. */
export async function countErasures(db: Queryable, orgSchema: string): Promise<number | null> {
  const mode = await readOrgMode(db, orgSchema);
  if (mode.mode !== "archive" || mode.sourceOrgId === undefined) return null;
  if (!(await tableExists(db))) return 0;
  const res = await db.query<{ n: number | string }>(`SELECT count(*)::int AS n FROM ${TABLE} WHERE source_org_id = $1`, [ledgerKey(mode.sourceOrgId)]);
  return Number(res.rows[0]?.n ?? 0);
}
