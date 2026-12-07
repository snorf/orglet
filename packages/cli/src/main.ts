/**
 * orglet command line. An archive org (Phase 17) is read from _orglet.org_mode; up never writes its data.
 *
 *   orglet up [--project <dir>] [--port 8080] [--db <url>] [--org-schema org] [--force] [--permissive|--users user:pass,...] [--key-prefixes <file>]
 *   orglet reset [--db <url>] [--org-schema org] [--drop-prefixes] [--confirm-archive-reset]
 *   orglet check [--project <dir>] [--strict] [--summary] [--json]
 *   orglet archive load --index <url> --store <dir|s3://bucket/prefix> [--s3-endpoint <url>] [--as-of <date>] [--org-id <id>] [--sink auto|copy|insert] [--strict] [--summary] [--json]
 *   orglet archive erase (--id <id>)... [--ids-file <file>] [--cascade] [--dry-run] [--confirm-erase --reason <ref> --operator <name>] [--org-id <id>] [--summary] [--json]
 */
import { parseArgs } from "node:util";
import { resolve } from "node:path";
import { readFile } from "node:fs/promises";
import { freezeSchema, loadOrgSchema, type OrgSchema } from "@orglet/metadata";
import { admitFormulaRollups } from "@orglet/formula";
import { createPool, databaseUrlFromEnv, migrate, quote, DEFAULT_ORG_SCHEMA, KeyPrefixError, dropKeyPrefixes, dropRollupBackfills, parseKeyPrefixMapping, reconcileKeyPrefixes, readOrgMode, countErasures, dropOrgMode, ARCHIVE_READER, type OrgMode, type Pool, type ReconcileKeyPrefixesResult } from "@orglet/schema";
import { bootstrapOrg, customMetadataSummary, DmlEngine, FormulaRegistry, planCustomMetadataSeed, seedCustomMetadata } from "@orglet/engine";
import { createApiServer, prepareBulk, dropBulkJobs, type ApiOptions, type AuthConfig } from "@orglet/api";
import { ArchiveEraseError, cmdtDriftWarning, customMetadataDrift, eraseArchive, loadArchive, openBlobStore, openIndexPool, openObjectStore, parseEraseIds, parseStoreOption, readArchiveIdentity, type SinkChoice } from "@orglet/archive";
import { formatEraseReport, formatEraseSummary, summariseEraseReport } from "./erase-report.js";
import { formatLoadReport, formatLoadSummary, summariseLoadReport } from "./load-report.js";
import { buildCheckReport, formatAreas, formatCensus, formatGroups, formatVerdict, summariseCheckReport } from "./report.js";

