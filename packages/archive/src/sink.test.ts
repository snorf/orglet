import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { quote, toCaseSafeId, type PoolClient } from "@orglet/schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestArchiveOrg, dropTestArchiveOrg } from "../../../test/archive.js";
import { openTestDb, usingPglite, type TestDb } from "../../../test/db.js";
import { chooseSink, copySink, insertSink, LOAD_BATCH_ROWS, type RowSink, type SinkColumn } from "./sink.js";

const ACME = fileURLToPath(new URL("../../../examples/acme/", import.meta.url));
const TABLE = "project__c";

// Archive SQL types on Project__c in examples/acme: Id/Name/Code__c/Notes__c text, Is_Overdue__c boolean, Budget__c numeric,
// Start_Date__c date, SystemModstamp timestamptz. acme has no Time field, so the time type is not covered here.
const COLUMNS: SinkColumn[] = [
  { column: "id", sqlType: "text" },
  { column: "code__c", sqlType: "text" },
  { column: "notes__c", sqlType: "text" },
  { column: "is_overdue__c", sqlType: "boolean" },
  { column: "budget__c", sqlType: "numeric" },
  { column: "start_date__c", sqlType: "date" },
  { column: "systemmodstamp", sqlType: "timestamptz" },
];

const NASTY = 'say "hi", then,\nnew line \\ back\\slash ÅÄÖ 😀';

type Row = (string | null)[];

describe("archive row sinks", () => {
  let db: TestDb;
  let prefix = "";
  const schemas: string[] = [];
  const fresh = async (): Promise<string> => {
    const s = `sink_${randomBytes(4).toString("hex")}`;
    schemas.push(s);
    const { build } = await createTestArchiveOrg(db.pool, { project: ACME, orgSchema: s });
    prefix = build.schema.getObject("Project__c")?.keyPrefix ?? "";
    return s;
  };
  const id = (n: number): string => toCaseSafeId(`${prefix}${String(n).padStart(12, "0")}`);

  async function inTx(fn: (client: PoolClient) => Promise<void>): Promise<void> {
    const client = await db.pool.connect();
    try {
      await client.query("BEGIN");
      await fn(client);
      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  }

  beforeAll(async () => {
    db = await openTestDb();
  });
  afterAll(async () => {
    for (const s of schemas) await dropTestArchiveOrg(db.pool, s);
    await db.close();
  });

  it("insert_sink_round_trips_every_archive_type_and_null", async () => {
    const org = await fresh();
    const rows: Row[] = [
      [id(1), "A,B", NASTY, "true", "4999.123456789012345678", "2024-02-29", "2026-01-31T02:00:00.000+0000"],
      [id(2), 'q"q', "", "false", "1.0E3", "1999-12-31", "2000-01-01T00:00:00.000+0000"],
      [id(3), null, null, null, null, null, null],
    ];
    await inTx((c) => insertSink().write(c, org, TABLE, COLUMNS, rows));
    const res = await db.pool.query<Record<string, string | null>>(
      `SELECT id, code__c, notes__c, is_overdue__c::text AS is_overdue__c, budget__c::text AS budget__c, start_date__c::text AS start_date__c,
              (systemmodstamp AT TIME ZONE 'UTC')::text AS systemmodstamp FROM ${quote(org)}.${quote(TABLE)} ORDER BY id`,
    );
    const got = res.rows.map((r) => COLUMNS.map((c) => r[c.column] ?? null));
    expect(got).toEqual([
      [id(1), "A,B", NASTY, "true", "4999.123456789012345678", "2024-02-29", "2026-01-31 02:00:00"],
      [id(2), 'q"q', "", "false", "1000", "1999-12-31", "2000-01-01 00:00:00"],
      [id(3), null, null, null, null, null, null],
    ]);
  });

  it("insert_sink_refuses_bytea_without_echoing_values", async () => {
    const org = await fresh();
    await inTx(async (c) => {
      await expect(insertSink().write(c, org, TABLE, [{ column: "id", sqlType: "bytea" }], [["secret-value"]])).rejects.toThrow(/^(?!.*secret-value).*unsupported column type bytea/s);
    });
  });

  it("chooseSink_picks_insert_on_pglite_and_copy_on_postgres", async () => {
    expect((await chooseSink(db.pool, "auto")).kind).toBe(usingPglite ? "insert" : "copy");
    expect((await chooseSink(db.pool, "insert")).kind).toBe("insert");
    expect((await chooseSink(db.pool, "copy")).kind).toBe("copy");
  });

  it("insert_sink_and_copy_sink_produce_identical_tables", async ({ skip }) => {
    skip(usingPglite, "Postgres-only: the copy sink is compared on a real Postgres server (research D3; plan 01 spike result in 18-01-SUMMARY)");
    const total = LOAD_BATCH_ROWS + 1_000;
    const gen = (n: number): Row => {
      const cycle = n % 4;
      if (cycle === 3) return [id(n), null, null, null, null, null, null];
      return [id(n), `c${n},"${cycle}"`, `${NASTY}\r\n${n}`, cycle === 0 ? "true" : "false", `4999.12345678901234567${n % 10}`, "2024-02-29", "2026-01-31T02:00:00.000+0000"];
    };
    const orgs: Record<string, string> = {};
    for (const [name, sink] of [["insert", insertSink()], ["copy", copySink()]] as [string, RowSink][]) {
      const org = await fresh();
      orgs[name] = org;
      await inTx(async (c) => {
        let batch: Row[] = [];
        for (let n = 1; n <= total; n++) {
          batch.push(gen(n));
          if (batch.length === LOAD_BATCH_ROWS) {
            await sink.write(c, org, TABLE, COLUMNS, batch);
            batch = [];
          }
        }
        await sink.write(c, org, TABLE, COLUMNS, batch);
      });
    }
    const digest = async (org: string) =>
      (
        await db.pool.query<{ n: string; h: string }>(
          `SELECT count(*)::text AS n, md5(string_agg(t::text, E'\\n' ORDER BY t.id)) AS h FROM ${quote(org)}.${quote(TABLE)} t`,
        )
      ).rows[0];
    const a = await digest(orgs["insert"] ?? "");
    const b = await digest(orgs["copy"] ?? "");
    expect(a?.n).toBe(String(total));
    expect(b).toEqual(a);
  });
});
