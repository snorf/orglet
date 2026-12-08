// @orglet/schema: OrgSchema -> Postgres DDL, migrations, Salesforce ID generation
export { deriveCustomMetadataId, generateId, normalizeId, toCaseSafeId, keyPrefixOf, matchTargetByPrefix, matchLookupTarget } from "./ids.js";
export { createPool, databaseUrlFromEnv, formatSalesforceDatetime, withTransaction } from "./db.js";
export type { Pool, PoolClient, Queryable } from "./db.js";
export {
  DEFAULT_ORG_SCHEMA,
  INTERNAL_SCHEMA,
  archiveColumnFor,
  archiveSqlTypeFor,
  columnFor,
  columnName,
  identifier,
  isBlob,
  isVirtual,
  quote,
  sequenceName,
  sqlTypeFor,
  tableName,
} from "./columns.js";
export type { ColumnSpec } from "./columns.js";
export { planSchema, planTable } from "./ddl.js";
export type { TablePlan, ForeignKeySpec, IndexSpec, PlanOptions } from "./ddl.js";
export { isWidening, migrate } from "./migrate.js";
export type { MigrateOptions, MigrateResult } from "./migrate.js";
export { isFormulaRollup, rollupBackfillSql, rollupDepth, rollupSelectSql } from "./rollup.js";
export type { RollupStatement, VirtualChildren, VirtualRows } from "./rollup.js";
export { completedRollupBackfills, dropRollupBackfills, ensureRollupBackfillTable, markRollupBackfilled, rollupBackfillKey } from "./backfills.js";
export { ARCHIVE_FALLBACK_ORG_ID, ARCHIVE_READER, LIVE_MODE, dropOrgMode, ensureOrgModeTable, markArchiveLoaded, readOrgMode, setArchiveLoadState, setSourceOrgId, writeOrgMode } from "./modes.js";
export type { ArchiveLoadState, BlobStoreConfig, OrgMode, OrgModeName } from "./modes.js";
export { appendErasures, countErasures, ensureErasureLedger, ledgerKey, readErasedIdSet } from "./erasures.js";
export type { ErasureMeta, ErasureRecord } from "./erasures.js";
export { ensureInternalSchema } from "./internal.js";
export { KeyPrefixError, planKeyPrefixes, parseKeyPrefixMapping, reconcileKeyPrefixes, dropKeyPrefixes } from "./prefixes.js";
export type { KeyPrefixSource, KeyPrefixClaim, KeyPrefixAssignment, KeyPrefixPlanInput, KeyPrefixPlan, ReconcileKeyPrefixesOptions, ReconcileKeyPrefixesResult } from "./prefixes.js";