const USAGE = `orglet - a self-hosted, Salesforce-compatible org

Usage:
  orglet up [--project <sfdx-dir>] [--port <n>] [--db <postgres-url>] [--org-schema <name>] [--force] [--users u:p,...] [--key-prefixes <file>]
  orglet check [--project <sfdx-dir>] [--strict] [--summary] [--json]
  orglet reset [--db <postgres-url>] [--org-schema <name>] [--drop-prefixes] [--confirm-archive-reset]
  orglet archive load --index <url> --store <dir|s3://bucket/prefix> [--s3-endpoint <url>] [--as-of <date>] [--org-id <id>] [--sink auto|copy|insert] [--project <dir>] [--db <url>] [--org-schema <name>] [--strict] [--summary] [--json]
  orglet archive erase (--id <id>)... [--ids-file <file>] [--cascade] [--dry-run] [--confirm-erase --reason <ref> --operator <name>] [--org-id <id>] [--project <dir>] [--db <url>] [--org-schema <name>] [--summary] [--json]

Options:
  --project     SFDX project directory (sfdx-project.json or a folder with objects/). Optional.
  --port        HTTP port (default 8080, or PORT)
  --db          Postgres URL (default ORGLET_DATABASE_URL or postgres://orglet:orglet@localhost:5433/orglet)
  --org-schema  Postgres schema holding the org tables (default "org")
  --force       Allow the migration to drop columns/tables and narrow types
  --users       Comma-separated username:password pairs; without it any password is accepted
  --import      Data-migration mode: keep supplied Ids and audit fields, skip lookup checks,
                validation rules and hooks (load parents and children in any order)
  --key-prefixes  JSON file { "Foo__c": "a0X", "Bar__mdt": "m0Y", ... } seeding key prefixes for custom objects
                  and custom metadata types (__mdt take the m00..mzz range) that have none persisted yet
                  (for example your own org's keyPrefix values); never overrides a persisted assignment
  --drop-prefixes With reset: also forget the org's persisted custom-object and custom-metadata key prefixes
  --confirm-archive-reset  With reset on an archive org: really drop its data and its archive mode (reloading a backup can take hours)
  --index       With archive load: Postgres URL of the Heimdall index database (also ORGLET_ARCHIVE_INDEX_URL, which keeps it out of the process list); only read
  --store       With archive load: a directory mirroring the backup bucket root, or s3://bucket/prefix
  --s3-endpoint With archive load: endpoint of an S3-compatible service (credentials come from the AWS SDK default chain only)
  --as-of       With archive load: load the latest version not after this date or datetime (a bare date means the end of that day, UTC)
  --id          With archive erase: a record Id to erase (15 or 18 characters); repeat for several
  --ids-file    With archive erase: a file with one Id per line (blank lines and lines starting with # are skipped)
  --cascade     With archive erase: also erase master-detail detail records (and Cascade lookups), recursively
  --dry-run     With archive erase: only print the plan (the default without --confirm-erase)
  --confirm-erase  With archive erase: really erase; irreversible; needs --reason and --operator
  --reason      With archive erase: a short reference such as a ticket number (1-64 of A-Z a-z 0-9 . _ : / # -)
  --operator    With archive erase: who runs the erase (1-64 of A-Z a-z 0-9 . _ @ : / # -)
  --org-id      With archive load or archive erase: the org to load when the index holds several (erase: only for archives loaded before Phase 19)
  --sink        With archive load: auto (default), copy (real Postgres) or insert (batched INSERT, also works on pglite)
  --strict      With check or archive load: exit 1 if any warning was printed (default: always exit 0); info lines never count
  --summary     With check, archive load or archive erase: only the census, the verdict and per-area counts; no object, field or rule names and no warning: lines
  --json        With check, archive load or archive erase: the report as one JSON document on stdout (the summary only with --summary); no warning: lines; printed even with --quiet
  --quiet       Only print errors
`;

export interface Common {
  db: string;
  orgSchema: string;
  project?: string;
  quiet: boolean;
}

type ParsedValues = Record<string, string | boolean | string[] | undefined>;

export interface UpOptions {
  force: boolean;
  auth: AuthConfig;
  importMode: boolean;
  keyPrefixesFile: string | undefined;
  /** Tests capture request logs; default !quiet. */
  logger?: ApiOptions["logger"];
}

export interface PreparedOrg {
  app: ReturnType<typeof createApiServer>;
  pool: Pool;
  mode: OrgMode;
  organizationId: string;
  userLine: string;
  objects: number;
  customObjects: number;
}

function common(values: ParsedValues): Common {
  const c: Common = {
    db: typeof values["db"] === "string" ? values["db"] : (databaseUrlFromEnv() ?? "postgres://orglet:orglet@localhost:5433/orglet"),
    orgSchema: typeof values["org-schema"] === "string" ? values["org-schema"] : DEFAULT_ORG_SCHEMA,
    quiet: values["quiet"] === true,
  };
  if (typeof values["project"] === "string") c.project = resolve(values["project"]);
  return c;
}

function log(c: { quiet: boolean }, ...args: unknown[]): void {
  if (!c.quiet) console.log(...args);
}

const KEY_PREFIX_HINT = "fix the conflicting --key-prefixes entry, the records that carry the prefix, or the stored assignment in _orglet.key_prefixes; all of the org's assignments can be removed with: orglet reset --drop-prefixes   (this also drops the org's records)";

/** D-16: only new assignments are logged, with where the value came from; position-derived ones need no suffix. */
function sourceSuffix(source: ReconcileKeyPrefixesResult["assignments"][number]["source"]): string {
  switch (source) {
    case "records": return " from existing records";
    case "mapping": return " from --key-prefixes";
    case "provisional":
    case "next-free": return "";
  }
}

/** Phase 19 D-18: the mode plus the number of erased records (null when unknown, never an Id). */
interface ModeState {
  mode: OrgMode;
  erased: number | null;
}

/** D-20: check has no database of its own; the mode is read best-effort and capped, so a missing database never fails or slows check. */
async function readModeBestEffort(db: string, orgSchema: string): Promise<ModeState | undefined> {
  const pool = createPool(db);
  pool.on("error", () => {});
  const timeout = new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 2000).unref());
  try {
    return await Promise.race([
      (async (): Promise<ModeState> => {
        const mode = await readOrgMode(pool, orgSchema);
        const erased = mode.mode === "archive" ? await countErasures(pool, orgSchema) : null;
        return { mode, erased };
      })(),
      timeout,
    ]);
  } catch {
    return undefined;
  } finally {
    void pool.end().catch(() => {});
  }
}

