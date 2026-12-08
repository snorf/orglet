/**
 * `orglet archive load` end to end, in-process: the fixture index lives in its own pglite instance, the target is the ordinary test
 * database. Cases that edit the backup do so on a private copy of the fixture store. Output is captured from the console.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { cp, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseBulkCsv } from "@orglet/archive";
import { freezeSchema, loadOrgSchema } from "@orglet/metadata";
import { normalizeId, readOrgMode } from "@orglet/schema";
import { dropTestArchiveOrg } from "../../../test/archive.js";
import { openTestDb, type TestDb } from "../../../test/db.js";
import { FIXTURE_STORE_ROOT, openFixtureIndex } from "../../../test/heimdall.js";
import { startS3Stub } from "../../../test/s3stub.js";
import { main, prepareUp, type UpOptions } from "./main.js";

const ACME = fileURLToPath(new URL("../../../examples/acme/", import.meta.url));

let target: TestDb;
let index: TestDb;
let logs: string[] = [];
let warns: string[] = [];
let errors: string[] = [];
const schemas: string[] = [];
const dirs: string[] = [];

const newSchema = (): string => {
  const s = `cli_${randomBytes(4).toString("hex")}`;
  schemas.push(s);
  return s;
};
const upOptions = (): UpOptions => ({ force: false, auth: { mode: "permissive" }, importMode: false, keyPrefixesFile: undefined, logger: false });

function load(S: string, extra: string[] = [], opts: { index?: boolean; store?: string | null } = {}): Promise<number> {
  const store = opts.store === undefined ? FIXTURE_STORE_ROOT : opts.store;
  return main([
    "archive", "load", "--project", ACME, "--db", target.url, "--org-schema", S,
    ...(opts.index === false ? [] : ["--index", index.url]),
    ...(store === null ? [] : ["--store", store]),
    ...extra,
  ]);
}

const allOutput = (): string => [...logs, ...warns, ...errors].join("\n");

async function storeCopy(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "orglet-cli-load-"));
  dirs.push(dir);
  await cp(FIXTURE_STORE_ROOT, dir, { recursive: true });
  return dir;
}

async function csvKeys(object: string): Promise<string[]> {
  const r = await index.pool.query<{ s3path: string }>(
    "SELECT DISTINCT c.s3path FROM objects o JOIN csvfiles c ON c.csv_id = o.csv_id WHERE o.object_name = $1 ORDER BY 1",
    [object],
  );
  return r.rows.map((x) => x.s3path);
}

function writeBulkCsv(header: readonly string[], rows: readonly (readonly string[])[]): string {
  const cell = (c: string): string => (/[,"\n]/.test(c) ? `"${c.replaceAll('"', '""')}"` : c);
  return [header, ...rows].map((r) => `${r.map(cell).join(",")}\n`).join("");
}

/** Rewrites every Contact CSV in the copy: `edit` gets the header and rows and returns the new ones. */
async function editContactCsvs(dir: string, edit: (header: string[], rows: string[][]) => { header: string[]; rows: string[][] }): Promise<void> {
  for (const key of await csvKeys("Contact")) {
    const csv = parseBulkCsv(await readFile(join(dir, key), "utf8"));
    const out = edit([...csv.header], csv.rows.map((r) => [...r]));
    await writeFile(join(dir, key), writeBulkCsv(out.header, out.rows));
  }
}

beforeAll(async () => {
  target = await openTestDb();
  index = await openFixtureIndex();
});

afterAll(async () => {
  for (const s of schemas) await dropTestArchiveOrg(target.pool, s);
  for (const d of dirs) await rm(d, { recursive: true, force: true });
  await index.close();
  await target.close();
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
  vi.unstubAllEnvs();
});

