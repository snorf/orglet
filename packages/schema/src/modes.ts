/**
 * The org mode (live or archive, D-13) is a persisted row beside, never inside, the org schema, so `up` can read it before any
 * mode-dependent step and no flag can start an archive org writable. Absence of a row means live. Lives in _orglet next to
 * key_prefixes; orglet reset deletes the org's row explicitly.
 */
import { INTERNAL_SCHEMA, quote } from "./columns.js";
import { withTransaction, type Pool, type Queryable } from "./db.js";
import { ensureInternalSchema } from "./internal.js";

export type OrgModeName = "live" | "archive";

/** Where an archive org's file bytes live (Phase 17 D-21): a local directory or an S3-compatible bucket (Phase 18). Never credentials. */
export type BlobStoreConfig =
  | {
      kind: "fs";
      /** Absolute directory. */
      root: string;
      /** Key prefix below root, e.g. `OrgId=00D.../Period=0`. */
      prefix?: string;
    }
  | {
      kind: "s3";
      bucket: string;
      prefix?: string;
      /** S3-compatible endpoint URL without credentials (D-02, D-03). */
      endpoint?: string;
    };

/** Phase 18 D-07: absent on the row means created and never loaded. */
export type ArchiveLoadState = "loading" | "failed" | "loaded";

export interface OrgMode {
  mode: OrgModeName;
  /** Salesforce datetime form `YYYY-MM-DDTHH:MM:SS.mmm+0000`. */
  asOf?: string;
  /** Free text chosen by whoever created the archive; shown unauthenticated by /orglet/status. */
  source?: string;
  /** Set last by the loader (Phase 18); absent means the archive is not (completely) loaded. */
  loadedAt?: string;
  /** Phase 18 D-07: absent = created and never loaded; loading/failed are refused by up; loaded is set last with loadedAt. */
  loadState?: ArchiveLoadState;
  blobStore?: BlobStoreConfig;
  /** Phase 19 D-14: the backed-up org's Id as the index spells it (15 or 18 characters); keys the erasure ledger. Never shown by /orglet/status or check. */
  sourceOrgId?: string;
}

export const LIVE_MODE: OrgMode = { mode: "live" };

/** D-15: the one identity every archive login gets. It has no row in the User table and never will (no stubs, D-09). */
export const ARCHIVE_READER = {
  userId: "005000000000000AAA",
  profileId: "00e000000000000AAA",
  username: "archive.viewer@orglet.invalid",
  email: "archive.viewer@orglet.invalid",
  firstName: "Archive",
  lastName: "Viewer",
} as const;

/** Organization Id for an archive whose backup holds no Organization row. */
export const ARCHIVE_FALLBACK_ORG_ID = "00D000000000000EAA";

const TABLE = `${quote(INTERNAL_SCHEMA)}.${quote("org_mode")}`;
const CREATE_TABLE = `CREATE TABLE IF NOT EXISTS ${TABLE} (
  org_schema text        PRIMARY KEY,
  mode       text        NOT NULL CHECK (mode IN ('live', 'archive')),
  as_of      timestamptz,
  source     text,
  loaded_at  timestamptz,
  blob_store jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  load_state text        CHECK (load_state IN ('loading', 'failed', 'loaded')),
  source_org_id text
)`;
// A Phase 17 table lacks the column and CREATE TABLE IF NOT EXISTS would not add it.
const ADD_LOAD_STATE = `ALTER TABLE ${TABLE} ADD COLUMN IF NOT EXISTS load_state text`;
// A Phase 17/18 table lacks the column and CREATE TABLE IF NOT EXISTS would not add it.
const ADD_SOURCE_ORG_ID = `ALTER TABLE ${TABLE} ADD COLUMN IF NOT EXISTS source_org_id text`;
const SF_TS = `'YYYY-MM-DD"T"HH24:MI:SS.MS"+0000"'`;

export async function ensureOrgModeTable(pool: Pool): Promise<void> {
  await withTransaction(pool, async (client) => {
    await ensureInternalSchema(client);
    await client.query(CREATE_TABLE);
    await client.query(ADD_LOAD_STATE);
    await client.query(ADD_SOURCE_ORG_ID);
  });
}

async function tableExists(db: Queryable): Promise<boolean> {
  const exists = await db.query<{ t: string | null }>("SELECT to_regclass($1)::text AS t", [`${INTERNAL_SCHEMA}.org_mode`]);
  return exists.rows[0] !== undefined && exists.rows[0].t !== null;
}

function parseBlobStore(value: unknown): BlobStoreConfig | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const v = value as Record<string, unknown>;
  if (v.prefix !== undefined && typeof v.prefix !== "string") return undefined;
  if (v.kind === "s3") {
    if (typeof v.bucket !== "string") return undefined;
    if (v.endpoint !== undefined && typeof v.endpoint !== "string") return undefined;
    // Copy only known keys: nothing credential-like survives a round trip (D-03).
    return {
      kind: "s3",
      bucket: v.bucket,
      ...(typeof v.prefix === "string" ? { prefix: v.prefix } : {}),
      ...(typeof v.endpoint === "string" ? { endpoint: v.endpoint } : {}),
    };
  }
  if (v.kind !== "fs" || typeof v.root !== "string") return undefined;
  return typeof v.prefix === "string" ? { kind: "fs", root: v.root, prefix: v.prefix } : { kind: "fs", root: v.root };
}