/** Never prints the source description or a blob-store path: those are not for a report people share. */
function modeLine(state: ModeState | undefined): string {
  if (state === undefined) return "mode: unknown (no database reachable)";
  const mode = state.mode;
  if (mode.mode === "live") return "mode: live";
  const parts = [mode.asOf !== undefined ? `as of ${mode.asOf}` : "no as-of date"];
  if (mode.loadState === "loading") parts.push("load in progress");
  else if (mode.loadState === "failed") parts.push("load failed");
  else if (mode.loadedAt === undefined) parts.push("not loaded");
  if (state.erased !== null && state.erased > 0) parts.push(`${state.erased} records erased`);
  return `mode: archive (${parts.join(", ")})`;
}

function modeJson(state: ModeState | undefined): { mode: string; asOf: string | null; loaded: boolean; loadState: string | null; erased: number | null } | null {
  if (state === undefined) return null;
  const mode = state.mode;
  return { mode: mode.mode, asOf: mode.asOf ?? null, loaded: mode.mode === "live" || mode.loadedAt !== undefined, loadState: mode.loadState ?? null, erased: state.erased };
}

async function check(c: Common, flags: { strict: boolean; summary: boolean; json: boolean }): Promise<number> {
  // Phase 13 D-07: roll-ups over formula fields are admitted here, after the build and before anything is planned.
  // Phase 17 D-14: an archive org keeps every roll-up as a frozen column; nothing is admitted or removed.
  const build = await loadOrgSchema(c.project ? { projectDir: c.project } : {});
  const state = await readModeBestEffort(c.db, c.orgSchema);
  const result = state?.mode.mode === "archive" ? freezeSchema(build) : admitFormulaRollups(build);
  const cmdt = planCustomMetadataSeed(result.schema, result.customMetadata);
  const registry = new FormulaRegistry(result.schema, cmdt);
  // D-05: seed-plan warnings count under --strict like every other warning.
  const warnings = [...result.warnings, ...cmdt.warnings, ...registry.warnings];
  const report = buildCheckReport({
    schema: result.schema,
    diagnostics: [...result.diagnostics, ...cmdt.diagnostics, ...registry.diagnostics],
    info: result.info,
    customMetadata: { types: cmdt.types.length, records: cmdt.records },
  });
  // --strict turns any warning (UNSUPPORTED:* or otherwise) into a failing exit code, for acceptance runs and CI.
  // The warning strings are the single source of the exit code, never the report.
  const exit = flags.strict && warnings.length > 0 ? 1 : 0;
  if (flags.json) {
    const out = flags.summary ? summariseCheckReport(report) : report;
    console.log(JSON.stringify({ ...out, orgMode: modeJson(state) }, null, 2));
    return exit;
  }
  log(c, formatCensus(report));
  log(c, modeLine(state));
  // D-10: the featureGated tag is visible here and in the baseline JSON, never as a describe key.
  const gated = report.census.featureGatedFields;
  if (gated > 0) log(c, `${gated} feature-gated standard fields included (nullable; present in an org only when the feature is enabled)`);
  if (!flags.summary) {
    // Without a database the prefixes are only the name-order scheme; `orglet up` persists the real ones.
    const custom = result.schema.list().filter((o) => o.custom);
    for (const o of custom) log(c, `  ${o.name}  ${o.keyPrefix}  (provisional)`);
    if (custom.length > 0) log(c, "custom-object key prefixes are provisional here; `orglet up` assigns them once and reads them from the database thereafter");
  }
  if (cmdt.types.length > 0) log(c, `custom metadata: ${cmdt.records} records in ${cmdt.types.length} types`);
  if (result.schema.labels.size > 0) log(c, `${result.schema.labels.size} custom labels`);
  // Default mode only: summary mode must not leak names through stderr. Never quiet-gated.
  if (!flags.summary) for (const w of warnings) console.warn(`warning: ${w}`);
  log(c, formatVerdict(report));
  for (const l of formatAreas(report)) log(c, l);
  if (!flags.summary) {
    for (const l of formatGroups(report)) log(c, l);
    // BASE2-08 (D-08): unmodelled standard objects nothing references are informational: one sorted stdout line after the
    // warnings, quiet-gated like every log line, never prefixed "warning:" and never counted by --strict.
    const unreferenced = [...new Set(result.info.filter((d) => d.area === "standard-object-unmodelled" || d.area === "reference-target-skipped").map((d) => d.object).filter((n): n is string => n !== undefined))].sort();
    if (unreferenced.length > 0) log(c, `info: ${unreferenced.length} standard objects not modelled and unreferenced: ${unreferenced.join(", ")}`);
    // D-20: a fact about the retrieve format, not an orglet gap: no UNSUPPORTED, never counted by --strict.
    const settings = result.info.filter((d) => d.area === "custom-setting-no-data").map((d) => d.object).filter((n): n is string => n !== undefined).sort();
    if (settings.length > 0) log(c, `info: ${settings.length} custom settings loaded without data (custom-setting data is not part of a retrieve): ${settings.join(", ")}`);
  }
  return exit;
}