describe("orglet archive load", () => {
  it("archive_load_loads_the_fixture_and_reports_per_object", async () => {
    expect(await load(newSchema())).toBe(0);
    expect(logs.some((l) => l.startsWith("  Contact  loaded "))).toBe(true);
    const verdict = logs.at(-1) ?? "";
    expect(verdict).toContain("loaded");
    expect(verdict).toContain("68 records");
  });

  it("the_index_url_can_come_from_the_environment", async () => {
    vi.stubEnv("ORGLET_ARCHIVE_INDEX_URL", index.url);
    expect(await load(newSchema(), [], { index: false })).toBe(0);
    expect(allOutput()).not.toContain(index.url);
  });

  it("summary_mode_prints_no_object_or_field_names_and_no_warning_lines", async () => {
    expect(await load(newSchema(), ["--summary"])).toBe(0);
    for (const name of ["Contact", "Account", "Project__c", "Milestone__c", "Opportunity"]) expect(logs.join("\n")).not.toContain(name);
    expect(warns.filter((w) => w.startsWith("warning:"))).toEqual([]);
    expect(logs.at(-1)).toContain("68 records");
  });

  it("json_mode_prints_one_parseable_document", async () => {
    expect(await load(newSchema(), ["--json"])).toBe(0);
    expect(logs).toHaveLength(1);
    const doc = JSON.parse(logs[0] ?? "") as { totals: { loaded: number } };
    expect(doc.totals.loaded).toBe(68);

    logs = [];
    expect(await load(newSchema(), ["--json", "--summary"])).toBe(0);
    expect(logs).toHaveLength(1);
    const summary = JSON.parse(logs[0] ?? "") as Record<string, unknown>;
    expect(summary).toHaveProperty("areas");
    expect(summary).not.toHaveProperty("objects");

    logs = [];
    expect(await load(newSchema(), ["--json", "--quiet"])).toBe(0);
    expect(logs).toHaveLength(1);
  });

  it("a_failed_load_exits_1_and_up_refuses_the_org", async () => {
    const S = newSchema();
    const dir = await storeCopy();
    const [key] = await csvKeys("Contact");
    await rm(join(dir, key ?? ""));
    expect(await load(S, [], { store: dir })).toBe(1);
    const err = errors.join("\n");
    expect(err).toContain("error: ");
    expect(err).toContain(`orglet reset --org-schema ${S} --confirm-archive-reset`);
    expect(await prepareUp({ db: target.url, orgSchema: S, project: ACME, quiet: true }, upOptions())).toBe(1);
  });

  it("the_fixture_loads_from_an_s3_compatible_endpoint", async () => {
    vi.stubEnv("AWS_ACCESS_KEY_ID", "test");
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", "test");
    vi.stubEnv("AWS_REGION", "us-east-1");
    const objects = new Map<string, Buffer>();
    for (const rel of await readdir(FIXTURE_STORE_ROOT, { recursive: true, withFileTypes: true })) {
      if (!rel.isFile()) continue;
      const full = join(rel.parentPath, rel.name);
      objects.set(full.slice(FIXTURE_STORE_ROOT.length + 1), await readFile(full));
    }
    const stub = await startS3Stub({ bucket: "bkt", objects, pageSize: 7 });
    try {
      const S = newSchema();
      expect(await load(S, ["--s3-endpoint", stub.endpoint], { store: "s3://bkt" })).toBe(0);
      expect(logs.at(-1)).toContain("68 records");
      const mode = await readOrgMode(target.pool, S);
      expect(mode.blobStore?.kind).toBe("s3");
      expect(allOutput()).not.toContain(stub.endpoint);
    } finally {
      await stub.close();
    }
  });

  it("a_loaded_archive_is_served_by_up", async () => {
    const S = newSchema();
    expect(await load(S)).toBe(0);
    const prepared = await prepareUp({ db: target.url, orgSchema: S, project: ACME, quiet: true }, upOptions());
    if (typeof prepared === "number") throw new Error(`prepareUp returned ${prepared}: ${errors.join(" / ")}`);
    try {
      expect(prepared.mode.loadState).toBe("loaded");
    } finally {
      await prepared.app.close();
      await prepared.pool.end();
    }
  });

  it("a_non_empty_target_is_refused_with_the_reset_pointer", async () => {
    const S = newSchema();
    expect(await load(S)).toBe(0);
    logs = [];
    errors = [];
    expect(await load(S)).toBe(1);
    expect(errors.join("\n")).toContain("--confirm-archive-reset");
  });

  it("missing_index_or_store_is_a_usage_error", async () => {
    vi.stubEnv("ORGLET_ARCHIVE_INDEX_URL", "");
    expect(await load(newSchema(), [], { index: false })).toBe(1);
    expect(errors.join("\n")).toContain("--index");
    expect(errors.join("\n")).toContain("ORGLET_ARCHIVE_INDEX_URL");
    errors = [];
    expect(await load(newSchema(), [], { store: null })).toBe(1);
    expect(errors.join("\n")).toContain("--store");
    errors = [];
    expect(await load(newSchema(), ["--sink", "bogus"])).toBe(1);
    expect(errors.join("\n")).toContain("--sink");
  });

  it("an_unknown_archive_subcommand_is_refused", async () => {
    expect(await main(["archive", "restore"])).toBe(1);
    expect(errors.join("\n")).toContain("unknown archive command: restore");
  });

  it("strict_turns_warnings_into_exit_1", async () => {
    const dir = await storeCopy();
    await editContactCsvs(dir, (header, rows) => ({ header: [...header, "Legacy_Col__c"], rows: rows.map((r) => [...r, "x"]) }));
    expect(await load(newSchema(), ["--strict"], { store: dir })).toBe(1);
    expect(warns.some((w) => w.startsWith("warning: UNSUPPORTED:archive-column"))).toBe(true);
    warns = [];
    expect(await load(newSchema(), [], { store: dir })).toBe(0);
    expect(warns.some((w) => w.startsWith("warning: UNSUPPORTED:archive-column"))).toBe(true);
  });

  it("no_cell_value_or_record_id_appears_in_any_output_mode", async () => {
    const schema = freezeSchema(await loadOrgSchema({ projectDir: ACME })).schema;
    const contact = schema.getObject("Contact");
    const picklist = contact?.fields.find((f) => f.type === "Picklist" && (f.picklist?.values.length ?? 0) > 0);
    if (!picklist) throw new Error("no Contact picklist in the acme project");
    const ok = await storeCopy();
    await editContactCsvs(ok, (header, rows) => {
      const date = header.indexOf("Birthdate");
      const pick = header.indexOf(picklist.name);
      if (date < 0 || pick < 0) throw new Error("Contact CSV lacks Birthdate or the picklist column");
      return { header: [...header, "Legacy_Col__c"], rows: rows.map((r) => Object.assign([...r, "SENTINEL-c2"], { [date]: "SENTINEL-c1", [pick]: "SENTINEL-c3" })) };
    });
    const truncated = await storeCopy();
    const [accountKey] = await csvKeys("Account");
    const csv = parseBulkCsv(await readFile(join(truncated, accountKey ?? ""), "utf8"));
    const rows = csv.rows.map((r) => [...r]);
    const last = rows.at(-1);
    if (!last) throw new Error("empty Account CSV");
    last[last.length - 1] = "SENTINEL-c4";
    await writeFile(join(truncated, accountKey ?? ""), writeBulkCsv(csv.header, rows).slice(0, -1));

    const runs: [string, string[], string][] = [
      ["default", [], ok],
      ["summary", ["--summary"], ok],
      ["json", ["--json"], ok],
      ["json-summary", ["--json", "--summary"], ok],
      ["truncated-default", [], truncated],
      ["truncated-json", ["--json"], truncated],
    ];
    const seen: string[] = [];
    for (const [label, flags, dir] of runs) {
      logs = [];
      warns = [];
      errors = [];
      const code = await load(newSchema(), flags, { store: dir });
      expect(code, label).toBe(dir === ok ? 0 : 1);
      seen.push(allOutput());
    }
    // The success copy really exercised the warning paths this test is about.
    expect(seen[0]).toContain("archive-uncoercible");
    expect(seen[0]).toContain("archive-column");
    expect(seen[4]).toContain("cannot be read to its end");

    const ids = await index.pool.query<{ id: string }>("SELECT DISTINCT id FROM objects WHERE object_name <> 'Organization'");
    const forbidden = new Set<string>();
    for (const { id } of ids.rows) {
      forbidden.add(id);
      forbidden.add(id.slice(0, 15));
      if (id.length === 15) forbidden.add(normalizeId(id) ?? id);
    }
    expect(forbidden.size).toBeGreaterThan(50);
    const text = seen.join("\n");
    expect(text).not.toContain("SENTINEL");
    for (const id of forbidden) expect(text, `record Id ${id.slice(0, 5)}...`).not.toContain(id);
    expect(text).not.toContain(index.url);
    expect(text).not.toContain(target.url);
    expect(text).not.toContain("postgres://");
  });
});

