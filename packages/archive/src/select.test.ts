import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestDb } from "../../../test/db.js";
import { FIXTURE_ORG_ID, openFixtureIndex, openIndexFromRows } from "../../../test/heimdall.js";
import { randomOrgId } from "../../../test/ids.js";
import type { ObjectRow } from "./indexsql.js";
import { failedBackupRuns, observedKeyPrefixes, readCsvPaths, resolveOrgId, streamWinners, type IndexWinner } from "./select.js";

async function collect(gen: AsyncGenerator<IndexWinner>): Promise<IndexWinner[]> {
  const out: IndexWinner[] = [];
  for await (const w of gen) out.push(w);
  return out;
}

const ORG = "00D000000000009AAA";
const row = (o: Partial<ObjectRow> & Pick<ObjectRow, "id">): ObjectRow => ({
  period: 2601,
  version: 100,
  metadata: {},
  orgId: ORG,
  csvId: 1,
  isDeleted: false,
  objectName: "Project__c",
  name: "n",
  ...o,
});

describe("winner selection on the fixture index", () => {
  let db: TestDb;
  beforeAll(async () => {
    db = await openFixtureIndex();
  });
  afterAll(async () => {
    await db.close();
  });

  it("the_fixture_index_yields_68_winners_3_deleted_and_20_skipped_versions", async () => {
    const winners = await collect(streamWinners(db.pool, FIXTURE_ORG_ID, undefined));
    expect(winners).toHaveLength(68);
    expect(winners.filter((w) => w.isDeleted)).toHaveLength(3);
    expect(winners.reduce((n, w) => n + w.versions - 1, 0)).toBe(20);
    expect(winners.some((w) => w.tied)).toBe(false);
  });

  it("a_rewritten_fixture_index_carries_only_the_given_org_id", async () => {
    const org = randomOrgId();
    const rewritten = await openFixtureIndex({ orgId: org });
    try {
      expect(await resolveOrgId(rewritten.pool)).toBe(org);
      expect(await collect(streamWinners(rewritten.pool, org, undefined))).toHaveLength(68);
      const stray = await rewritten.pool.query<{ n: string }>(`SELECT count(*)::text AS n FROM backup_runs WHERE org_id <> $1`, [org]);
      expect(stray.rows[0]?.n).toBe("0");
    } finally {
      await rewritten.close();
    }
  });

  it("winners_stream_in_object_then_csv_then_id_order", async () => {
    const winners = await collect(streamWinners(db.pool, FIXTURE_ORG_ID, undefined));
    const cmp = (a: string | number, b: string | number): number => (a < b ? -1 : a > b ? 1 : 0);
    const sorted = [...winners].sort((a, b) => cmp(a.objectName, b.objectName) || cmp(a.csvId ?? Infinity, b.csvId ?? Infinity) || cmp(a.id, b.id));
    expect(winners.map((w) => w.id)).toEqual(sorted.map((w) => w.id));
  });

  it("fetching_happens_in_batches", async () => {
    const winners = await collect(streamWinners(db.pool, FIXTURE_ORG_ID, undefined, 10));
    expect(winners).toHaveLength(68);
  });

  it("stopping_early_releases_the_connection_so_a_second_stream_completes", async () => {
    let n = 0;
    for await (const _w of streamWinners(db.pool, FIXTURE_ORG_ID, undefined, 3)) {
      if (++n === 5) break;
    }
    expect(await collect(streamWinners(db.pool, FIXTURE_ORG_ID, undefined))).toHaveLength(68);
  });

  it("an_as_of_bound_excludes_later_versions", async () => {
    const all = await collect(streamWinners(db.pool, FIXTURE_ORG_ID, undefined));
    const multi = all.find((w) => w.versions > 1);
    expect(multi).toBeDefined();
    if (multi === undefined) return;
    const versions = await db.pool.query<{ version: number }>("SELECT version FROM objects WHERE left(id, 15) = left($1, 15) AND object_name = $2 ORDER BY version", [multi.id, multi.objectName]);
    const [older, newer] = versions.rows.map((r) => Number(r.version));
    expect(older).toBeLessThan(newer ?? 0);
    const bounded = (await collect(streamWinners(db.pool, FIXTURE_ORG_ID, older))).find((w) => w.id.slice(0, 15) === multi.id.slice(0, 15) && w.objectName === multi.objectName);
    expect(bounded?.version).toBe(older);
    expect(bounded?.versions).toBe(versions.rows.filter((r) => Number(r.version) <= (older ?? 0)).length);
  });

  it("reads_csv_paths_prefixes_and_failed_runs", async () => {
    const paths = await readCsvPaths(db.pool);
    expect(paths.size).toBeGreaterThan(0);
    const observed = await observedKeyPrefixes(db.pool, FIXTURE_ORG_ID);
    expect(observed.size).toBeGreaterThan(0);
    for (const p of observed.values()) expect(p.every((x) => x.length === 3)).toBe(true);
    const failed = await failedBackupRuns(db.pool, FIXTURE_ORG_ID);
    expect(failed.every((f) => f.runs > 0)).toBe(true);
  });

  it("more_than_one_org_id_is_refused_without_an_explicit_choice", async () => {
    const two = await openIndexFromRows({ csvfiles: [], backupRuns: [], objects: [row({ id: "a01000000000001AAA" }), row({ id: "a01000000000002AAA", orgId: "00D000000000008AAA" })] });
    try {
      const err = await resolveOrgId(two.pool).then(
        () => undefined,
        (e: unknown) => e as Error,
      );
      expect(err?.message).toContain("2 org ids");
      expect(err?.message).not.toContain("00D000000000009AAA");
      expect(err?.message).not.toContain("00D000000000008AAA");
      await expect(resolveOrgId(two.pool, ORG)).resolves.toBe(ORG);
      const missing = await resolveOrgId(two.pool, "00D000000000007AAA").then(
        () => undefined,
        (e: unknown) => e as Error,
      );
      expect(missing?.message).toBeDefined();
      expect(missing?.message).not.toContain("00D000000000007AAA");
    } finally {
      await two.close();
    }
    const empty = await openIndexFromRows({ csvfiles: [], backupRuns: [], objects: [] });
    try {
      await expect(resolveOrgId(empty.pool)).rejects.toThrow("no records");
    } finally {
      await empty.close();
    }
  });
});

