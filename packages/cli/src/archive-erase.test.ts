/** orglet archive erase end to end, in-process (Phase 19 ERASE-01/02): dry run by default, refusals, ledger survival across reset, and that no output ever carries an erased Id or value (D-13). The index carries a random org Id so the cross-schema ledger never touches other test files (Pitfall 1). */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { freezeSchema, loadOrgSchema, type OrgSchema } from "@orglet/metadata";
import { columnName, markArchiveLoaded, quote, tableName, toCaseSafeId } from "@orglet/schema";
import { createTestArchiveOrg, dropLedgerRows, dropTestArchiveOrg, insertRows, ledgerCount, tableCounts } from "../../../test/archive.js";
import { openTestDb, type TestDb } from "../../../test/db.js";
import { FIXTURE_STORE_ROOT, openFixtureIndex } from "../../../test/heimdall.js";
import { randomOrgId } from "../../../test/ids.js";
import { main } from "./main.js";

const ACME = fileURLToPath(new URL("../../../examples/acme/", import.meta.url));
const CMDT = fileURLToPath(new URL("../../../conformance/cmdt-check/project/", import.meta.url));
const CONFIRM = ["--confirm-erase", "--reason", "CASE-7", "--operator", "ops"];
const ORG = randomOrgId();

let target: TestDb;
let index: TestDb;
let schema: OrgSchema;
let logs: string[] = [];
let warns: string[] = [];
let errors: string[] = [];
const schemas: string[] = [];
const dirs: string[] = [];
const extraOrgs: string[] = [];

const newSchema = (): string => {
  const s = `cli_er_${randomBytes(4).toString("hex")}`;
  schemas.push(s);
  return s;
};
const allOutput = (): string => [...logs, ...warns, ...errors].join("\n");
const clear = (): void => {
  logs = [];
  warns = [];
  errors = [];
};

async function load(S: string): Promise<void> {
  expect(await main(["archive", "load", "--project", ACME, "--db", target.url, "--org-schema", S, "--index", index.url, "--store", FIXTURE_STORE_ROOT])).toBe(0);
}
async function loaded(): Promise<string> {
  const S = newSchema();
  await load(S);
  clear();
  return S;
}
const erase = (S: string, ...args: string[]): Promise<number> => main(["archive", "erase", "--project", ACME, "--db", target.url, "--org-schema", S, ...args]);

const tbl = (S: string, object: string): string => {
  const o = schema.getObject(object);
  if (!o) throw new Error(`no object ${object}`);
  return `${quote(S)}.${quote(tableName(o))}`;
};
const col = (object: string, field: string): string => {
  const f = schema.getField(object, field);
  if (!f) throw new Error(`no field ${object}.${field}`);
  return quote(columnName(f));
};
async function ids(sql: string): Promise<string[]> {
  return (await target.pool.query<{ v: string }>(sql)).rows.map((r) => r.v);
}
const contacts = (S: string, n: number): Promise<string[]> => ids(`SELECT "id" AS v FROM ${tbl(S, "Contact")} WHERE "isdeleted" = false ORDER BY "id" LIMIT ${n}`);
const contactCount = async (S: string): Promise<number> => Number((await target.pool.query<{ v: string }>(`SELECT count(*)::text AS v FROM ${tbl(S, "Contact")}`)).rows[0]?.v);
const contactExists = async (S: string, id: string): Promise<boolean> => (await target.pool.query(`SELECT 1 FROM ${tbl(S, "Contact")} WHERE "id" = $1`, [id])).rows.length > 0;

beforeAll(async () => {
  target = await openTestDb();
  index = await openFixtureIndex({ orgId: ORG });
  schema = freezeSchema(await loadOrgSchema({ projectDir: ACME })).schema;
});

afterAll(async () => {
  for (const s of schemas) await dropTestArchiveOrg(target.pool, s);
  for (const o of extraOrgs) await dropLedgerRows(target.pool, o);
  await dropLedgerRows(target.pool, ORG);
  for (const d of dirs) await rm(d, { recursive: true, force: true });
  await index.close();
  await target.close();
});

beforeEach(() => {
  clear();
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void logs.push(a.map(String).join(" ")));
  vi.spyOn(console, "warn").mockImplementation((...a: unknown[]) => void warns.push(a.map(String).join(" ")));
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void errors.push(a.map(String).join(" ")));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await dropLedgerRows(target.pool, ORG);
});

