/**
 * Puts a Heimdall index in its own pglite instance. A second instance rather than a schema of the org
 * database, because pglite-socket runs all connections in one session: an open index cursor transaction
 * would deadlock target transactions on the same instance (Phase 18 research, Pitfall 1).
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { renderIndexSql, type IndexRows } from "@orglet/archive";
import { openPgliteDb, type TestDb } from "./db.js";

export const FIXTURE_ORG_ID = "00D000000000001EAA";

const ROOT = fileURLToPath(new URL("../examples/acme-archive/store/", import.meta.url));
/** Absolute path of examples/acme-archive/store, no trailing slash. */
export const FIXTURE_STORE_ROOT = ROOT.endsWith("/") ? ROOT.slice(0, -1) : ROOT;

const INDEX_SQL = fileURLToPath(new URL("../examples/acme-archive/index.sql", import.meta.url));

/**
 * examples/acme-archive/index.sql in its own pglite instance (never a schema of the org database).
 * `orgId` rewrites the index's org Id so a test that writes erasure-ledger rows (keyed by source org Id, Phase 19 D-14) never makes a parallel
 * test on a shared Postgres skip records; CSV keys in csvfiles.s3path keep the fixture's org Id and still resolve, but the blob check lists
 * files under the new org Id and reports them missing (do not assert zero warnings in such tests).
 */
export async function openFixtureIndex(opts: { orgId?: string } = {}): Promise<TestDb> {
  const db = await openPgliteDb();
  await db.pool.query(readFileSync(INDEX_SQL, "utf8"));
  if (opts.orgId !== undefined) {
    await db.pool.query("UPDATE objects SET org_id = $1", [opts.orgId]);
    await db.pool.query("UPDATE backup_runs SET org_id = $1 WHERE org_id IS NOT NULL", [opts.orgId]);
  }
  return db;
}

/** Hand-built index rows (tie cases the fixture lacks) in their own pglite instance. */
export async function openIndexFromRows(rows: IndexRows): Promise<TestDb> {
  const db = await openPgliteDb();
  await db.pool.query(renderIndexSql(rows));
  return db;
}
