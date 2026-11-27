/**
 * Phase 17 ARCH-03/ARCH-04 start-up invariants: `up` on an archive org never writes data, never reports destructive-migration
 * diagnostics and never bootstraps. Rows are loaded through SQL because the loader is Phase 18.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { cp, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { quote, setArchiveLoadState } from "@orglet/schema";
import { createTestArchiveOrg, dropTestArchiveOrg, FIXTURE_STORE, insertRows, tableCounts } from "../../../test/archive.js";
import { openTestDb, type TestDb } from "../../../test/db.js";
import { prepareUp, type Common, type PreparedOrg, type UpOptions } from "./main.js";

const ACME = fileURLToPath(new URL("../../../examples/acme/", import.meta.url));
const CMDT = fileURLToPath(new URL("../../../conformance/cmdt-check/project/", import.meta.url));
const AS_OF = "2026-02-28T00:00:00.000Z";

let db: TestDb;
let logs: string[] = [];
let warns: string[] = [];
let errors: string[] = [];
const schemas: string[] = [];
const tmpDirs: string[] = [];

const newSchema = (): string => {
  const name = `up_${randomBytes(4).toString("hex")}`;
  schemas.push(name);
  return name;
};

const common = (orgSchema: string, project: string, extra: Partial<Common> = {}): Common => ({ db: db.url, orgSchema, project, quiet: false, ...extra });
const upOptions = (extra: Partial<UpOptions> = {}): UpOptions => ({ force: false, auth: { mode: "permissive" }, importMode: false, keyPrefixesFile: undefined, logger: false, ...extra });

async function upAndClose(c: Common, opts: UpOptions = upOptions()): Promise<void> {
  const prepared = await prepareUp(c, opts);
  if (typeof prepared === "number") throw new Error(`prepareUp returned ${prepared}: ${errors.join(" / ")}`);
  await close(prepared);
}

async function close(prepared: PreparedOrg): Promise<void> {
  await prepared.app.close();
  await prepared.pool.end();
}

async function copyProject(src: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "orglet-archive-"));
  tmpDirs.push(dir);
  await cp(src, dir, { recursive: true });
  return dir;
}

/** A key missing on one side counts as 0. */
function sameCounts(a: Record<string, number>, b: Record<string, number>): void {
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) expect(b[k] ?? 0, k).toBe(a[k] ?? 0);
}

async function loadAcmeRows(orgSchema: string): Promise<void> {
  const p = db.pool;
  await insertRows(p, orgSchema, "organization", [{ id: "00D000000000001EAA", name: "Acme Backup", isdeleted: false }]);
  await insertRows(p, orgSchema, "user", [{ id: "005000000000001AAA", username: "pat.archive@example.invalid", lastname: "Archive", isdeleted: false }]);
  await insertRows(p, orgSchema, "account", [{ id: "001000000000001AAA", name: "Acme", total_budget__c: 1234.5, isdeleted: false }]);
  await insertRows(p, orgSchema, "project__c", [
    { id: "a02000000000001AAA", name: "Apollo", account__c: "001000000000001AAA", end_date__c: "2020-01-01", status__c: "In Progress", is_overdue__c: false, isdeleted: false },
  ]);
  await insertRows(p, orgSchema, "opportunity", [{ id: "006000000000001AAA", name: "Deal", amount: 1000, probability: 50, weighted_amount__c: 7, isdeleted: false }]);
  await insertRows(p, orgSchema, "milestone__c", [{ id: "a01000000000001AAA", name: "M1", project__c: "a02000000000001AAA", isdeleted: false }]);
}

async function columnExists(orgSchema: string, table: string, column: string): Promise<boolean> {
  const r = await db.pool.query(`SELECT 1 FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 AND column_name = $3`, [orgSchema, table, column]);
  return (r.rowCount ?? 0) === 1;
}

const FORBIDDEN = ["schema-drop", "schema-narrow", "schema-notnull", "schema-fk", "rollup-formula"];

beforeAll(async () => {
  db = await openTestDb();
});

afterAll(async () => {
  for (const s of schemas) await dropTestArchiveOrg(db.pool, s);
  for (const d of tmpDirs) await rm(d, { recursive: true, force: true });
  await db.close();
});

