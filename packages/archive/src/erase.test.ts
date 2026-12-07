/** Archive erase (Phase 19 ERASE-01/02): the Id-list parser, then the erase pipeline on a loaded copy of examples/acme-archive. */
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dropBulkJobs } from "@orglet/api";
import { DmlEngine, runQuery } from "@orglet/engine";
import { freezeSchema, loadOrgSchema, type BuildResult, type OrgSchema } from "@orglet/metadata";
import { ARCHIVE_READER, columnName, markArchiveLoaded, quote, readOrgMode, tableName, toCaseSafeId } from "@orglet/schema";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createTestArchiveOrg, dropLedgerRows, dropTestArchiveOrg, insertRows, ledgerCount } from "../../../test/archive.js";
import { openTestDb, type TestDb } from "../../../test/db.js";
import { FIXTURE_STORE_ROOT, openFixtureIndex } from "../../../test/heimdall.js";
import { randomOrgId } from "../../../test/ids.js";
import { ERASE_OPERATOR_PATTERN, ERASE_REASON_PATTERN, ArchiveEraseError, eraseArchive, parseEraseIds, type EraseOptions, type EraseReport } from "./erase.js";
import { loadArchive } from "./load.js";
import { FsObjectStore, type StoreLocation } from "./objectstore.js";

const ACME = fileURLToPath(new URL("../../../examples/acme/", import.meta.url));
const CMDT = fileURLToPath(new URL("../../../conformance/cmdt-check/project/", import.meta.url));
const location: StoreLocation = { kind: "fs", root: FIXTURE_STORE_ROOT };

const ID_A = toCaseSafeId("003000000000000");
const ID_B = toCaseSafeId("003000000000001");

describe("parseEraseIds", () => {
  it("ids_file_lines_are_trimmed_and_blank_and_comment_lines_skipped", () => {
    const parsed = parseEraseIds([], `\uFEFF# subjects\r\n${ID_A}\r\n\r\n  ${ID_B}  \n# end\n`);
    expect(parsed.ids.map((i) => i.id)).toEqual([ID_A, ID_B]);
    expect(parsed.ids[1]?.where).toBe("line 4 of --ids-file");
  });

  it("fifteen_and_eighteen_character_spellings_collapse_to_one_canonical_id", () => {
    const parsed = parseEraseIds([ID_A.slice(0, 15)], `${ID_A}\n`);
    expect(parsed.ids).toHaveLength(1);
    expect(parsed.ids[0]?.id).toBe(ID_A);
    expect(parsed.duplicates).toBe(1);
  });

  it("an_invalid_line_aborts_naming_only_its_position", () => {
    let message = "";
    try {
      parseEraseIds([ID_A, "0031234"], `${ID_B}\n\nnot-an-id\n`);
    } catch (err) {
      expect(err).toBeInstanceOf(ArchiveEraseError);
      message = (err as Error).message;
    }
    expect(message).toContain("line 3 of --ids-file");
    expect(message).toContain("--id argument 2");
    expect(message).not.toContain("not-an-id");
    expect(message).not.toContain("0031234");
  });

  it("no_ids_is_refused", () => {
    expect(() => parseEraseIds([], "# only a comment\n")).toThrow(/no Ids given/);
  });

  it("reason_and_operator_patterns", () => {
    for (const ok of ["JIRA-1234", "GDPR/2026#17"]) expect(ERASE_REASON_PATTERN.test(ok)).toBe(true);
    for (const bad of ["two words", "", "-lead", "a".repeat(65)]) expect(ERASE_REASON_PATTERN.test(bad)).toBe(false);
    expect(ERASE_OPERATOR_PATTERN.test("ops@example.invalid")).toBe(true);
    expect(ERASE_REASON_PATTERN.test("ops@example.invalid")).toBe(false);
  });
});

