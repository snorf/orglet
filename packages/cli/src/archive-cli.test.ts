/**
 * CLI paths that need a database to know the org mode: `reset` refusing to wipe an archive org without confirmation
 * (Phase 17 D-18) and `check` reporting the persisted mode and as-of date (D-20).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { appendErasures, dropOrgMode, ensureErasureLedger, markArchiveLoaded, quote, readOrgMode, setArchiveLoadState, toCaseSafeId, withTransaction, writeOrgMode } from "@orglet/schema";
import { openTestDb, type TestDb } from "../../../test/db.js";
import { randomOrgId } from "../../../test/ids.js";
import { dropLedgerRows } from "../../../test/archive.js";
import { main } from "./main.js";

const ACME = fileURLToPath(new URL("../../../examples/acme/", import.meta.url));
const AS_OF = "2026-02-28T00:00:00.000+0000";

let db: TestDb;
let logs: string[] = [];
let errors: string[] = [];
const schemas: string[] = [];

const newSchema = (): string => {
  const name = `cli_${randomBytes(4).toString("hex")}`;
  schemas.push(name);
  return name;
};

async function seedSchema(name: string): Promise<void> {
  await db.pool.query(`CREATE SCHEMA ${quote(name)}`);
  await db.pool.query(`CREATE TABLE ${quote(name)}.t (id int)`);
  await db.pool.query(`INSERT INTO ${quote(name)}.t VALUES (1)`);
}

const schemaExists = async (name: string): Promise<boolean> =>
  (await db.pool.query("SELECT 1 FROM information_schema.schemata WHERE schema_name = $1", [name])).rowCount === 1;

beforeAll(async () => {
  db = await openTestDb();
});

afterAll(async () => {
  for (const s of schemas) {
    await db.pool.query(`DROP SCHEMA IF EXISTS ${quote(s)} CASCADE`);
    await dropOrgMode(db.pool, s);
  }
  await db.close();
});

beforeEach(() => {
  logs = [];
  errors = [];
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => void logs.push(args.map(String).join(" ")));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => void errors.push(args.map(String).join(" ")));
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("reset", () => {
  it("reset refuses an archive org without the confirmation flag and drops nothing", async () => {
    const s = newSchema();
    await seedSchema(s);
    await writeOrgMode(db.pool, s, { mode: "archive", asOf: AS_OF });
    expect(await main(["reset", "--db", db.url, "--org-schema", s])).toBe(1);
    const message = errors.join("\n");
    expect(message).toContain("is an archive org");
    expect(message).toContain("a reload can take hours");
    expect(message).toContain("--confirm-archive-reset");
    expect(await schemaExists(s)).toBe(true);
    expect((await db.pool.query(`SELECT id FROM ${quote(s)}.t`)).rowCount).toBe(1);
    expect((await readOrgMode(db.pool, s)).mode).toBe("archive");
    expect(logs).toEqual([]);
  });

  it("reset with --confirm-archive-reset leaves an ordinary empty org", async () => {
    const s = newSchema();
    await seedSchema(s);
    await writeOrgMode(db.pool, s, { mode: "archive", asOf: AS_OF });
    expect(await main(["reset", "--db", db.url, "--org-schema", s, "--confirm-archive-reset"])).toBe(0);
    expect(await schemaExists(s)).toBe(false);
    expect((await readOrgMode(db.pool, s)).mode).toBe("live");
    expect(logs.join("\n")).toContain(`dropped archive mode for schema "${s}"`);
  });

  it("reset of a live org prints what it printed before", async () => {
    const s = newSchema();
    await seedSchema(s);
    expect(await main(["reset", "--db", db.url, "--org-schema", s])).toBe(0);
    expect(logs).toEqual([`dropped schema "${s}"`, `dropped 0 bulk job(s) for schema "${s}"`, `dropped 0 roll-up backfill marker(s) for schema "${s}"`]);
    expect(await schemaExists(s)).toBe(false);
  });
});

describe("check", () => {
  it("check shows mode and as-of from the database and never the source", async () => {
    const s = newSchema();
    const run = async (...flags: string[]): Promise<string[]> => {
      logs = [];
      expect(await main(["check", "--project", ACME, "--db", db.url, "--org-schema", s, ...flags])).toBe(0);
      return logs;
    };
    expect((await run())[1]).toBe("mode: live");

    await writeOrgMode(db.pool, s, { mode: "archive", asOf: AS_OF, source: "SECRET-SOURCE-TEXT", blobStore: { kind: "fs", root: "/secret/blob/root" } });
    expect((await run())[1]).toBe(`mode: archive (as of ${AS_OF}, not loaded)`);
    expect((await run("--summary"))[1]).toBe(`mode: archive (as of ${AS_OF}, not loaded)`);
    const json = JSON.parse((await run("--json"))[0]!) as { orgMode: unknown };
    expect(json.orgMode).toEqual({ mode: "archive", asOf: AS_OF, loaded: false, loadState: null, erased: null });

    await markArchiveLoaded(db.pool, s, "2026-03-01T00:00:00.000+0000");
    const all = await run();
    expect(all[1]).toBe(`mode: archive (as of ${AS_OF})`);
    const loaded = JSON.parse((await run("--json", "--summary"))[0]!) as { orgMode: unknown };
    expect(loaded.orgMode).toEqual({ mode: "archive", asOf: AS_OF, loaded: true, loadState: "loaded", erased: null });
    for (const flags of [[], ["--summary"], ["--json"]]) {
      const out = (await run(...flags)).join("\n");
      expect(out).not.toContain("SECRET-SOURCE-TEXT");
      expect(out).not.toContain("/secret/blob/root");
    }
  });

  it("check_reports_the_number_of_erased_records", async () => {
    const s = newSchema();
    const ORG = randomOrgId();
    const ids = ["003000000000001", "003000000000002", "003000000000003"].map(toCaseSafeId);
    await writeOrgMode(db.pool, s, { mode: "archive", asOf: AS_OF, sourceOrgId: ORG });
    await markArchiveLoaded(db.pool, s, "2026-03-01T00:00:00.000+0000");
    const run = async (...flags: string[]): Promise<string[]> => {
      logs = [];
      expect(await main(["check", "--project", ACME, "--db", db.url, "--org-schema", s, ...flags])).toBe(0);
      return logs;
    };
    try {
      await withTransaction(db.pool, ensureErasureLedger);
      const none = await run();
      expect(none[1]).not.toContain("records erased");
      expect((JSON.parse((await run("--json"))[0]!) as { orgMode: { erased: number } }).orgMode.erased).toBe(0);
      await withTransaction(db.pool, (client) => appendErasures(client, { sourceOrgId: ORG, reason: "test", operator: "test", orgSchema: s }, ids.map((recordId) => ({ recordId, objectName: "Contact" }))));
      const text = await run();
      expect(text[1]).toContain("3 records erased");
      expect((JSON.parse((await run("--json"))[0]!) as { orgMode: { erased: number } }).orgMode.erased).toBe(3);
      for (const flags of [[], ["--summary"], ["--json"]]) {
        const out = (await run(...flags)).join("\n");
        for (const id of ids) expect(out).not.toContain(id);
      }
    } finally {
      await dropLedgerRows(db.pool, ORG);
    }
  });

  it("check_reports_a_failed_load", async () => {
    const s = newSchema();
    await writeOrgMode(db.pool, s, { mode: "archive", asOf: AS_OF, loadState: "loading" });
    const run = async (...flags: string[]): Promise<string[]> => {
      logs = [];
      expect(await main(["check", "--project", ACME, "--db", db.url, "--org-schema", s, ...flags])).toBe(0);
      return logs;
    };
    expect((await run())[1]).toBe(`mode: archive (as of ${AS_OF}, load in progress)`);
    await setArchiveLoadState(db.pool, s, "failed");
    expect((await run())[1]).toContain("load failed");
    const json = JSON.parse((await run("--json"))[0]!) as { orgMode: { loadState: string } };
    expect(json.orgMode.loadState).toBe("failed");
  });
});