beforeEach(() => {
  logs = [];
  warns = [];
  errors = [];
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void logs.push(a.map(String).join(" ")));
  vi.spyOn(console, "warn").mockImplementation((...a: unknown[]) => void warns.push(a.map(String).join(" ")));
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void errors.push(a.map(String).join(" ")));
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("up on an archive org", () => {
  it("a first and second up of an archive org change no table's row count", async () => {
    const orgSchema = newSchema();
    await createTestArchiveOrg(db.pool, { project: ACME, orgSchema, asOf: AS_OF, blobStore: FIXTURE_STORE });
    await loadAcmeRows(orgSchema);
    const counts0 = await tableCounts(db.pool, orgSchema);
    expect(counts0["org.opportunity"]).toBe(1);

    await upAndClose(common(orgSchema, ACME));
    const counts1 = await tableCounts(db.pool, orgSchema);
    const firstRunWarns = [...warns];
    warns = [];
    logs = [];
    await upAndClose(common(orgSchema, ACME));
    const counts2 = await tableCounts(db.pool, orgSchema);

    sameCounts(counts0, counts1);
    sameCounts(counts0, counts2);
    expect(logs).toContain(`schema "${orgSchema}": 0 change(s) applied`);
    for (const w of [...firstRunWarns, ...warns]) for (const f of FORBIDDEN) expect(w).not.toContain(f);
  });

  it("an archive up reports no drop, narrow, NOT NULL or FK diagnostics and never bootstraps", async () => {
    const orgSchema = newSchema();
    await createTestArchiveOrg(db.pool, { project: ACME, orgSchema, asOf: AS_OF });
    await loadAcmeRows(orgSchema);
    await upAndClose(common(orgSchema, ACME));
    await upAndClose(common(orgSchema, ACME));
    for (const w of warns) for (const f of FORBIDDEN) expect(w).not.toContain(f);
    expect(logs).toContain("archive org: read-only; nothing is bootstrapped, synced or backfilled");
    const admin = await db.pool.query(`SELECT 1 FROM ${quote(orgSchema)}."user" WHERE username = 'admin@orglet.local'`);
    expect(admin.rowCount).toBe(0);
  });

  it("force never drops frozen columns in an archive org", async () => {
    const orgSchema = newSchema();
    await createTestArchiveOrg(db.pool, { project: ACME, orgSchema, asOf: AS_OF });
    await loadAcmeRows(orgSchema);
    const counts0 = await tableCounts(db.pool, orgSchema);
    await upAndClose(common(orgSchema, ACME), upOptions({ force: true }));
    sameCounts(counts0, await tableCounts(db.pool, orgSchema));
    expect(await columnExists(orgSchema, "opportunity", "weighted_amount__c")).toBe(true);
    expect(await columnExists(orgSchema, "account", "total_budget__c")).toBe(true);
    for (const w of warns) for (const f of FORBIDDEN) expect(w).not.toContain(f);
  });

  it("--import is refused on an archive org before anything is written", async () => {
    const orgSchema = newSchema();
    await createTestArchiveOrg(db.pool, { project: ACME, orgSchema, asOf: AS_OF });
    await loadAcmeRows(orgSchema);
    const counts0 = await tableCounts(db.pool, orgSchema);
    expect(await prepareUp(common(orgSchema, ACME), upOptions({ importMode: true }))).toBe(1);
    expect(errors).toEqual([`error: schema "${orgSchema}" is an archive org; --import cannot be used on a read-only archive`]);
    sameCounts(counts0, await tableCounts(db.pool, orgSchema));
  });

  it("up_refuses_an_archive_whose_load_is_in_progress_or_failed", async () => {
    for (const state of ["loading", "failed"] as const) {
      errors = [];
      const orgSchema = newSchema();
      await createTestArchiveOrg(db.pool, { project: ACME, orgSchema, asOf: AS_OF });
      await setArchiveLoadState(db.pool, orgSchema, state);
      const counts0 = await tableCounts(db.pool, orgSchema);
      expect(await prepareUp(common(orgSchema, ACME), upOptions())).toBe(1);
      expect(errors.join("\n")).toContain(`orglet reset --org-schema ${orgSchema} --confirm-archive-reset`);
      expect(errors.join("\n")).toContain(`load state: ${state}`);
      sameCounts(counts0, await tableCounts(db.pool, orgSchema));
    }
  });

  it("metadata additions reach an archive org as empty columns", async () => {
    const orgSchema = newSchema();
    await createTestArchiveOrg(db.pool, { project: ACME, orgSchema, asOf: AS_OF });
    await loadAcmeRows(orgSchema);
    const counts0 = await tableCounts(db.pool, orgSchema);
    const project = await copyProject(ACME);
    const fields = join(project, "force-app/main/default/objects/Account/fields");
    await mkdir(fields, { recursive: true });
    await writeFile(
      join(fields, "Archive_Note__c.field-meta.xml"),
      `<?xml version="1.0" encoding="UTF-8"?><CustomField xmlns="http://soap.sforce.com/2006/04/metadata"><fullName>Archive_Note__c</fullName><label>Archive Note</label><type>Text</type><length>40</length></CustomField>`,
    );
    expect(await columnExists(orgSchema, "account", "archive_note__c")).toBe(false);
    await upAndClose(common(orgSchema, project));
    expect(await columnExists(orgSchema, "account", "archive_note__c")).toBe(true);
    const filled = await db.pool.query(`SELECT count(*)::int AS n FROM ${quote(orgSchema)}.account WHERE archive_note__c IS NOT NULL`);
    expect((filled.rows[0] as { n: number }).n).toBe(0);
    sameCounts(counts0, await tableCounts(db.pool, orgSchema));
    expect(warns).toEqual([]);
  });

  it("custom metadata drift is a counted warning, not a write", async () => {
    const orgSchema = newSchema();
    await createTestArchiveOrg(db.pool, { project: CMDT, orgSchema, asOf: AS_OF });
    const counts0 = await tableCounts(db.pool, orgSchema);
    expect(Object.entries(counts0).some(([k, n]) => k.endsWith("__mdt") && n > 0)).toBe(true);
    const project = await copyProject(CMDT);
    const dir = join(project, "force-app/main/default/customMetadata");
    // Retired_Type.Old has no type in the retrieve and is never seeded, so a seeded record must be the one removed.
    const victim = (await readdir(dir)).sort().find((f) => f.startsWith("Support_Tier."));
    expect(victim).toBeDefined();
    await rm(join(dir, victim ?? ""));
    await upAndClose(common(orgSchema, project));
    const drift = warns.filter((w) => w.startsWith("warning: archive-cmdt-drift "));
    expect(drift).toHaveLength(1);
    sameCounts(counts0, await tableCounts(db.pool, orgSchema));
  });
});

