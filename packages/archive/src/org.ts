/**
 * The one way an archive org comes to exist (Phase 17 D-16); Phase 18's loader calls it too. The statement order makes a crashed
 * creation or load visible as "archive, not loaded": the mode row is written before any table, and loaded_at is set last by the loader.
 */
import { freezeSchema, type BuildResult, type OrgSchema } from "@orglet/metadata";
import { planCustomMetadataSeed, seedCustomMetadata, type CustomMetadataPlan, type CustomMetadataSeedResult } from "@orglet/engine";
import { ARCHIVE_FALLBACK_ORG_ID, ARCHIVE_READER, migrate, quote, readOrgMode, reconcileKeyPrefixes, tableName, writeOrgMode, type BlobStoreConfig, type Pool, type Queryable } from "@orglet/schema";

export class ArchiveOrgError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArchiveOrgError";
  }
}

export interface CreateArchiveOrgOptions {
  orgSchema: string;
  source: string;
  asOf?: string;
  blobStore?: BlobStoreConfig;
  /** Reconciled before any DDL (Phase 18 derives them from the backup). */
  keyPrefixes?: Record<string, string>;
  /** Phase 18: the loader creates the org in "loading" so a crash leaves it refused by up (D-07). */
  loadState?: "loading";
  /** Phase 19 D-14: the backed-up org's Id from the index; keys the erasure ledger. */
  sourceOrgId?: string;
}

export interface CreateArchiveOrgResult {
  build: BuildResult;
  warnings: string[];
  customMetadata: CustomMetadataSeedResult;
}

/** Creates an empty archive org: mode row, key prefixes, archive DDL, then the __mdt rows once. No bootstrap rows are written. */
export async function createArchiveOrg(pool: Pool, build: BuildResult, options: CreateArchiveOrgOptions): Promise<CreateArchiveOrgResult> {
  const { orgSchema, source, asOf, blobStore, keyPrefixes, loadState, sourceOrgId } = options;
  const existing = await readOrgMode(pool, orgSchema);
  const tables = await pool.query<{ n: string }>("SELECT count(*)::text AS n FROM information_schema.tables WHERE table_schema = $1", [orgSchema]);
  if (existing.mode === "archive" || Number(tables.rows[0]?.n ?? 0) > 0) {
    throw new ArchiveOrgError(`schema "${orgSchema}" is not empty; createArchiveOrg creates empty archive orgs only`);
  }
  const frozen = freezeSchema(build);
  // First: from here on the org refuses writes and `up` never bootstraps it; loaded_at stays NULL until the loader sets it last.
  await writeOrgMode(pool, orgSchema, { mode: "archive", source, ...(asOf ? { asOf } : {}), ...(blobStore ? { blobStore } : {}), ...(loadState ? { loadState } : {}), ...(sourceOrgId ? { sourceOrgId } : {}) });
  const prefixes = await reconcileKeyPrefixes(pool, frozen.schema, { orgSchema, ...(keyPrefixes ? { mapping: keyPrefixes } : {}) });
  const migration = await migrate(pool, frozen.schema, { orgSchema, archive: true });
  const plan = planCustomMetadataSeed(frozen.schema, frozen.customMetadata);
  // No admin row exists in an archive (D-08), so the reader Id stamps the __mdt rows; no FK rejects it. The only org-data write here.
  const customMetadata = await seedCustomMetadata(pool, frozen.schema, plan, { orgSchema, userId: ARCHIVE_READER.userId });
  return { build: frozen, warnings: [...prefixes.warnings, ...migration.warnings, ...plan.warnings], customMetadata };
}

export interface ArchiveIdentity {
  organizationId: string;
  /** Key form `<sobjecttype>.<developername>`, lower case (as bootstrapOrg). */
  recordTypeIds: Map<string, string>;
}

/** Derives the organization Id and record type Ids from backup rows; read-only, falls back to ARCHIVE_FALLBACK_ORG_ID. */
export async function readArchiveIdentity(db: Queryable, schema: OrgSchema, orgSchema: string): Promise<ArchiveIdentity> {
  let organizationId = ARCHIVE_FALLBACK_ORG_ID;
  const org = schema.getObject("Organization");
  if (org) {
    const res = await db.query<{ id: string | null }>(`SELECT "id" FROM ${quote(orgSchema)}.${quote(tableName(org))} ORDER BY "id" LIMIT 1`);
    const id = res.rows[0]?.id;
    if (typeof id === "string" && id !== "") organizationId = id;
  }
  const recordTypeIds = new Map<string, string>();
  const rt = schema.getObject("RecordType");
  if (rt) {
    const res = await db.query<{ id: string | null; sobjecttype: string | null; developername: string | null }>(
      `SELECT "id", "sobjecttype", "developername" FROM ${quote(orgSchema)}.${quote(tableName(rt))}`,
    );
    for (const r of res.rows) {
      if (r.id === null || r.sobjecttype === null || r.developername === null) continue;
      recordTypeIds.set(`${r.sobjecttype}.${r.developername}`.toLowerCase(), r.id);
    }
  }
  return { organizationId, recordTypeIds };
}

/** What a __mdt sync would change in this archive, counted without writing (D-17). */
export async function customMetadataDrift(pool: Pool, schema: OrgSchema, plan: CustomMetadataPlan, orgSchema: string): Promise<CustomMetadataSeedResult> {
  return seedCustomMetadata(pool, schema, plan, { orgSchema, userId: ARCHIVE_READER.userId, dryRun: true });
}

/** Counts only, never values (P22); drift is a state, so no UNSUPPORTED marker. */
export function cmdtDriftWarning(drift: CustomMetadataSeedResult): string | undefined {
  if (drift.added + drift.updated + drift.removed === 0) return undefined;
  return `archive-cmdt-drift custom metadata in the retrieve differs from the rows seeded when the archive was created (${drift.added} to add, ${drift.updated} to update, ${drift.removed} to remove); archive rows kept, nothing written`;
}