/** Parses --key-prefixes; the two error lines and exit code 1 are the same wherever it runs. */
async function readKeyPrefixFile(file: string, schema: OrgSchema): Promise<Record<string, string> | number> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(file, "utf8"));
  } catch (err) {
    console.error(`error: cannot read --key-prefixes file ${file}: ${(err as Error).message}`);
    console.error('expected a JSON object mapping custom-object API names to 3-character key prefixes, e.g. { "Project__c": "a0X" }');
    return 1;
  }
  try {
    return parseKeyPrefixMapping(raw, schema);
  } catch (err) {
    if (!(err instanceof KeyPrefixError)) throw err;
    console.error(`error: ${err.message}`);
    console.error(KEY_PREFIX_HINT);
    return 1;
  }
}

/** Every start-up step of `orglet up` except listen: testable in-process (Phase 17 row-count test). Returns an exit code on failure. */
export async function prepareUp(c: Common, opts: UpOptions): Promise<PreparedOrg | number> {
  const build = await loadOrgSchema(c.project ? { projectDir: c.project } : {});
  const pool = createPool(c.db);
  try {
    await pool.query("SELECT 1");
  } catch (err) {
    // Without a database the mode is unknown; keep the pre-archive output order: admission warnings, key-prefix file, then the connection error.
    void pool.end().catch(() => {});
    const unreachable = admitFormulaRollups(build);
    for (const w of unreachable.warnings) console.warn(`warning: ${w}`);
    if (opts.keyPrefixesFile !== undefined) {
      const parsed = await readKeyPrefixFile(opts.keyPrefixesFile, unreachable.schema);
      if (typeof parsed === "number") return parsed;
    }
    console.error(`cannot reach Postgres at ${c.db}: ${(err as Error).message}`);
    console.error("start one with: docker compose up -d postgres   (or pass --db)");
    return 1;
  }
  // Phase 17 D-13: the persisted mode is read before any mode-dependent step; no flag can change it.
  const mode = await readOrgMode(pool, c.orgSchema);
  const archive = mode.mode === "archive";
  if (archive && opts.importMode) {
    console.error(`error: schema "${c.orgSchema}" is an archive org; --import cannot be used on a read-only archive`);
    void pool.end().catch(() => {});
    return 1;
  }
  // Phase 18 D-07/D-08: a load that is running or died half-way cannot be served or resumed; only a reset clears it.
  if (archive && (mode.loadState === "loading" || mode.loadState === "failed")) {
    console.error(`error: schema "${c.orgSchema}" is an archive org whose load is in progress or failed (load state: ${mode.loadState}); it cannot be served`);
    console.error(`reset it with: orglet reset --org-schema ${c.orgSchema} --confirm-archive-reset   then run orglet archive load again (a load cannot be resumed)`);
    void pool.end().catch(() => {});
    return 1;
  }
  // Phase 13 D-06/D-07: a rejected formula roll-up is removed before warnings, prefixes and DDL, so it never gets a column.
  // Phase 17 D-14: an archive org keeps every roll-up as a frozen column instead.
  const loaded = archive ? freezeSchema(build) : admitFormulaRollups(build);
  for (const w of loaded.warnings) console.warn(`warning: ${w}`);
  let mapping: Record<string, string> | undefined;
  if (opts.keyPrefixesFile !== undefined) {
    const parsed = await readKeyPrefixFile(opts.keyPrefixesFile, loaded.schema);
    if (typeof parsed === "number") return parsed;
    mapping = parsed;
  }
  // Reconcile before migrate so a prefix conflict leaves nothing behind on a fresh database (D-04).
  let prefixes: ReconcileKeyPrefixesResult;
  try {
    prefixes = await reconcileKeyPrefixes(pool, loaded.schema, { orgSchema: c.orgSchema, ...(mapping ? { mapping } : {}) });
  } catch (err) {
    if (!(err instanceof KeyPrefixError)) throw err;
    console.error(`error: ${err.message}`);
    console.error(KEY_PREFIX_HINT);
    return 1;
  }
  for (const w of prefixes.warnings) console.warn(`warning: ${w}`);
  for (const a of prefixes.assignments) log(c, `assigned key prefix ${a.keyPrefix} to ${a.objectName}${sourceSuffix(a.source)}`);
  const migration = await migrate(pool, loaded.schema, { orgSchema: c.orgSchema, force: opts.force, ...(archive ? { archive: true } : {}) });
  for (const w of migration.warnings) console.warn(`warning: ${w}`);
  const changes = migration.statements.filter((s) => /^(CREATE TABLE|ALTER TABLE .* (ADD|DROP|ALTER) COLUMN|DROP TABLE)/.test(s)).length;
  log(c, `schema "${c.orgSchema}": ${changes} change(s) applied`);

  let engine: DmlEngine;
  let organizationId: string;
  let recordTypeIds: Map<string, string>;
  let userLine: string;
  const permissive = opts.auth.mode === "permissive" ? ", any password" : "";
  if (mode.mode === "live") {
    const boot = await bootstrapOrg(pool, loaded.schema, { orgSchema: c.orgSchema });
    // Phase 11 (D-03, D-04): sync __mdt rows from the record files on every up, --import included; prefixes are final (reconciled) and the admin exists (audit fields).
    const cmdt = planCustomMetadataSeed(loaded.schema, loaded.customMetadata);
    for (const w of cmdt.warnings) console.warn(`warning: ${w}`);
    log(c, customMetadataSummary(await seedCustomMetadata(pool, loaded.schema, cmdt, { orgSchema: c.orgSchema, userId: boot.session.userId })));
    // Bulk jobs persist in _orglet: create the tables, fail jobs a previous run left mid-flight, drop expired ones (D-04).
    const bulk = await prepareBulk(pool, c.orgSchema);
    if (bulk.reconciled > 0) log(c, `bulk: marked ${bulk.reconciled} job(s) left in progress by a previous run as Failed`);
    if (bulk.purged > 0) log(c, `bulk: purged ${bulk.purged} job(s) older than 7 days`);
    engine = new DmlEngine(pool, loaded.schema, { orgSchema: c.orgSchema, importMode: opts.importMode, customMetadata: cmdt });
    for (const w of engine.warnings) console.warn(`warning: ${w}`);
    // Phase 13 D-10..D-13: roll-ups over formula fields are backfilled by the engine (migrate has no formula engine), once per
    // column, recorded in _orglet.rollup_backfills; --import does not skip it. A failure stops startup before the server listens.
    try {
      const backfilled = await engine.backfillFormulaRollups();
      if (backfilled.length > 0) log(c, `roll-up backfill: computed ${backfilled.length} formula roll-up field(s): ${backfilled.join(", ")}`);
    } catch (err) {
      console.error(`error: ${(err as Error).message}`);
      return 1;
    }
    if (opts.importMode) console.warn("import mode: Ids and audit fields are accepted; lookups, validation rules and hooks are not enforced");
    organizationId = boot.session.organizationId;
    recordTypeIds = boot.recordTypeIds;
    userLine = `admin@orglet.local (${boot.session.userId})${permissive}`;
  } else {
    // Phase 17: no bootstrap, no __mdt sync, no backfill; the data is whatever the loader put there.
    log(c, "archive org: read-only; nothing is bootstrapped, synced or backfilled");
    const identity = await readArchiveIdentity(pool, loaded.schema, c.orgSchema);
    const cmdt = planCustomMetadataSeed(loaded.schema, loaded.customMetadata);
    for (const w of cmdt.warnings) console.warn(`warning: ${w}`);
    const drift = cmdtDriftWarning(await customMetadataDrift(pool, loaded.schema, cmdt, c.orgSchema));
    if (drift) console.warn(`warning: ${drift}`);
    log(c, "custom metadata: seeded when the archive was created; not synced in an archive org");
    // D-14: Bulk job bookkeeping lives in _orglet, not in the archived data.
    const bulk = await prepareBulk(pool, c.orgSchema);
    if (bulk.reconciled > 0) log(c, `bulk: marked ${bulk.reconciled} job(s) left in progress by a previous run as Failed`);
    if (bulk.purged > 0) log(c, `bulk: purged ${bulk.purged} job(s) older than 7 days`);
    engine = new DmlEngine(pool, loaded.schema, {
      orgSchema: c.orgSchema,
      mode: "archive",
      customMetadata: cmdt,
      ...(mode.asOf !== undefined ? { asOf: mode.asOf } : {}),
      ...(mode.blobStore ? { blobs: openBlobStore(mode.blobStore) } : {}),
    });
    for (const w of engine.warnings) console.warn(`warning: ${w}`);
    organizationId = identity.organizationId;
    recordTypeIds = identity.recordTypeIds;
    userLine = `archive reader (${ARCHIVE_READER.userId}), read-only${permissive}`;
  }
  engine.bus.subscribe((events) => {
    if (process.env["ORGLET_EVENTS"] === "stdout") for (const e of events) console.log(JSON.stringify({ event: "change", ...e }));
  });

  const app = createApiServer({ engine, organizationId, recordTypeIds, auth: opts.auth, logger: opts.logger ?? !c.quiet, orgMode: mode });
  const objects = loaded.schema.list();
  return { app, pool, mode, organizationId, userLine, objects: objects.length, customObjects: objects.filter((o) => o.custom).length };
}