describe("up on a live org and without a database", () => {
  it("a live up still bootstraps and syncs as before", async () => {
    const orgSchema = newSchema();
    const prepared = await prepareUp(common(orgSchema, ACME), upOptions());
    if (typeof prepared === "number") throw new Error("live up failed");
    try {
      expect(prepared.mode.mode).toBe("live");
      expect(prepared.userLine).toMatch(/^admin@orglet\.local \(005[0-9A-Za-z]+\), any password$/);
      const admin = await db.pool.query(`SELECT 1 FROM ${quote(orgSchema)}."user" WHERE username = 'admin@orglet.local'`);
      expect(admin.rowCount).toBe(1);
      expect(logs.some((l) => /^schema ".*": [1-9]\d* change\(s\) applied$/.test(l))).toBe(true);
      expect(logs.some((l) => l.startsWith("custom metadata"))).toBe(true);
      expect(logs).not.toContain("archive org: read-only; nothing is bootstrapped, synced or backfilled");
    } finally {
      await close(prepared);
    }
  });

  it("an unreachable database prints the same two lines as before", async () => {
    const url = "postgres://orglet:orglet@127.0.0.1:1/orglet";
    expect(await prepareUp({ db: url, orgSchema: "org", project: ACME, quiet: false }, upOptions())).toBe(1);
    expect(errors).toHaveLength(2);
    expect(errors[0]).toMatch(new RegExp(`^cannot reach Postgres at ${url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}: `));
    expect(errors[1]).toBe("start one with: docker compose up -d postgres   (or pass --db)");
  });
});