describe("winner tie order on hand-built rows", () => {
  const i = (n: number, tail = "AAA"): string => `a010000000000${String(n).padStart(2, "0")}${tail}`;
  let db: TestDb;
  beforeAll(async () => {
    db = await openIndexFromRows({
      csvfiles: [],
      backupRuns: [],
      objects: [
        // (a) same version, one deleted: the deleted row wins
        row({ id: i(1), period: 2601, csvId: 9 }),
        row({ id: i(1), period: 2602, csvId: 3, isDeleted: true }),
        // (b) same version in two live periods: the later period
        row({ id: i(2), period: 2601, csvId: 9 }),
        row({ id: i(2), period: 2602, csvId: 3 }),
        // (c) Archive- period loses to a live period even when its number is larger in magnitude
        row({ id: i(3), period: -2602, csvId: 9 }),
        row({ id: i(3), period: 2601, csvId: 3 }),
        // (d) same version and period, csv_id 5 vs 7 (spelled as 18 and 15 characters): csv_id 7
        row({ id: i(4, "AAA"), csvId: 5 }),
        row({ id: i(4, ""), csvId: 7 }),
        // (e) one record as 15 and 18 characters: one winner, the 18-character spelling
        row({ id: i(5, ""), csvId: 4 }),
        row({ id: i(5, "AAA"), csvId: 4 }),
        // an older version never beats a newer one
        row({ id: i(6), version: 90, period: 2602, csvId: 9 }),
        row({ id: i(6), version: 100, period: 2601, csvId: 1 }),
      ],
    });
  });
  afterAll(async () => {
    await db.close();
  });

  it("tie_order_is_version_then_deleted_then_live_period_then_csv_id_then_id", async () => {
    const winners = new Map((await collect(streamWinners(db.pool, ORG, undefined))).map((w) => [w.id.slice(0, 15), w]));
    expect(winners.size).toBe(6);
    const w = (n: number): IndexWinner | undefined => winners.get(i(n).slice(0, 15));
    expect(w(1)).toMatchObject({ isDeleted: true, csvId: 3, tied: true });
    expect(w(2)).toMatchObject({ csvId: 3, tied: true });
    expect(w(3)).toMatchObject({ csvId: 3, tied: true });
    expect(w(4)).toMatchObject({ csvId: 7, id: i(4, ""), tied: true });
    expect(w(5)).toMatchObject({ id: i(5, "AAA"), tied: true, versions: 2 });
    expect(w(6)).toMatchObject({ version: 100, csvId: 1, tied: false });
  });

  it("a_null_csv_id_ranks_last_among_equals", async () => {
    await db.pool.query("UPDATE objects SET csv_id = NULL WHERE id = $1 AND period = 2601", [i(2)]);
    const w = (await collect(streamWinners(db.pool, ORG, undefined))).find((x) => x.id === i(2));
    expect(w?.csvId).toBe(3);
    await db.pool.query("DELETE FROM objects WHERE id = $1 AND period = 2602", [i(2)]);
    const only = (await collect(streamWinners(db.pool, ORG, undefined))).find((x) => x.id === i(2));
    expect(only?.csvId).toBeNull();
  });
});