function modeBannerLine(mode: OrgMode): string {
  const parts = [mode.asOf !== undefined ? `as of ${mode.asOf}` : "no as-of date"];
  if (mode.loadState === "loading") parts.push("load in progress");
  else if (mode.loadState === "failed") parts.push("load failed");
  else if (mode.loadedAt === undefined) parts.push("not loaded");
  return `archive (${parts.join(", ")})`;
}

async function up(c: Common, port: number, opts: UpOptions): Promise<number> {
  const prepared = await prepareUp(c, opts);
  if (typeof prepared === "number") return prepared;
  const { app, pool, mode, organizationId } = prepared;
  await app.listen({ port, host: "0.0.0.0" });
  log(c, "");
  log(c, `orglet is up on http://localhost:${port}`);
  log(c, `  organization ${organizationId}`);
  if (mode.mode === "archive") log(c, `  mode         ${modeBannerLine(mode)}`);
  log(c, `  user         ${prepared.userLine}`);
  log(c, `  login        POST /services/Soap/u/59.0  or  POST /services/oauth2/token (grant_type=password)`);
  log(c, `  objects      ${prepared.objects} (${prepared.customObjects} custom)`);
  const shutdown = async () => {
    await app.close();
    await pool.end();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
  return -1; // keep running
}

const SINKS: readonly string[] = ["auto", "copy", "insert"];

/** `orglet archive load`: the report holds names and counts only, and nothing here prints a URL (D-15). */
async function archiveLoad(c: Common, values: ParsedValues): Promise<number> {
  const indexUrl = typeof values["index"] === "string" ? values["index"] : process.env["ORGLET_ARCHIVE_INDEX_URL"];
  if (!indexUrl) {
    console.error("error: archive load needs the Heimdall index database: --index <postgres-url> or ORGLET_ARCHIVE_INDEX_URL");
    return 1;
  }
  if (typeof values["store"] !== "string") {
    console.error("error: archive load needs --store <directory> or --store s3://bucket/prefix");
    return 1;
  }
  const sinkRaw = typeof values["sink"] === "string" ? values["sink"] : "auto";
  if (!SINKS.includes(sinkRaw)) {
    console.error("error: --sink must be auto, copy or insert");
    return 1;
  }
  const flags = { strict: values["strict"] === true, summary: values["summary"] === true, json: values["json"] === true };
  let location;
  try {
    location = parseStoreOption(values["store"], typeof values["s3-endpoint"] === "string" ? values["s3-endpoint"] : undefined);
  } catch (err) {
    console.error(`error: ${(err as Error).message}`);
    return 1;
  }
  const build = await loadOrgSchema(c.project ? { projectDir: c.project } : {});
  const target = createPool(c.db);
  const index = openIndexPool(indexUrl);
  target.on("error", () => {});
  index.on("error", () => {});
  try {
    try {
      await target.query("SELECT 1");
    } catch {
      console.error("cannot reach the target Postgres database (--db / ORGLET_DATABASE_URL)");
      console.error("start one with: docker compose up -d postgres   (or pass --db)");
      return 1;
    }
    try {
      await index.query("SELECT 1");
    } catch (err) {
      const code = (err as { code?: unknown }).code;
      console.error("error: cannot reach the Heimdall index database (--index / ORGLET_ARCHIVE_INDEX_URL)" + (typeof code === "string" ? ` (${code})` : ""));
      return 1;
    }
    const quietProgress = flags.json || flags.summary;
    const report = await loadArchive(target, build, {
      orgSchema: c.orgSchema,
      index,
      store: openObjectStore(location),
      location,
      ...(typeof values["as-of"] === "string" ? { asOf: values["as-of"] } : {}),
      ...(typeof values["org-id"] === "string" ? { orgId: values["org-id"] } : {}),
      sink: sinkRaw as SinkChoice,
      onObject: (r) => {
        if (!quietProgress) log(c, `loaded ${r.object}: ${r.loaded} records`);
      },
    });
    if (flags.json) {
      console.log(JSON.stringify(flags.summary ? summariseLoadReport(report) : report, null, 2));
    } else if (flags.summary) {
      for (const l of formatLoadSummary(summariseLoadReport(report))) log(c, l);
    } else {
      for (const l of formatLoadReport(report)) log(c, l);
      for (const w of report.warnings) console.warn(`warning: ${w}`);
    }
    if (report.abort) {
      console.error(`error: ${report.abort.reason}`);
      if (report.abort.hint === "reset") console.error(`reset with: orglet reset --org-schema ${c.orgSchema} --confirm-archive-reset   then run orglet archive load again (a load cannot be resumed)`);
      else if (report.abort.hint === "key-prefix") console.error(KEY_PREFIX_HINT);
    }
    if (report.state !== "loaded") return 1;
    return flags.strict && report.warnings.length > 0 ? 1 : 0;
  } finally {
    await Promise.all([target.end().catch(() => {}), index.end().catch(() => {})]);
  }
}

/** `orglet archive erase`: counts only; never an Id, a value, --reason, --operator or the --ids-file path in any output (D-13). */
async function archiveErase(c: Common, values: ParsedValues): Promise<number> {
  try {
    const flags = { summary: values["summary"] === true, json: values["json"] === true };
    const args = Array.isArray(values["id"]) ? values["id"] : [];
    let fileText: string | undefined;
    if (typeof values["ids-file"] === "string") {
      try {
        fileText = await readFile(values["ids-file"], "utf8");
      } catch (err) {
        const code = (err as { code?: unknown }).code;
        console.error("error: cannot read --ids-file" + (typeof code === "string" ? ` (${code})` : ""));
        return 1;
      }
    }
    let parsed;
    try {
      parsed = parseEraseIds(args, fileText);
    } catch (err) {
      if (err instanceof ArchiveEraseError) {
        console.error(`error: ${err.message}`);
        return 1;
      }
      throw err;
    }
    const dryRun = values["dry-run"] === true || values["confirm-erase"] !== true;
    const build = await loadOrgSchema(c.project ? { projectDir: c.project } : {});
    const pool = createPool(c.db);
    pool.on("error", () => {});
    try {
      try {
        await pool.query("SELECT 1");
      } catch {
        console.error("cannot reach the target Postgres database (--db / ORGLET_DATABASE_URL)");
        console.error("start one with: docker compose up -d postgres   (or pass --db)");
        return 1;
      }
      const report = await eraseArchive(pool, build, {
        orgSchema: c.orgSchema,
        ids: parsed.ids,
        duplicates: parsed.duplicates,
        cascade: values["cascade"] === true,
        dryRun,
        ...(typeof values["reason"] === "string" ? { reason: values["reason"] } : {}),
        ...(typeof values["operator"] === "string" ? { operator: values["operator"] } : {}),
        ...(typeof values["org-id"] === "string" ? { orgId: values["org-id"] } : {}),
        purgeBulkJobs: dropBulkJobs,
      });
      if (flags.json) {
        console.log(JSON.stringify(flags.summary ? summariseEraseReport(report) : report, null, 2));
      } else if (flags.summary) {
        for (const l of formatEraseSummary(summariseEraseReport(report))) log(c, l);
      } else {
        for (const l of formatEraseReport(report)) log(c, l);
      }
      if (report.abort) {
        console.error(`error: ${report.abort.reason}`);
        if (report.abort.hint === "cascade") console.error("re-run with --cascade to erase the detail records too, or name them with --id or --ids-file");
        else if (report.abort.hint === "org-id") console.error("pass --org-id <Id of the backed-up org> once; it is then recorded on the archive");
      }
      if (report.state === "planned" && !flags.json) log(c, "dry run: nothing was erased; to erase add --confirm-erase --reason <reference> --operator <name>");
      return report.state === "planned" || report.state === "erased" ? 0 : 1;
    } finally {
      await pool.end().catch(() => {});
    }
  } catch (err) {
    // The message of an unexpected error could quote a value, and index.ts would print its stack.
    console.error(`error: archive erase failed (${err instanceof Error ? err.name : "Error"})`);
    return 1;
  }
}

async function reset(c: Common, dropPrefixes: boolean, confirmArchive: boolean): Promise<number> {
  const pool = createPool(c.db);
  try {
    // Phase 17 D-18: an archive org is a reload that can take hours, so reset never wipes one by accident.
    const mode = await readOrgMode(pool, c.orgSchema);
    if (mode.mode === "archive" && !confirmArchive) {
      console.error(`error: schema "${c.orgSchema}" is an archive org; reset drops its data, and a reload can take hours`);
      console.error("run again with --confirm-archive-reset to proceed");
      return 1;
    }
    await pool.query(`DROP SCHEMA IF EXISTS ${quote(c.orgSchema)} CASCADE`);
    log(c, `dropped schema "${c.orgSchema}"`);
    const jobs = await dropBulkJobs(pool, c.orgSchema);
    log(c, `dropped ${jobs} bulk job(s) for schema "${c.orgSchema}"`);
    const markers = await dropRollupBackfills(pool, c.orgSchema);
    log(c, `dropped ${markers} roll-up backfill marker(s) for schema "${c.orgSchema}"`);
    if (dropPrefixes) {
      const n = await dropKeyPrefixes(pool, c.orgSchema);
      log(c, `dropped ${n} key prefix assignment(s) for schema "${c.orgSchema}"`);
    }
    const modes = await dropOrgMode(pool, c.orgSchema);
    if (modes > 0) log(c, `dropped archive mode for schema "${c.orgSchema}"; it is an ordinary empty org now`);
    return 0;
  } finally {
    await pool.end();
  }
}

export async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      project: { type: "string" },
      port: { type: "string" },
      db: { type: "string" },
      "org-schema": { type: "string" },
      force: { type: "boolean" },
      import: { type: "boolean" },
      users: { type: "string" },
      "key-prefixes": { type: "string" },
      index: { type: "string" },
      store: { type: "string" },
      "s3-endpoint": { type: "string" },
      "as-of": { type: "string" },
      "org-id": { type: "string" },
      sink: { type: "string" },
      id: { type: "string", multiple: true },
      "ids-file": { type: "string" },
      cascade: { type: "boolean" },
      "dry-run": { type: "boolean" },
      "confirm-erase": { type: "boolean" },
      reason: { type: "string" },
      operator: { type: "string" },
      "drop-prefixes": { type: "boolean" },
      "confirm-archive-reset": { type: "boolean" },
      quiet: { type: "boolean" },
      strict: { type: "boolean" },
      summary: { type: "boolean" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  const command = positionals[0];
  if (values.help || !command) {
    console.log(USAGE);
    return command ? 0 : 1;
  }
  const c = common(values);
  if (command === "archive") {
    if (positionals[1] === "load") return archiveLoad(c, values);
    if (positionals[1] === "erase") return archiveErase(c, values);
    console.error(`unknown archive command: ${positionals[1] ?? "(none)"}\n`);
    console.log(USAGE);
    return 1;
  }
  switch (command) {
    case "up": {
      const port = Number(values.port ?? process.env["PORT"] ?? 8080);
      const auth: AuthConfig = values.users
        ? { mode: "list", users: values.users.split(",").map((pair) => ({ username: pair.split(":")[0] ?? "", password: pair.split(":").slice(1).join(":") })) }
        : { mode: "permissive" };
      return up(c, port, {
        force: values.force === true,
        auth,
        importMode: values.import === true,
        keyPrefixesFile: typeof values["key-prefixes"] === "string" ? resolve(values["key-prefixes"]) : undefined,
      });
    }
    case "check":
      return check(c, { strict: values.strict === true, summary: values.summary === true, json: values.json === true });
    case "reset":
      return reset(c, values["drop-prefixes"] === true, values["confirm-archive-reset"] === true);
    default:
      console.error(`unknown command: ${command}\n`);
      console.log(USAGE);
      return 1;
  }
}
