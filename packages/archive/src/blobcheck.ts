/**
 * D-04: the store's files/ prefix is listed once and merge-joined with the loaded ContentVersion keys, so memory stays flat however many
 * blobs there are; a missing blob is counted, never fatal.
 */
import { blobKey } from "@orglet/engine";
import type { OrgSchema } from "@orglet/metadata";
import { quote, tableName, type Queryable } from "@orglet/schema";

export interface BlobCheckResult {
  /** ContentVersion rows with a Checksum. */
  references: number;
  resolved: number;
  /** Includes invalidKey. */
  missing: number;
  invalidKey: number;
  distinctBlobs: number;
  distinctMissing: number;
}

/** listing: keys relative to the blob root ("files/xxxx/<checksum>.<ext>"), ascending code-point order. */
export async function checkBlobs(db: Queryable, schema: OrgSchema, orgSchema: string, listing: AsyncIterable<string>): Promise<BlobCheckResult> {
  const result: BlobCheckResult = { references: 0, resolved: 0, missing: 0, invalidKey: 0, distinctBlobs: 0, distinctMissing: 0 };
  const cv = schema.getObject("ContentVersion");
  if (!cv) return result;

  // The SQL order must be the listing order: code-point order of the key, which is what COLLATE "C" gives for ASCII keys.
  const rows = await db.query<{ checksum: string; ext: string; n: number }>(
    `SELECT checksum, ext, n FROM (SELECT checksum, coalesce(fileextension, '') AS ext, count(*)::int AS n FROM ${quote(orgSchema)}.${quote(tableName(cv))} ` +
      `WHERE checksum IS NOT NULL GROUP BY 1, 2) g ` +
      `ORDER BY ('files/' || left(checksum, 4) || '/' || checksum || CASE WHEN ext = '' THEN '' ELSE '.' || ext END) COLLATE "C"`,
  );

  const it = listing[Symbol.asyncIterator]();
  let current: string | undefined; // the listed key the join is positioned at
  let previous: string | undefined;
  let exhausted = false;
  const advance = async (): Promise<void> => {
    const next = await it.next();
    if (next.done) {
      exhausted = true;
      current = undefined;
      return;
    }
    if (previous !== undefined && next.value < previous) throw new Error("blob check: the store listing is not in ascending key order");
    previous = next.value;
    current = next.value;
  };

  try {
    for (const { checksum, ext, n } of rows.rows) {
      result.references += n;
      result.distinctBlobs += 1;
      let key: string;
      try {
        key = blobKey(checksum, ext);
      } catch (err) {
        if (!(err instanceof RangeError)) throw err;
        result.invalidKey += n;
        result.missing += n;
        result.distinctMissing += 1;
        continue;
      }
      while (!exhausted && (current === undefined || current < key)) await advance();
      if (current === key) result.resolved += n;
      else {
        result.missing += n;
        result.distinctMissing += 1;
      }
    }
  } finally {
    await it.return?.();
  }
  return result;
}