describe("orglet archive erase", () => {
  it("without_confirm_erase_the_command_is_a_dry_run_that_changes_nothing", async () => {
    const S = await loaded();
    const [id] = await contacts(S, 1);
    const before = await tableCounts(target.pool, S);
    expect(await erase(S, "--id", id!)).toBe(0);
    expect(await tableCounts(target.pool, S)).toEqual(before);
    expect(await ledgerCount(target.pool, ORG)).toBe(0);
    expect(allOutput()).toContain("dry run: nothing was erased");

    clear();
    expect(await erase(S, "--id", id!, ...CONFIRM, "--dry-run")).toBe(0);
    expect(await tableCounts(target.pool, S)).toEqual(before);
    expect(await ledgerCount(target.pool, ORG)).toBe(0);
  });

  it("a_real_erase_needs_reason_and_operator", async () => {
    const S = await loaded();
    const [id] = await contacts(S, 1);
    const before = await tableCounts(target.pool, S);
    const unchanged = async (): Promise<void> => {
      expect(await tableCounts(target.pool, S)).toEqual(before);
      expect(await ledgerCount(target.pool, ORG)).toBe(0);
    };
    expect(await erase(S, "--id", id!, "--confirm-erase")).toBe(1);
    expect(errors.join("\n")).toContain("--reason");
    await unchanged();

    clear();
    expect(await erase(S, "--id", id!, "--confirm-erase", "--reason", "CASE-7")).toBe(1);
    expect(errors.join("\n")).toContain("--operator");
    await unchanged();

    clear();
    expect(await erase(S, "--id", id!, "--confirm-erase", "--reason", "two words", "--operator", "ops")).toBe(1);
    expect(allOutput()).not.toContain("two words");
    await unchanged();
  });

  it("a_confirmed_erase_removes_the_record_and_ledgers_it", async () => {
    const S = await loaded();
    const [id] = await contacts(S, 1);
    expect(await erase(S, "--id", id!, ...CONFIRM)).toBe(0);
    expect(await contactExists(S, id!)).toBe(false);
    expect(await ledgerCount(target.pool, ORG)).toBe(1);
    expect(logs).toContain("archive erase: erased - 1 records erased, 1 ledgered (0 already)");
  });

  it("a_record_with_detail_records_is_refused_without_cascade", async () => {
    const S = await loaded();
    const [account] = await ids(
      `SELECT a."id" AS v FROM ${tbl(S, "Account")} a WHERE EXISTS (SELECT 1 FROM ${tbl(S, "Project__c")} p WHERE p.${col("Project__c", "Account__c")} = a."id") ORDER BY a."id" LIMIT 1`,
    );
    const before = await tableCounts(target.pool, S);
    expect(await erase(S, "--id", account!, ...CONFIRM)).toBe(1);
    expect(errors.join("\n")).toContain("--cascade");
    expect(await tableCounts(target.pool, S)).toEqual(before);
    expect(await ledgerCount(target.pool, ORG)).toBe(0);

    clear();
    expect(await erase(S, "--id", account!, "--cascade", ...CONFIRM)).toBe(0);
    expect(await ledgerCount(target.pool, ORG)).toBeGreaterThan(1);
  });

  it("ids_file_input_reports_bad_lines_by_number_only", async () => {
    const S = await loaded();
    const [a, b] = await contacts(S, 2);
    const dir = await mkdtemp(join(tmpdir(), "orglet-cli-erase-"));
    dirs.push(dir);
    const file = join(dir, "subjects-list.txt");
    const body = (line5: string): string => `# subjects\r\n\r\n${a!.slice(0, 15)}\r\n${b!}\r\n${line5}\r\n`;
    await writeFile(file, body("not-an-id"));
    expect(await erase(S, "--ids-file", file)).toBe(1);
    expect(errors.join("\n")).toContain("line 5 of --ids-file");
    expect(allOutput()).not.toContain("not-an-id");
    expect(allOutput()).not.toContain(file);
    expect(allOutput()).not.toContain("subjects-list");

    clear();
    await writeFile(file, `${body("# fixed").trimEnd()}\r\n`);
    expect(await erase(S, "--ids-file", file)).toBe(0);
    expect(allOutput()).toContain("named 2");

    clear();
    expect(await erase(S, "--ids-file", join(dir, "missing.txt"))).toBe(1);
    expect(errors.join("\n")).toContain("cannot read --ids-file");
  });

  it("live_orgs_unloaded_archives_unknown_prefixes_and_custom_metadata_are_refused", async () => {
    const S = await loaded();
    const [id] = await contacts(S, 1);

    expect(await erase(newSchema(), "--id", id!)).toBe(1);
    expect(errors.join("\n")).toContain("live org");

    clear();
    const T = newSchema();
    await createTestArchiveOrg(target.pool, { project: ACME, orgSchema: T });
    expect(await erase(T, "--id", id!)).toBe(1);
    expect(errors.join("\n")).toContain("load state");

    clear();
    const unknown = toCaseSafeId("zzz" + "0".repeat(12));
    expect(await erase(S, "--id", unknown)).toBe(1);
    expect(allOutput()).not.toContain(unknown);
    expect(allOutput()).not.toContain(unknown.slice(0, 15));

    clear();
    const M = newSchema();
    await createTestArchiveOrg(target.pool, { project: CMDT, orgSchema: M });
    await markArchiveLoaded(target.pool, M, "2026-01-01T00:00:00.000Z");
    const mdtId = (await target.pool.query<{ id: string }>(`SELECT "id" FROM ${quote(M)}.${quote("support_tier__mdt")} LIMIT 1`)).rows[0]?.id ?? "";
    expect(mdtId).not.toBe("");
    expect(await main(["archive", "erase", "--project", CMDT, "--db", target.url, "--org-schema", M, "--id", mdtId, "--org-id", ORG])).toBe(1);
    expect(errors.join("\n")).toContain("custom metadata");
    expect(allOutput()).not.toContain(mdtId.slice(0, 15));
  });

  it("the_ledger_survives_reset_and_a_cli_reload_skips_the_erased_record", async () => {
    const S = await loaded();
    const [id] = await contacts(S, 1);
    const total = await contactCount(S);
    expect(await erase(S, "--id", id!, ...CONFIRM)).toBe(0);

    expect(await main(["reset", "--db", target.url, "--org-schema", S, "--drop-prefixes", "--confirm-archive-reset"])).toBe(0);
    expect(await ledgerCount(target.pool, ORG)).toBe(1);

    clear();
    const S2 = newSchema();
    await load(S2);
    expect(await contactExists(S2, id!)).toBe(false);
    expect(await contactCount(S2)).toBe(total - 1);
    expect(logs.join("\n")).toContain("Contact: 1 records in the backup not loaded");

    clear();
    expect(await main(["check", "--project", ACME, "--db", target.url, "--org-schema", S2, "--json"])).toBe(0);
    expect((JSON.parse(logs[0] ?? "") as { orgMode: { erased: number } }).orgMode.erased).toBe(1);
  });

  it("no_output_contains_an_erased_id_or_value", async () => {
    const S = await loaded();
    const [first, second] = await contacts(S, 2);
    const marker = `MARKER_${randomBytes(6).toString("hex")}`;
    await target.pool.query(`UPDATE ${tbl(S, "Contact")} SET ${col("Contact", "LastName")} = $1, ${col("Contact", "Email")} = $2 WHERE "id" = ANY($3)`, [marker, `${marker}@example.invalid`, [first, second]]);
    const flow: string[][] = [
      ["--id", first!],
      ["--id", first!, "--summary"],
      ["--id", first!, "--json"],
      ["--id", first!, "--confirm-erase", "--reason", "CASE-7"],
      ["--id", first!, ...CONFIRM, "--json"],
      ["--id", second!, ...CONFIRM],
      ["--id", first!, ...CONFIRM],
    ];
    const codes: number[] = [];
    for (const args of flow) codes.push(await erase(S, ...args));
    expect(codes).toEqual([0, 0, 0, 1, 0, 0, 0]);
    const out = allOutput();
    for (const id of [first!, second!]) {
      expect(out).not.toContain(id.slice(0, 15));
      expect(out).not.toContain(id);
    }
    expect(out).not.toContain(marker);
    expect(out).not.toContain("CASE-7");
  });

  it("an_archive_loaded_before_phase_19_needs_org_id_once", async () => {
    const T = newSchema();
    const ORG4 = randomOrgId();
    extraOrgs.push(ORG4);
    await createTestArchiveOrg(target.pool, { project: ACME, orgSchema: T });
    const id = toCaseSafeId("003000000000ZZZ");
    await insertRows(target.pool, T, "contact", [{ id, isdeleted: false, lastname: "Gone" }]);
    await markArchiveLoaded(target.pool, T, "2026-01-01T00:00:00.000Z");

    expect(await erase(T, "--id", id, ...CONFIRM)).toBe(1);
    expect(errors.join("\n")).toContain("--org-id");

    clear();
    expect(await erase(T, "--id", id, ...CONFIRM, "--org-id", ORG4)).toBe(0);
    expect(await ledgerCount(target.pool, ORG4)).toBe(1);

    clear();
    expect(await erase(T, "--id", id, ...CONFIRM)).toBe(0);
  });
});