/** The org's mode; `{ mode: "live" }` when there is no row or no table. Never creates the table. */
export async function readOrgMode(db: Queryable, orgSchema: string): Promise<OrgMode> {
  if (!(await tableExists(db))) return { ...LIVE_MODE };
  const res = await db.query<{ mode: OrgModeName; as_of: string | null; source: string | null; loaded_at: string | null; blob_store: unknown; load_state: string | null; source_org_id: string | null }>(
    `SELECT mode, to_char(as_of AT TIME ZONE 'UTC', ${SF_TS}) AS as_of, source, to_char(loaded_at AT TIME ZONE 'UTC', ${SF_TS}) AS loaded_at, blob_store, to_jsonb(m) ->> 'load_state' AS load_state, to_jsonb(m) ->> 'source_org_id' AS source_org_id FROM ${TABLE} m WHERE org_schema = $1`,
    [orgSchema],
  );
  const row = res.rows[0];
  if (!row) return { ...LIVE_MODE };
  const out: OrgMode = { mode: row.mode };
  if (row.as_of !== null) out.asOf = row.as_of;
  if (row.source !== null) out.source = row.source;
  if (row.loaded_at !== null) out.loadedAt = row.loaded_at;
  if (row.load_state === "loading" || row.load_state === "failed" || row.load_state === "loaded") out.loadState = row.load_state;
  if (row.source_org_id !== null) out.sourceOrgId = row.source_org_id;
  const blobStore = parseBlobStore(row.blob_store);
  if (blobStore) out.blobStore = blobStore;
  return out;
}

/** Create or replace the org's mode row (one row per org_schema). */
export async function writeOrgMode(pool: Pool, orgSchema: string, mode: OrgMode): Promise<void> {
  await withTransaction(pool, async (client) => {
    await ensureInternalSchema(client);
    await client.query(CREATE_TABLE);
    await client.query(ADD_LOAD_STATE);
    await client.query(ADD_SOURCE_ORG_ID);
    await client.query(
      `INSERT INTO ${TABLE} (org_schema, mode, as_of, source, loaded_at, blob_store, load_state, source_org_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (org_schema) DO UPDATE SET mode = EXCLUDED.mode, as_of = EXCLUDED.as_of, source = EXCLUDED.source, loaded_at = EXCLUDED.loaded_at, blob_store = EXCLUDED.blob_store, load_state = EXCLUDED.load_state, source_org_id = EXCLUDED.source_org_id`,
      [orgSchema, mode.mode, mode.asOf ?? null, mode.source ?? null, mode.loadedAt ?? null, mode.blobStore ? JSON.stringify(mode.blobStore) : null, mode.loadState ?? null, mode.sourceOrgId ?? null],
    );
  });
}

/** Stamp an archive org as completely loaded; no-op for a live org or a missing row. */
export async function markArchiveLoaded(db: Queryable, orgSchema: string, loadedAt: string): Promise<void> {
  if (!(await tableExists(db))) return;
  await db.query(`UPDATE ${TABLE} SET loaded_at = $2, load_state = 'loaded' WHERE org_schema = $1 AND mode = 'archive'`, [orgSchema, loadedAt]);
}

/** Move an archive org's load state (loading -> failed); no-op without the table. */
export async function setArchiveLoadState(db: Queryable, orgSchema: string, state: "loading" | "failed"): Promise<void> {
  if (!(await tableExists(db))) return;
  await db.query(`UPDATE ${TABLE} SET load_state = $2 WHERE org_schema = $1 AND mode = 'archive'`, [orgSchema, state]);
}

/** Records the source org Id on an archive row that has none (archives loaded before Phase 19; D-14). The caller holds ensureInternalSchema's lock in its transaction. Returns 1 when written, 0 otherwise; never overwrites. */
export async function setSourceOrgId(db: Queryable, orgSchema: string, sourceOrgId: string): Promise<number> {
  if (!(await tableExists(db))) return 0;
  await db.query(ADD_SOURCE_ORG_ID);
  const res = await db.query(`UPDATE ${TABLE} SET source_org_id = $2 WHERE org_schema = $1 AND mode = 'archive' AND source_org_id IS NULL`, [orgSchema, sourceOrgId]);
  return res.rowCount ?? 0;
}

/** Remove one org's row (orglet reset); 0 on a database without the table. */
export async function dropOrgMode(db: Queryable, orgSchema: string): Promise<number> {
  if (!(await tableExists(db))) return 0;
  const res = await db.query(`DELETE FROM ${TABLE} WHERE org_schema = $1`, [orgSchema]);
  return res.rowCount ?? 0;
}
