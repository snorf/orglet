/** Phase 19: what an erase leaves behind and whether a reload brings anything back (RESEARCH P13; D-04, D-07, D-14, D-19). */
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { dropBulkJobs, ensureBulkSchema } from "@orglet/api";
import { freezeSchema, loadOrgSchema, type BuildResult, type OrgSchema } from "@orglet/metadata";
import { columnName, dropOrgMode, markArchiveLoaded, quote, tableName, toCaseSafeId } from "@orglet/schema";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createTestArchiveOrg, dropLedgerRows, dropTestArchiveOrg, insertRows, ledgerCount } from "../../../test/archive.js";
import { openTestDb, type TestDb } from "../../../test/db.js";
import { FIXTURE_STORE_ROOT, openFixtureIndex } from "../../../test/heimdall.js";
import { randomOrgId } from "../../../test/ids.js";
import { ERASE_NOTICES, eraseArchive, parseEraseIds, type EraseOptions, type EraseReport } from "./erase.js";
import { loadArchive } from "./load.js";
import { FsObjectStore, type StoreLocation } from "./objectstore.js";

const ACME = fileURLToPath(new URL("../../../examples/acme/", import.meta.url));
const location: StoreLocation = { kind: "fs", root: FIXTURE_STORE_ROOT };

describe("what an erase leaves behind", () => {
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

  async function loadInto(S: string): Promise<Awaited<ReturnType<typeof loadArchive>>> {
    return loadArchive(target.pool, build, { orgSchema: S, index: index.pool, store, location });
  }
  async function loadedOrg(): Promise<string> {
    const S = freshName("resid");
    expect((await loadInto(S)).state).toBe("loaded");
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
  const column = async (sql: string, params: unknown[] = []): Promise<string[]> => (await target.pool.query<{ v: string }>(sql, params)).rows.map((r) => r.v);

  async function erase(S: string, ids: string[], over: Partial<EraseOptions> = {}): Promise<EraseReport> {
    return eraseArchive(target.pool, build, {
      orgSchema: S,
      ids: parseEraseIds(ids).ids,
      cascade: false,
      dryRun: false,
      reason: "TICKET-2",
      operator: "ops",
      purgeBulkJobs: dropBulkJobs,
      ...over,
    });
  }

  /** An Account with Projects (and the Milestones below them) plus the Ids of all three levels. */
  async function accountTree(S: string): Promise<{ account: string; projects: string[]; milestones: string[] }> {
    const account = await one(
      `SELECT a."id" AS v FROM ${tbl(S, "Account")} a WHERE EXISTS (SELECT 1 FROM ${tbl(S, "Project__c")} p WHERE p.${col("Project__c", "Account__c")} = a."id") ORDER BY a."id" LIMIT 1`,
    );
    const projects = await column(`SELECT "id" AS v FROM ${tbl(S, "Project__c")} WHERE ${col("Project__c", "Account__c")} = $1 ORDER BY "id"`, [account]);
    const milestones = await column(`SELECT "id" AS v FROM ${tbl(S, "Milestone__c")} WHERE ${col("Milestone__c", "Project__c")} = ANY($1::text[]) ORDER BY "id"`, [projects]);
    return { account, projects, milestones };
  }

  async function baseTables(S: string): Promise<string[]> {
    return column("SELECT table_name AS v FROM information_schema.tables WHERE table_schema = $1 AND table_type = 'BASE TABLE' ORDER BY table_name", [S]);
  }

  async function resetOrg(S: string): Promise<void> {
    // What `orglet reset --confirm-archive-reset` does: drop the schema and the mode row.
    await target.pool.query(`DROP SCHEMA ${quote(S)} CASCADE`);
    await dropOrgMode(target.pool, S);
  }

  const insertQueryJob = async (orgSchema: string, id: string, cells: unknown[][]): Promise<void> => {
    await target.pool.query(
      `INSERT INTO "_orglet"."bulk_query_jobs" (org_schema, id, user_id, organization_id, profile_id, operation, object, query, line_ending, column_delimiter, api_version, state)
       VALUES ($1, $2, 'u', 'o', 'p', 'query', 'Contact', 'SELECT Id FROM Contact', 'LF', 'COMMA', '59.0', 'JobComplete')`,
      [orgSchema, id],
    );
    for (const [i, row] of cells.entries()) {
      await target.pool.query(`INSERT INTO "_orglet"."bulk_query_rows" (org_schema, job_id, row_index, cells) VALUES ($1, $2, $3, $4::jsonb)`, [orgSchema, id, i, JSON.stringify(row)]);
    }
  };

  it("a_reload_after_reset_does_not_bring_erased_records_back_in_any_org_schema", async () => {
    const S = await loadedOrg();
    const { account, projects, milestones } = await accountTree(S);
    expect(projects.length).toBeGreaterThan(0);
    expect(milestones.length).toBeGreaterThan(0);
    const erased = [account, ...projects, ...milestones];

    const report = await erase(S, [account], { cascade: true });
    expect(report.state).toBe("erased");
    expect(await ledgerCount(target.pool, ORG)).toBe(erased.length);

    await resetOrg(S);
    const expectedSkips = [
      { object: "Account", count: 1 },
      { object: "Milestone__c", count: milestones.length },
      { object: "Project__c", count: projects.length },
    ];
    const absent = async (name: string): Promise<void> => {
      for (const t of await baseTables(name)) {
        const hits = await count(`SELECT count(*)::text AS v FROM ${quote(name)}.${quote(t)} WHERE "id" = ANY($1::text[])`, [erased]);
        expect(hits, `${name}.${t}`).toBe(0);
      }
    };

    const again = await loadInto(S);
    expect(again.state).toBe("loaded");
    expect(again.ledgerSkipped).toEqual(expectedSkips);
    expect(again.totals.ledgerSkipped).toBe(erased.length);
    await absent(S);

    // D-14: the ledger is keyed by the source org, so a different org schema loaded from the same backup skips the same records.
    const S2 = freshName("resid2");
    const other = await loadInto(S2);
    expect(other.state).toBe("loaded");
    expect(other.ledgerSkipped).toEqual(expectedSkips);
    await absent(S2);
    expect(await ledgerCount(target.pool, ORG)).toBe(erased.length);
  });

  it("an_erase_purges_every_bulk_query_job_of_the_org_and_no_other", async () => {
    await ensureBulkSchema(target.pool);
    const S = await loadedOrg();
    const other = `other_${randomBytes(4).toString("hex")}`;
    const contact = await one(`SELECT "id" AS v FROM ${tbl(S, "Contact")} WHERE "isdeleted" = false ORDER BY "id" LIMIT 1`);
    const rowsOf = async (s: string): Promise<{ jobs: number; rows: number }> => ({
      jobs: await count(`SELECT count(*)::text AS v FROM "_orglet"."bulk_query_jobs" WHERE org_schema = $1`, [s]),
      rows: await count(`SELECT count(*)::text AS v FROM "_orglet"."bulk_query_rows" WHERE org_schema = $1`, [s]),
    });
    try {
      await insertQueryJob(S, "750000000000001AAA", [[contact], [contact, "x"]]);
      await insertQueryJob(other, "750000000000001AAA", [[contact]]);

      const dry = await erase(S, [contact], { dryRun: true });
      expect(dry.state).toBe("planned");
      expect(dry.bulkJobsPurged).toBeNull();
      expect(await rowsOf(S)).toEqual({ jobs: 1, rows: 2 });
      expect(await rowsOf(other)).toEqual({ jobs: 1, rows: 1 });

      const real = await erase(S, [contact]);
      expect(real.state).toBe("erased");
      expect(real.bulkJobsPurged).toBe(1);
      expect(await rowsOf(S)).toEqual({ jobs: 0, rows: 0 });
      expect(await rowsOf(other)).toEqual({ jobs: 1, rows: 1 });
    } finally {
      await dropBulkJobs(target.pool, other);
      await dropBulkJobs(target.pool, S);
    }
  });

  it("a_content_document_id_erases_exactly_that_row", async () => {
    const S = await loadedOrg();
    const versionDoc = col("ContentVersion", "ContentDocumentId");
    const doc = await one(`SELECT ${versionDoc} AS v FROM ${tbl(S, "ContentVersion")} GROUP BY ${versionDoc} HAVING count(*) = 2 ORDER BY 1 LIMIT 1`);
    const versionsBefore = await column(`SELECT "id" AS v FROM ${tbl(S, "ContentVersion")} ORDER BY "id"`);

    const report = await erase(S, [doc]);
    expect(report.abort).toBeNull();
    expect(report.state).toBe("erased");
    expect(report.notices).toContain(ERASE_NOTICES.files);
    expect(await count(`SELECT count(*)::text AS v FROM ${tbl(S, "ContentDocument")} WHERE "id" = $1`, [doc])).toBe(0);
    expect(await column(`SELECT "id" AS v FROM ${tbl(S, "ContentVersion")} ORDER BY "id"`)).toEqual(versionsBefore);
    expect(await ledgerCount(target.pool, ORG)).toBe(1);
  });

  it("a_content_version_id_erases_only_that_version", async () => {
    const S = await loadedOrg();
    const versionDoc = col("ContentVersion", "ContentDocumentId");
    const doc = await one(`SELECT ${versionDoc} AS v FROM ${tbl(S, "ContentVersion")} GROUP BY ${versionDoc} HAVING count(*) = 2 ORDER BY 1 LIMIT 1`);
    const [gone, kept] = await column(`SELECT "id" AS v FROM ${tbl(S, "ContentVersion")} WHERE ${versionDoc} = $1 ORDER BY "id"`, [doc]);
    if (gone === undefined || kept === undefined) throw new Error("fixture document needs 2 versions");
    const documentsBefore = await count(`SELECT count(*)::text AS v FROM ${tbl(S, "ContentDocument")}`);

    const report = await erase(S, [gone]);
    expect(report.state).toBe("erased");
    expect(report.notices).toContain(ERASE_NOTICES.files);
    expect(await count(`SELECT count(*)::text AS v FROM ${tbl(S, "ContentVersion")} WHERE "id" = $1`, [gone])).toBe(0);
    expect(await count(`SELECT count(*)::text AS v FROM ${tbl(S, "ContentVersion")} WHERE "id" = $1`, [kept])).toBe(1);
    expect(await count(`SELECT count(*)::text AS v FROM ${tbl(S, "ContentDocument")} WHERE "id" = $1`, [doc])).toBe(1);
    expect(await count(`SELECT count(*)::text AS v FROM ${tbl(S, "ContentDocument")}`)).toBe(documentsBefore);
  });

  it("a_cascade_through_a_self_referencing_cascade_lookup_cycle_terminates", async () => {
    const ORG3 = randomOrgId();
    const dir = await mkdtemp(join(tmpdir(), "orglet-node-"));
    const T = freshName("resid_cycle");
    try {
      const objects = join(dir, "force-app", "main", "default", "objects", "Node__c");
      await mkdir(join(objects, "fields"), { recursive: true });
      await writeFile(join(dir, "sfdx-project.json"), JSON.stringify({ packageDirectories: [{ path: "force-app", default: true }], name: "node-cycle", sourceApiVersion: "59.0" }));
      await writeFile(
        join(objects, "Node__c.object-meta.xml"),
        `<?xml version="1.0" encoding="UTF-8"?>
<CustomObject xmlns="http://soap.sforce.com/2006/04/metadata">
    <deploymentStatus>Deployed</deploymentStatus>
    <label>Node</label>
    <nameField>
        <label>Node Name</label>
        <type>Text</type>
    </nameField>
    <pluralLabel>Nodes</pluralLabel>
    <sharingModel>ReadWrite</sharingModel>
</CustomObject>
`,
      );
      await writeFile(
        join(objects, "fields", "Parent__c.field-meta.xml"),
        `<?xml version="1.0" encoding="UTF-8"?>
<CustomField xmlns="http://soap.sforce.com/2006/04/metadata">
    <fullName>Parent__c</fullName>
    <deleteConstraint>Cascade</deleteConstraint>
    <externalId>false</externalId>
    <label>Parent</label>
    <referenceTo>Node__c</referenceTo>
    <relationshipLabel>Children</relationshipLabel>
    <relationshipName>Children</relationshipName>
    <required>false</required>
    <type>Lookup</type>
</CustomField>
`,
      );
      const org = await createTestArchiveOrg(target.pool, { project: dir, orgSchema: T });
      const prefix = await one(`SELECT key_prefix AS v FROM "_orglet"."key_prefixes" WHERE org_schema = $1 AND object_name = 'Node__c'`, [T]);
      const [a, b, c] = ["000000000001", "000000000002", "000000000003"].map((s) => toCaseSafeId(prefix + s));
      if (a === undefined || b === undefined || c === undefined) throw new Error("ids");
      await insertRows(target.pool, T, "node__c", [
        { id: a, isdeleted: false, name: "A", parent__c: b },
        { id: b, isdeleted: false, name: "B", parent__c: a },
        { id: c, isdeleted: false, name: "C" },
      ]);
      await markArchiveLoaded(target.pool, T, "2026-01-01T00:00:00.000Z");

      const base = { orgSchema: T, ids: parseEraseIds([a]).ids, dryRun: false, reason: "TICKET-2", operator: "ops", orgId: ORG3, purgeBulkJobs: dropBulkJobs };
      const refused = await eraseArchive(target.pool, org.build, { ...base, cascade: false });
      expect(refused.state).toBe("refused");
      expect(refused.blockingChildren).toEqual([{ object: "Node__c", count: 1 }]);
      expect(await count(`SELECT count(*)::text AS v FROM ${quote(T)}.${quote("node__c")}`)).toBe(3);

      const report = await eraseArchive(target.pool, org.build, { ...base, cascade: true });
      expect(report.abort).toBeNull();
      expect(report.state).toBe("erased");
      expect(report.objects.find((o) => o.object === "Node__c")).toMatchObject({ named: 1, cascaded: 1, erased: 2 });
      expect(await column(`SELECT "id" AS v FROM ${quote(T)}.${quote("node__c")}`)).toEqual([c]);
    } finally {
      await dropLedgerRows(target.pool, ORG3);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("frozen_rollups_on_a_surviving_parent_are_not_recomputed", async () => {
    const S = await loadedOrg();
    const milestone = await one(`SELECT "id" AS v FROM ${tbl(S, "Milestone__c")} ORDER BY "id" LIMIT 1`);
    const project = await one(`SELECT ${col("Milestone__c", "Project__c")} AS v FROM ${tbl(S, "Milestone__c")} WHERE "id" = $1`, [milestone]);
    const snapshot = (): Promise<string> => one(`SELECT row_to_json(p)::text AS v FROM ${tbl(S, "Project__c")} p WHERE p."id" = $1`, [project]);
    const before = await snapshot();

    expect((await erase(S, [milestone])).state).toBe("erased");
    expect(await count(`SELECT count(*)::text AS v FROM ${tbl(S, "Milestone__c")} WHERE "id" = $1`, [milestone])).toBe(0);
    expect(await snapshot()).toBe(before);
  });

  it("no_text_column_holds_an_erased_id_or_value_except_counted_lookups", async () => {
    const S = await loadedOrg();
    const { account, projects, milestones } = await accountTree(S);
    const erased = [account, ...projects, ...milestones];
    const marker = `MARKER_${randomBytes(6).toString("hex")}`;

    // The marker goes only into rows the erase removes: every plain text column except the Id and the reference columns.
    const victims: [string, string[]][] = [
      ["Account", [account]],
      ["Project__c", projects],
      ["Milestone__c", milestones],
    ];
    for (const [object, ids] of victims) {
      const def = schema.getObject(object);
      if (def === undefined) throw new Error(object);
      const refCols = new Set(def.fields.filter((f) => f.type === "Lookup" || f.type === "MasterDetail").map((f) => columnName(f)));
      const cols = await column(
        `SELECT column_name AS v FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 AND data_type IN ('text', 'character varying') AND column_name <> 'id'`,
        [S, tableName(def)],
      );
      const settable = cols.filter((c) => !refCols.has(c));
      expect(settable.length, object).toBeGreaterThan(0);
      // md5(id) keeps values distinct per row so unique indexes cannot reject the marker.
      await target.pool.query(`UPDATE ${tbl(S, object)} SET ${settable.map((c) => `${quote(c)} = $1 || '_' || md5("id")`).join(", ")} WHERE "id" = ANY($2::text[])`, [marker, ids]);
    }
    // Guard against a vacuous scan: the marker really is in every row about to be erased.
    expect(await count(`SELECT count(*)::text AS v FROM ${tbl(S, "Account")} WHERE "id" = $1 AND "name" LIKE $2`, [account, `${marker}%`])).toBe(1);
    await ensureBulkSchema(target.pool);
    await insertQueryJob(S, "750000000000002AAA", [[account, marker], [projects[0] ?? "", marker]]);

    const report = await erase(S, [account], { cascade: true });
    expect(report.abort).toBeNull();
    expect(report.state).toBe("erased");
    expect(report.bulkJobsPurged).toBe(1);

    const needles = [...erased.map((id) => id.slice(0, 15)), marker];
    const reported = new Map(report.references.map((r) => [`${tableName(schema.getObject(r.object) ?? fail(r.object))}.${columnName(schema.getField(r.object, r.field) ?? fail(r.field))}`, r.count]));
    const idHits = new Map<string, number>();
    const markerHits: string[] = [];

    const scanColumns = await target.pool.query<{ table_name: string; column_name: string }>(
      `SELECT c.table_name, c.column_name FROM information_schema.columns c JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
       WHERE c.table_schema = $1 AND t.table_type = 'BASE TABLE' AND c.data_type IN ('text', 'character varying', 'jsonb')`,
      [S],
    );
    for (const { table_name: t, column_name: c } of scanColumns.rows) {
      for (const needle of needles) {
        const n = await count(`SELECT count(*)::text AS v FROM ${quote(S)}.${quote(t)} WHERE ${quote(c)}::text LIKE '%' || $1 || '%'`, [needle]);
        if (n === 0) continue;
        if (needle === marker) markerHits.push(`${t}.${c}`);
        else idHits.set(`${t}.${c}`, (idHits.get(`${t}.${c}`) ?? 0) + n);
      }
    }
    expect(markerHits).toEqual([]);
    expect([...idHits.keys()].sort()).toEqual([...reported.keys()].sort());
    for (const [key, n] of idHits) expect(n, key).toBe(reported.get(key));

    // _orglet, outside the ledger: rows of this org schema (or the whole table when it has no org_schema column) hold nothing of the erased records.
    const internal = await target.pool.query<{ table_name: string; column_name: string; data_type: string }>(
      `SELECT c.table_name, c.column_name, c.data_type FROM information_schema.columns c JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
       WHERE c.table_schema = '_orglet' AND t.table_type = 'BASE TABLE' AND c.table_name <> 'erasure_ledger' ORDER BY c.table_name`,
    );
    const scoped = new Set(internal.rows.filter((r) => r.column_name === "org_schema").map((r) => r.table_name));
    const internalHits: string[] = [];
    for (const { table_name: t, column_name: c, data_type } of internal.rows) {
      if (!["text", "character varying", "jsonb"].includes(data_type)) continue;
      const where = scoped.has(t) ? `AND org_schema = $2` : "";
      for (const needle of needles) {
        const n = await count(`SELECT count(*)::text AS v FROM "_orglet".${quote(t)} WHERE ${quote(c)}::text LIKE '%' || $1 || '%' ${where}`, scoped.has(t) ? [needle, S] : [needle]);
        if (n > 0) internalHits.push(`${t}.${c}`);
      }
    }
    expect(internalHits).toEqual([]);
  });
});

function fail(what: string): never {
  throw new Error(`not in the schema: ${what}`);
}
