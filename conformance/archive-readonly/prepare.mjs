#!/usr/bin/env node
// archive-readonly, preparation: creates a fresh archive org (examples/acme metadata) with one Account row so the
// SDK legs have something to read and to try to change. Idempotent: the schema and its _orglet rows are removed first.
// There is no CLI command that creates an archive org yet, so this goes through createArchiveOrg of @orglet/archive.
//
// Usage: ORG_SCHEMA=conformance_run_archive node prepare.mjs
// Env: ORG_SCHEMA (required; refused when empty or the default org schema, so it can never hit a real org by accident),
//      ORGLET_DATABASE_URL (default postgres://orglet:orglet@localhost:5433/orglet). Needs Node 22 and `pnpm build`.
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const { loadOrgSchema } = await import(join(ROOT, 'packages/metadata/dist/index.js'));
const { createPool, databaseUrlFromEnv, quote, tableName, INTERNAL_SCHEMA, DEFAULT_ORG_SCHEMA } = await import(join(ROOT, 'packages/schema/dist/index.js'));
const { createArchiveOrg } = await import(join(ROOT, 'packages/archive/dist/index.js'));

const orgSchema = process.env.ORG_SCHEMA ?? '';
if (orgSchema === '' || orgSchema === DEFAULT_ORG_SCHEMA) {
  console.error('error: ORG_SCHEMA must be set to a throwaway schema (it is dropped and recreated)');
  process.exit(1);
}

const pool = createPool(databaseUrlFromEnv() ?? 'postgres://orglet:orglet@localhost:5433/orglet');
try {
  await pool.query(`DROP SCHEMA IF EXISTS ${quote(orgSchema)} CASCADE`);
  const internal = await pool.query(
    `SELECT table_name FROM information_schema.columns WHERE table_schema = $1 AND column_name = 'org_schema'`,
    [INTERNAL_SCHEMA],
  );
  for (const { table_name: t } of internal.rows) {
    await pool.query(`DELETE FROM ${quote(INTERNAL_SCHEMA)}.${quote(t)} WHERE org_schema = $1`, [orgSchema]);
  }

  const build = await loadOrgSchema({ projectDir: join(ROOT, 'examples/acme') });
  await createArchiveOrg(pool, build, { orgSchema, source: 'conformance archive-readonly', asOf: '2026-02-28T00:00:00.000+0000' });

  const account = build.schema.getObject('Account');
  // 001 + 000000000001 is the 15-character form; AAA is its case-safe suffix.
  await pool.query(
    `INSERT INTO ${quote(orgSchema)}.${quote(tableName(account))} ("id", "name", "isdeleted") VALUES ($1, $2, false)`,
    ['001000000000001AAA', 'Archived Co'],
  );
  console.log(`prepared archive org ${orgSchema}`);
} finally {
  await pool.end();
}
