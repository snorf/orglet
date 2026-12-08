/**
 * Reads the Heimdall index. Version selection happens in the index (Phase 18 D-17): one windowed query picks
 * the winning (Id, csv_id) per record and is streamed through one cursor on one REPEATABLE READ snapshot.
 * Error messages carry counts and table names only, never org Ids or record values (D-15).
 */
import { createPool, type Pool, type Queryable } from "@orglet/schema";

export class ArchiveIndexError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArchiveIndexError";
  }
}

export interface IndexWinner {
  objectName: string;
  /** Null only for a damaged index row; the loader aborts on it. */
  csvId: number | null;
  version: number;
  id: string;
  isDeleted: boolean;
  /** Versions of this record within the as-of bound. */
  versions: number;
  /** More than one row shared the winning version, so the tie-break order decided. */
  tied: boolean;
}

const ORG_ID = /^[0-9A-Za-z]{15}([0-9A-Za-z]{3})?$/;

/**
 * Total order per record (15-character Id prefix, so 15 and 18 character spellings collapse): version,
 * deleted before active, live period before Archive- (negative) period, later period, higher csv_id, Id.
 */
function winnerSql(orgLiteral: string, boundLiteral: string): string {
  return `WITH ranked AS (
  SELECT o.object_name, o.id, o.csv_id, o.version, o.period,
         COALESCE(o.is_deleted, false) AS is_deleted,
         row_number() OVER (PARTITION BY o.object_name, left(o.id, 15)
           ORDER BY o.version DESC, COALESCE(o.is_deleted, false) DESC, (o.period < 0) ASC, abs(o.period) DESC, o.csv_id DESC NULLS LAST, o.id DESC) AS rn,
         count(*) OVER (PARTITION BY o.object_name, left(o.id, 15)) AS versions,
         count(*) OVER (PARTITION BY o.object_name, left(o.id, 15), o.version) AS same_version
  FROM objects o
  WHERE o.org_id = ${orgLiteral} AND (${boundLiteral}::bigint IS NULL OR o.version <= ${boundLiteral}::bigint)
)
SELECT object_name, csv_id, version, id, is_deleted, versions, same_version > 1 AS tied
FROM ranked WHERE rn = 1
ORDER BY object_name COLLATE "C", csv_id, id COLLATE "C"`;
}

/** The query with a placeholder org and no bound, for inspection. */
export const WINNER_SQL = winnerSql("'<org>'", "NULL");

/** Read-only by session default (D-05): the loader can never write to the index. */
export function openIndexPool(url: string): Pool {
  const pool = createPool(url);
  pool.on("connect", (c) => {
    void c.query("SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY");
  });
  return pool;
}

export async function resolveOrgId(index: Queryable, requested?: string): Promise<string> {
  const res = await index.query<{ org_id: string; n: number }>("SELECT org_id, count(*)::int AS n FROM objects GROUP BY org_id ORDER BY org_id");
  if (res.rows.length === 0) throw new ArchiveIndexError("the index holds no records");
  if (requested !== undefined) {
    const hit = res.rows.find((r) => r.org_id === requested) ?? res.rows.find((r) => r.org_id.slice(0, 15) === requested.slice(0, 15) && requested.length >= 15);
    if (hit === undefined) throw new ArchiveIndexError("the --org-id value is not an org id in the index");
    return hit.org_id;
  }
  const first = res.rows[0];
  if (res.rows.length > 1 || first === undefined) throw new ArchiveIndexError(`the index holds ${res.rows.length} org ids; pass --org-id to choose one`);
  return first.org_id;
}

export async function readCsvPaths(index: Queryable): Promise<Map<number, string>> {
  const res = await index.query<{ csv_id: number; s3path: string }>("SELECT csv_id, s3path FROM csvfiles");
  return new Map(res.rows.map((r) => [Number(r.csv_id), r.s3path]));
}

/** object_name -> sorted distinct left(id, 3) over all versions, independent of the as-of bound. */
export async function observedKeyPrefixes(index: Queryable, orgId: string): Promise<Map<string, string[]>> {
  const res = await index.query<{ object_name: string; p: string }>(
    `SELECT object_name, left(id, 3) AS p FROM objects WHERE org_id = $1 AND object_name IS NOT NULL GROUP BY object_name, left(id, 3) ORDER BY object_name COLLATE "C", left(id, 3) COLLATE "C"`,
    [orgId],
  );
  const out = new Map<string, string[]>();
  for (const r of res.rows) {
    const list = out.get(r.object_name);
    if (list === undefined) out.set(r.object_name, [r.p]);
    else list.push(r.p);
  }
  return out;
}

export async function failedBackupRuns(index: Queryable, orgId: string): Promise<{ objectName: string; runs: number }[]> {
  const res = await index.query<{ object_name: string; runs: number }>(
    `SELECT object_name, count(*)::int AS runs FROM backup_runs WHERE org_id = $1 AND status = 'Failed' GROUP BY object_name ORDER BY object_name COLLATE "C"`,
    [orgId],
  );
  return res.rows.map((r) => ({ objectName: r.object_name, runs: Number(r.runs) }));
}

interface WinnerRow {
  object_name: string;
  csv_id: number | string | null;
  version: number | string;
  id: string;
  is_deleted: boolean;
  versions: number | string;
  tied: boolean;
}

export async function* streamWinners(index: Pool, orgId: string, versionBound: number | undefined, batchSize = 20_000): AsyncGenerator<IndexWinner> {
  // DECLARE CURSOR is a utility statement and takes no bind parameters, so validated values are inlined.
  if (!ORG_ID.test(orgId)) throw new ArchiveIndexError("the org id is not a 15 or 18 character Salesforce Id");
  if (versionBound !== undefined && !Number.isSafeInteger(versionBound)) throw new ArchiveIndexError("the as-of version bound is not an integer");
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) throw new ArchiveIndexError("the batch size must be a positive integer");
  const sql = winnerSql(`'${orgId}'`, versionBound === undefined ? "NULL" : String(versionBound));

  const client = await index.connect();
  try {
    await client.query("BEGIN READ ONLY ISOLATION LEVEL REPEATABLE READ");
    await client.query(`DECLARE winners NO SCROLL CURSOR FOR ${sql}`);
    for (;;) {
      const res = await client.query<WinnerRow>(`FETCH ${batchSize} FROM winners`);
      if (res.rows.length === 0) break;
      for (const r of res.rows) {
        yield {
          objectName: r.object_name,
          csvId: r.csv_id === null ? null : Number(r.csv_id),
          version: Number(r.version),
          id: r.id,
          isDeleted: r.is_deleted,
          versions: Number(r.versions),
          tied: r.tied,
        };
      }
    }
  } finally {
    try {
      await client.query("CLOSE winners");
      await client.query("COMMIT");
    } catch {
      // best effort: a failed transaction is rolled back when the client is released
      try {
        await client.query("ROLLBACK");
      } catch {
        // ignore
      }
    }
    client.release();
  }
}
