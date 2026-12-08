import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { planCustomMetadataSeed } from "@orglet/engine";
import { loadOrgSchema } from "@orglet/metadata";
import { ARCHIVE_FALLBACK_ORG_ID, readOrgMode, writeOrgMode } from "@orglet/schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestArchiveOrg, dropTestArchiveOrg, FIXTURE_STORE, insertRows, tableCounts } from "../../../test/archive.js";
import { openTestDb, type TestDb } from "../../../test/db.js";
import { ArchiveOrgError, cmdtDriftWarning, createArchiveOrg, customMetadataDrift, readArchiveIdentity } from "./org.js";

const ACME = fileURLToPath(new URL("../../../examples/acme/", import.meta.url));
const CMDT = fileURLToPath(new URL("../../../conformance/cmdt-check/project/", import.meta.url));
const AS_OF = "2026-02-28T00:00:00.000Z";

describe("archive org creation", () => {
  let db: TestDb;
  const schemas: string[] = [];
  const fresh = (): string => {
    const s = `arch_${randomBytes(4).toString("hex")}`;
    schemas.push(s);
    return s;
  };

  beforeAll(async () => {
    db = await openTestDb();
  });
  afterAll(async () => {
    for (const s of schemas) await dropTestArchiveOrg(db.pool, s);
    await db.close();
  });

  it("an_archive_org_created_for_a_load_is_born_in_the_loading_state", async () => {
    const orgSchema = fresh();
    const build = await loadOrgSchema({ projectDir: ACME });
    await createArchiveOrg(db.pool, build, { orgSchema, source: "loader", loadState: "loading" });
    expect((await readOrgMode(db.pool, orgSchema)).loadState).toBe("loading");
  });

  it("creates an archive org with the mode row first and no bootstrap rows", async () => {
    const orgSchema = fresh();
    const result = await createTestArchiveOrg(db.pool, { project: ACME, orgSchema, asOf: AS_OF, source: "acme fixture", blobStore: FIXTURE_STORE });
    expect(result.build.schema.getObject("Opportunity")?.fields.find((f) => f.name === "Weighted_Amount__c")?.frozen).toBe(true);

    const mode = await readOrgMode(db.pool, orgSchema);
    expect(mode).toEqual({ mode: "archive", asOf: "2026-02-28T00:00:00.000+0000", source: "acme fixture", blobStore: FIXTURE_STORE });
    expect(mode.loadedAt).toBeUndefined();

    const fks = await db.pool.query(`SELECT 1 FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace WHERE n.nspname = $1 AND c.contype = 'f'`, [orgSchema]);
    expect(fks.rowCount).toBe(0);
    const col = await db.pool.query(`SELECT 1 FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'opportunity' AND column_name = 'weighted_amount__c'`, [orgSchema]);
    expect(col.rowCount).toBe(1);

    const counts = await tableCounts(db.pool, orgSchema);
    const orgTables = Object.entries(counts).filter(([k]) => k.startsWith("org."));
    expect(orgTables.length).toBeGreaterThan(0);
    for (const [name, n] of orgTables) if (!name.endsWith("__mdt")) expect(n, name).toBe(0);
  });

  it("writes the mode row before the DDL", async () => {
    const orgSchema = fresh();
    await writeOrgMode(db.pool, orgSchema, { mode: "archive", source: "crashed" });
    const mode = await readOrgMode(db.pool, orgSchema);
    expect(mode.mode).toBe("archive");
    expect(mode.loadedAt).toBeUndefined();
  });

  it("refuses a schema that is not empty", async () => {
    const orgSchema = fresh();
    await createTestArchiveOrg(db.pool, { project: ACME, orgSchema });
    const build = await loadOrgSchema({ projectDir: ACME });
    await expect(createArchiveOrg(db.pool, build, { orgSchema, source: "again" })).rejects.toBeInstanceOf(ArchiveOrgError);

    const held = fresh();
    await db.pool.query(`CREATE SCHEMA "${held}"`);
    await db.pool.query(`CREATE TABLE "${held}"."stray" (id text)`);
    await expect(createArchiveOrg(db.pool, build, { orgSchema: held, source: "stray" })).rejects.toBeInstanceOf(ArchiveOrgError);
    expect((await readOrgMode(db.pool, held)).mode).toBe("live");
  });

  it("seeds custom metadata once with the reader as audit user", async () => {
    const orgSchema = fresh();
    const result = await createTestArchiveOrg(db.pool, { project: CMDT, orgSchema });
    expect(result.customMetadata.added).toBeGreaterThan(0);
    const rows = await db.pool.query<{ createdbyid: string; lastmodifiedbyid: string }>(`SELECT createdbyid, lastmodifiedbyid FROM "${orgSchema}"."support_tier__mdt"`);
    expect(rows.rowCount).toBe(3);
    for (const r of rows.rows) {
      expect(r.createdbyid).toBe("005000000000000AAA");
      expect(r.lastmodifiedbyid).toBe("005000000000000AAA");
    }
  });

  it("reports custom metadata drift without writing", async () => {
    const orgSchema = fresh();
    const { build } = await createTestArchiveOrg(db.pool, { project: CMDT, orgSchema });
    const plan = planCustomMetadataSeed(build.schema, build.customMetadata);
    const same = await customMetadataDrift(db.pool, build.schema, plan, orgSchema);
    expect(same).toMatchObject({ added: 0, updated: 0, removed: 0 });
    expect(cmdtDriftWarning(same)).toBeUndefined();

    const fewer = planCustomMetadataSeed(build.schema, build.customMetadata.slice(1));
    const drift = await customMetadataDrift(db.pool, build.schema, fewer, orgSchema);
    expect(drift.removed).toBe(1);
    const left = await db.pool.query(`SELECT count(*)::int AS n FROM "${orgSchema}"."support_tier__mdt"`);
    expect(left.rows[0]).toEqual({ n: 3 });
    const text = cmdtDriftWarning(drift);
    expect(text?.startsWith("archive-cmdt-drift ")).toBe(true);
    expect(text).not.toMatch(/Gold|Silver|Bronze|EMEA/);
  });

  it("derives the organization and record types from backup rows", async () => {
    const orgSchema = fresh();
    const { build } = await createTestArchiveOrg(db.pool, { project: ACME, orgSchema });
    const empty = await readArchiveIdentity(db.pool, build.schema, orgSchema);
    expect(empty.organizationId).toBe(ARCHIVE_FALLBACK_ORG_ID);
    expect(empty.recordTypeIds.size).toBe(0);

    await insertRows(db.pool, orgSchema, "organization", [{ id: "00D000000000001EAA" }]);
    await insertRows(db.pool, orgSchema, "recordtype", [{ id: "012000000000001AAA", sobjecttype: "Project__c", developername: "Internal" }]);
    const found = await readArchiveIdentity(db.pool, build.schema, orgSchema);
    expect(found.organizationId).toBe("00D000000000001EAA");
    expect(found.recordTypeIds.get("project__c.internal")).toBe("012000000000001AAA");
  });
});