describe("eraseArchive on the loaded fixture", () => {
  const ORG = randomOrgId();
  let target: TestDb;
  let index: TestDb;
  let store: FsObjectStore;
  let build: BuildResult;
  let schema: OrgSchema;
  const schemas: string[] = [];

  beforeAll(async () => {
    target = await openTestDb();
    index = await openFixtureIndex({ orgId: ORG });
    store = new FsObjectStore(FIXTURE_STORE_ROOT);
    build = await loadOrgSchema({ projectDir: ACME });
    schema = freezeSchema(build).schema;
  });

  afterEach(async () => {
    await dropLedgerRows(target.pool, ORG);
  });

  afterAll(async () => {
    for (const s of schemas) await dropTestArchiveOrg(target.pool, s);
    await index.close();
    await target.close();
  });

  const freshName = (prefix: string): string => {
    const s = `${prefix}_${randomBytes(4).toString("hex")}`;
    schemas.push(s);
    return s;
  };

  async function loadedOrg(): Promise<string> {
    const S = freshName("erase");
    const report = await loadArchive(target.pool, build, { orgSchema: S, index: index.pool, store, location });
    expect(report.state).toBe("loaded");
    return S;
  }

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

  async function one(sql: string, params: unknown[] = []): Promise<string> {
    const res = await target.pool.query<{ v: string }>(sql, params);
    const v = res.rows[0]?.v;
    if (v === undefined) throw new Error("expected one row");
    return v;
  }
  const count = async (sql: string, params: unknown[] = []): Promise<number> => Number(await one(sql, params));

  /** md5 of every table's rows in id order; __mdt tables by row count only (seeded, not loaded). */
  async function tableHashes(S: string): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    const tables = await target.pool.query<{ table_name: string }>("SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_type = 'BASE TABLE' ORDER BY table_name", [S]);
    for (const { table_name: t } of tables.rows) {
      const from = `${quote(S)}.${quote(t)}`;
      out[t] = t.endsWith("__mdt")
        ? `count:${await one(`SELECT count(*)::text AS v FROM ${from}`)}`
        : await one(`SELECT md5(coalesce(string_agg(t::text, E'\\n' ORDER BY t.id), '')) AS v FROM ${from} t`);
    }
    return out;
  }

  async function erase(S: string, ids: string[], over: Partial<EraseOptions> = {}): Promise<EraseReport> {
    return eraseArchive(target.pool, build, {
      orgSchema: S,
      ids: parseEraseIds(ids).ids,
      cascade: false,
      dryRun: false,
      reason: "TICKET-1",
      operator: "ops@example.invalid",
      purgeBulkJobs: dropBulkJobs,
      ...over,
    });
  }

  const activeContact = async (S: string): Promise<string> => one(`SELECT "id" AS v FROM ${tbl(S, "Contact")} WHERE "isdeleted" = false ORDER BY "id" LIMIT 1`);
  const accountWithProjects = async (S: string): Promise<string> =>
    one(`SELECT a."id" AS v FROM ${tbl(S, "Account")} a WHERE EXISTS (SELECT 1 FROM ${tbl(S, "Project__c")} p WHERE p.${col("Project__c", "Account__c")} = a."id") ORDER BY a."id" LIMIT 1`);

  async function detailCounts(S: string, account: string): Promise<{ p: number; m: number }> {
    const p = await count(`SELECT count(*)::text AS v FROM ${tbl(S, "Project__c")} WHERE ${col("Project__c", "Account__c")} = $1`, [account]);
    const m = await count(
      `SELECT count(*)::text AS v FROM ${tbl(S, "Milestone__c")} WHERE ${col("Milestone__c", "Project__c")} IN (SELECT "id" FROM ${tbl(S, "Project__c")} WHERE ${col("Project__c", "Account__c")} = $1)`,
      [account],
    );
    return { p, m };
  }

  it("an_erased_record_is_gone_from_query_and_queryall_and_no_other_row_changes", async () => {
    const S = await loadedOrg();
    const id = await activeContact(S);
    const contact = tbl(S, "Contact");
    const othersBefore = await one(`SELECT md5(coalesce(string_agg(t::text, E'\\n' ORDER BY t.id), '')) AS v FROM ${contact} t WHERE t.id <> $1`, [id]);
    const countBefore = await count(`SELECT count(*)::text AS v FROM ${contact}`);
    const before = await tableHashes(S);

    const report = await erase(S, [id]);
    expect(report.abort).toBeNull();
    expect(report.state).toBe("erased");
    expect(report.objects.find((o) => o.object === "Contact")).toEqual({ object: "Contact", named: 1, erased: 1, ledgered: 1, alreadyLedgered: 0, notPresent: 0, cascaded: 0 });

    const engine = new DmlEngine(target.pool, schema, { orgSchema: S, mode: "archive" });
    const session = { userId: ARCHIVE_READER.userId, organizationId: ORG, profileId: ARCHIVE_READER.profileId };
    const ids = (page: Awaited<ReturnType<typeof runQuery>>): unknown[] => page.records.map((r) => r["Id"]);
    expect(ids(await runQuery(engine, session, "SELECT Id FROM Contact"))).not.toContain(id);
    expect(ids(await runQuery(engine, session, "SELECT Id FROM Contact", { includeDeleted: true }))).not.toContain(id);

    const after = await tableHashes(S);
    for (const t of Object.keys(before)) if (!t.includes("contact") || t.endsWith("contactrole")) expect(after[t], t).toBe(before[t]);
    expect(await count(`SELECT count(*)::text AS v FROM ${contact}`)).toBe(countBefore - 1);
    expect(await one(`SELECT md5(coalesce(string_agg(t::text, E'\\n' ORDER BY t.id), '')) AS v FROM ${contact} t WHERE t.id <> $1`, [id])).toBe(othersBefore);
  });

  it("a_record_in_the_recycle_bin_is_erased_too", async () => {
    const S = await loadedOrg();
    const id = await one(`SELECT "id" AS v FROM ${tbl(S, "Contact")} WHERE "isdeleted" = true LIMIT 1`);
    const report = await erase(S, [id]);
    expect(report.state).toBe("erased");
    const engine = new DmlEngine(target.pool, schema, { orgSchema: S, mode: "archive" });
    const session = { userId: ARCHIVE_READER.userId, organizationId: ORG, profileId: ARCHIVE_READER.profileId };
    const page = await runQuery(engine, session, "SELECT Id FROM Contact", { includeDeleted: true });
    expect(page.records.map((r) => r["Id"])).not.toContain(id);
  });

  it("the_ledger_row_holds_ids_and_bookkeeping_only", async () => {
    const S = await loadedOrg();
    const id = await activeContact(S);
    expect((await erase(S, [id])).state).toBe("erased");
    const rows = await target.pool.query<Record<string, unknown>>('SELECT * FROM "_orglet"."erasure_ledger" WHERE source_org_id = $1', [ORG.slice(0, 15)]);
    expect(rows.rows).toHaveLength(1);
    const row = rows.rows[0] ?? {};
    expect(row["record_id"]).toBe(id);
    expect(row["object_name"]).toBe("Contact");
    expect(row["reason"]).toBe("TICKET-1");
    expect(row["operator"]).toBe("ops@example.invalid");
    expect(row["org_schema"]).toBe(S);
    expect(row["erased_at"]).not.toBeNull();
    expect(Object.keys(row).sort()).toEqual(["erased_at", "object_name", "operator", "org_schema", "reason", "record_id", "source_org_id"]);
  });

  it("a_record_with_detail_records_is_refused_without_cascade_and_nothing_changes", async () => {
    const S = await loadedOrg();
    const account = await accountWithProjects(S);
    const { p, m } = await detailCounts(S, account);
    const before = await tableHashes(S);
    const report = await erase(S, [account]);
    expect(report.state).toBe("refused");
    expect(report.abort?.hint).toBe("cascade");
    expect(report.blockingChildren).toEqual([...(m > 0 ? [{ object: "Milestone__c", count: m }] : []), { object: "Project__c", count: p }]);
    expect(await tableHashes(S)).toEqual(before);
    expect(await ledgerCount(target.pool, ORG)).toBe(0);
  });

  it("cascade_erases_detail_records_recursively_ledgers_each_and_counts_kept_references", async () => {
    const S = await loadedOrg();
    const account = await accountWithProjects(S);
    const { p, m } = await detailCounts(S, account);
    const c = await count(`SELECT count(*)::text AS v FROM ${tbl(S, "Contact")} WHERE ${col("Contact", "AccountId")} = $1`, [account]);

    const report = await erase(S, [account], { cascade: true });
    expect(report.abort).toBeNull();
    expect(report.state).toBe("erased");
    expect(await count(`SELECT count(*)::text AS v FROM ${tbl(S, "Account")} WHERE "id" = $1`, [account])).toBe(0);
    expect(await count(`SELECT count(*)::text AS v FROM ${tbl(S, "Project__c")} WHERE ${col("Project__c", "Account__c")} = $1`, [account])).toBe(0);
    expect(await ledgerCount(target.pool, ORG)).toBe(1 + p + m);
    expect(report.objects.find((o) => o.object === "Project__c")?.cascaded).toBe(p);
    expect(report.objects.find((o) => o.object === "Milestone__c")?.cascaded ?? 0).toBe(m);
    if (c > 0) {
      expect(report.references).toContainEqual({ object: "Contact", field: "AccountId", count: c });
      expect(await count(`SELECT count(*)::text AS v FROM ${tbl(S, "Contact")} WHERE ${col("Contact", "AccountId")} = $1`, [account])).toBe(c);
    }
  });

  it("a_dry_run_reports_the_plan_and_writes_nothing", async () => {
    const S = await loadedOrg();
    const account = await accountWithProjects(S);
    const { p, m } = await detailCounts(S, account);
    const before = await tableHashes(S);
    const report = await erase(S, [account], { cascade: true, dryRun: true });
    expect(report.state).toBe("planned");
    expect(report.totals.erased).toBeGreaterThanOrEqual(1 + p + m);
    expect(report.bulkJobsPurged).toBeNull();
    expect(await tableHashes(S)).toEqual(before);
    expect(await ledgerCount(target.pool, ORG)).toBe(0);
    const bare = await erase(S, [account], { cascade: true, dryRun: true, reason: undefined as never, operator: undefined as never });
    expect(bare.state).toBe("planned");
    expect(bare.totals).toEqual(report.totals);
  });

  it("a_failure_inside_the_transaction_leaves_rows_ledger_and_bulk_jobs_unchanged", async () => {
    const S = await loadedOrg();
    const id = await activeContact(S);
    const before = await tableHashes(S);
    const report = await erase(S, [id], { purgeBulkJobs: () => Promise.reject(new Error(`boom ${id}`)) });
    expect(report.state).toBe("failed");
    expect(report.abort?.reason).toBe("unexpected Error");
    expect(JSON.stringify(report)).not.toContain(id);
    expect(await tableHashes(S)).toEqual(before);
    expect(await ledgerCount(target.pool, ORG)).toBe(0);
  });

  it("an_id_not_in_the_org_is_ledgered_and_counted", async () => {
    const S = await loadedOrg();
    const absent = toCaseSafeId("003ZZZZZZZZZZZZ");
    const report = await erase(S, [absent]);
    expect(report.state).toBe("erased");
    expect(report.objects.find((o) => o.object === "Contact")).toMatchObject({ notPresent: 1, erased: 0, ledgered: 1 });
    expect(await ledgerCount(target.pool, ORG)).toBe(1);
  });

  it("erasing_again_adds_no_ledger_row", async () => {
    const S = await loadedOrg();
    const id = await activeContact(S);
    expect((await erase(S, [id])).state).toBe("erased");
    const second = await erase(S, [id]);
    expect(second.objects.find((o) => o.object === "Contact")).toMatchObject({ erased: 0, notPresent: 1, ledgered: 0, alreadyLedgered: 1 });
    expect(await ledgerCount(target.pool, ORG)).toBe(1);
  });

  it("refusals_happen_before_any_write", async () => {
    const S = await loadedOrg();
    const id = await activeContact(S);
    const before = await tableHashes(S);
    const ledgerBefore = await ledgerCount(target.pool, ORG);
    const unchanged = async (): Promise<void> => {
      expect(await tableHashes(S)).toEqual(before);
      expect(await ledgerCount(target.pool, ORG)).toBe(ledgerBefore);
    };

    const live = await erase(freshName("erase_live"), [id]);
    expect(live.state).toBe("refused");
    expect(live.abort?.reason).toContain("live org");

    const T = freshName("erase_unloaded");
    await createTestArchiveOrg(target.pool, { project: ACME, orgSchema: T });
    const unloaded = await erase(T, [id]);
    expect(unloaded.state).toBe("refused");
    expect(unloaded.abort?.reason).toContain("never loaded");

    const unknown = toCaseSafeId("zzz" + "0".repeat(12));
    const badPrefix = await erase(S, [unknown]);
    expect(badPrefix.state).toBe("refused");
    expect(badPrefix.abort?.reason).toContain("--id argument 1");
    expect(badPrefix.abort?.reason).not.toContain(unknown);
    await unchanged();

    // Custom metadata rows are seeded from the retrieve, never loaded: a CMDT project's own archive org supplies a real __mdt Id.
    const M = freshName("erase_mdt");
    const cmdt = await createTestArchiveOrg(target.pool, { project: CMDT, orgSchema: M });
    await markArchiveLoaded(target.pool, M, "2026-01-01T00:00:00.000Z");
    const mdtId = (await target.pool.query<{ id: string }>(`SELECT "id" FROM ${quote(M)}.${quote("support_tier__mdt")} LIMIT 1`)).rows[0]?.id ?? "";
    expect(mdtId).not.toBe("");
    const mdtBefore = await one(`SELECT count(*)::text AS v FROM ${quote(M)}.${quote("support_tier__mdt")}`);
    const mdt = await eraseArchive(target.pool, cmdt.build, {
      orgSchema: M,
      ids: parseEraseIds([mdtId]).ids,
      cascade: false,
      dryRun: false,
      reason: "TICKET-1",
      operator: "ops",
      orgId: ORG,
      purgeBulkJobs: dropBulkJobs,
    });
    expect(mdt.state).toBe("refused");
    expect(mdt.abort?.reason).toContain("custom metadata");
    expect(mdt.abort?.reason).not.toContain(mdtId);
    expect(await one(`SELECT count(*)::text AS v FROM ${quote(M)}.${quote("support_tier__mdt")}`)).toBe(mdtBefore);
    await unchanged();

    const noReason = await erase(S, [id], { reason: undefined as never });
    expect(noReason.state).toBe("refused");
    expect(noReason.abort?.reason).toContain("--reason");
    const badReason = await erase(S, [id], { reason: "two words" });
    expect(badReason.state).toBe("refused");
    expect(badReason.abort?.reason).not.toContain("two words");
    await unchanged();
  });

  it("an_archive_without_a_recorded_source_org_needs_org_id_and_records_it", async () => {
    const ORG2 = randomOrgId();
    const T = freshName("erase_noorg");
    try {
      await createTestArchiveOrg(target.pool, { project: ACME, orgSchema: T });
      const id = toCaseSafeId("003000000000ZZZ");
      await insertRows(target.pool, T, "contact", [{ id, isdeleted: false, lastname: "Gone" }]);
      await markArchiveLoaded(target.pool, T, "2026-01-01T00:00:00.000Z");

      const missing = await erase(T, [id]);
      expect(missing.state).toBe("refused");
      expect(missing.abort?.hint).toBe("org-id");
      expect(await ledgerCount(target.pool, ORG2)).toBe(0);

      const done = await erase(T, [id], { orgId: ORG2 });
      expect(done.abort).toBeNull();
      expect(done.state).toBe("erased");
      expect((await readOrgMode(target.pool, T)).sourceOrgId).toBe(ORG2);
      expect(await ledgerCount(target.pool, ORG2)).toBe(1);

      const other = await erase(T, [id], { orgId: randomOrgId() });
      expect(other.state).toBe("refused");
      expect(other.abort?.hint).toBe("org-id");
    } finally {
      await dropLedgerRows(target.pool, ORG2);
    }
  });
});
