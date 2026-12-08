/**
 * Shared archive-org helper for Phase 17+ tests. Rows are loaded through SQL because the loader is Phase 18.
 */
import { fileURLToPath } from "node:url";
import { createArchiveOrg, type CreateArchiveOrgResult } from "@orglet/archive";
import { loadOrgSchema } from "@orglet/metadata";
import { quote, type BlobStoreConfig, type Pool } from "@orglet/schema";

const FIXTURE_ROOT = fileURLToPath(new URL("../examples/acme-archive/store/", import.meta.url));

export const FIXTURE_STORE: Extract<BlobStoreConfig, { kind: "fs" }> = {
  kind: "fs",
  root: FIXTURE_ROOT.length > 1 && FIXTURE_ROOT.endsWith("/") ? FIXTURE_ROOT.slice(0, -1) : FIXTURE_ROOT,
  prefix: "OrgId=00D000000000001EAA/Period=0",
};

export async function createTestArchiveOrg(
  pool: Pool,
  opts: { project: string; orgSchema: string; asOf?: string; source?: string; blobStore?: BlobStoreConfig; keyPrefixes?: Record<string, string> },
): Promise<CreateArchiveOrgResult> {
  const build = await loadOrgSchema({ projectDir: opts.project });
  return createArchiveOrg(pool, build, {
    orgSchema: opts.orgSchema,
    source: opts.source ?? "test archive",
    ...(opts.asOf ? { asOf: opts.asOf } : {}),
    ...(opts.blobStore ? { blobStore: opts.blobStore } : {}),
    ...(opts.keyPrefixes ? { keyPrefixes: opts.keyPrefixes } : {}),
  });
}

/** Parameterised INSERT; column names are used as given, quoted. */
export async function insertRows(pool: Pool, orgSchema: string, table: string, rows: Record<string, unknown>[]): Promise<void> {
  for (const row of rows) {
    const cols = Object.keys(row);
    await pool.query(
      `INSERT INTO ${quote(orgSchema)}.${quote(table)} (${cols.map(quote).join(", ")}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(", ")})`,
      cols.map((c) => row[c]),
    );
  }
}

async function internalOrgTables(pool: Pool): Promise<string[]> {
  const res = await pool.query<{ table_name: string }>(
    `SELECT table_name FROM information_schema.columns WHERE table_schema = '_orglet' AND column_name = 'org_schema' ORDER BY table_name`,
  );
  return res.rows.map((r) => r.table_name);
}

/** "org.<table>" for every table of orgSchema, "_orglet.<table>" for every _orglet table with an org_schema column (that org's rows). */
export async function tableCounts(pool: Pool, orgSchema: string): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  const tables = await pool.query<{ table_name: string }>(
    `SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_type = 'BASE TABLE' ORDER BY table_name`,
    [orgSchema],
  );
  for (const { table_name } of tables.rows) {
    const r = await pool.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${quote(orgSchema)}.${quote(table_name)}`);
    counts[`org.${table_name}`] = Number(r.rows[0]?.n ?? 0);
  }
  // The erasure ledger is keyed by source org, not org schema (Phase 19 D-14), and another test file may create the table between two snapshots; ledger tests count it with ledgerCount.
  for (const table_name of (await internalOrgTables(pool)).filter((t) => t !== "erasure_ledger")) {
    const r = await pool.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${quote("_orglet")}.${quote(table_name)} WHERE org_schema = $1`, [orgSchema]);
    counts[`_orglet.${table_name}`] = Number(r.rows[0]?.n ?? 0);
  }
  return counts;
}

export async function dropTestArchiveOrg(pool: Pool, orgSchema: string): Promise<void> {
  await pool.query(`DROP SCHEMA IF EXISTS ${quote(orgSchema)} CASCADE`);
  for (const table_name of await internalOrgTables(pool)) {
    await pool.query(`DELETE FROM ${quote("_orglet")}.${quote(table_name)} WHERE org_schema = $1`, [orgSchema]);
  }
}

async function ledgerExists(pool: Pool): Promise<boolean> {
  const res = await pool.query<{ t: string | null }>(`SELECT to_regclass('_orglet.erasure_ledger')::text AS t`);
  return res.rows[0]?.t != null;
}

/** Ledger rows of one source org (first 15 characters, as the ledger keys them); 0 without the table. */
export async function ledgerCount(pool: Pool, sourceOrgId: string): Promise<number> {
  if (!(await ledgerExists(pool))) return 0;
  const res = await pool.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${quote("_orglet")}.${quote("erasure_ledger")} WHERE source_org_id = $1`, [sourceOrgId.slice(0, 15)]);
  return Number(res.rows[0]?.n ?? 0);
}

/** The test-only way to remove ledger rows (D-15: no CLI path removes them). */
export async function dropLedgerRows(pool: Pool, sourceOrgId: string): Promise<void> {
  if (!(await ledgerExists(pool))) return;
  await pool.query(`DELETE FROM ${quote("_orglet")}.${quote("erasure_ledger")} WHERE source_org_id = $1`, [sourceOrgId.slice(0, 15)]);
}
