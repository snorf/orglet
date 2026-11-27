/**
 * How coerced archive rows reach Postgres (Phase 18 LOAD-07): COPY on a real server, a batched INSERT ... unnest on pglite
 * (COPY over pglite-socket is not relied on; see the plan 01 spike and research D3). Both get identical string-or-NULL values;
 * only the transport differs.
 */
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { quote, type PoolClient, type Queryable } from "@orglet/schema";
import { from as copyFrom } from "pg-copy-streams";

export interface SinkColumn {
  column: string;
  sqlType: string;
}

export interface RowSink {
  readonly kind: "copy" | "insert";
  /** Writes rows into orgSchema.table on the caller's transaction client. Values are coerced strings or NULL, in `columns` order. */
  write(client: PoolClient, orgSchema: string, table: string, columns: readonly SinkColumn[], rows: readonly (readonly (string | null)[])[]): Promise<void>;
}

/** Rows per write call; insert is not parameter-limited (one array per column), COPY batches keep the reader's back-pressure. */
export const LOAD_BATCH_ROWS = 5_000;

export type SinkChoice = "auto" | "copy" | "insert";

/** bytea never reaches a sink: Base64 columns are derived from the blob store, not loaded from CSV. */
const ARCHIVE_SQL_TYPES: ReadonlySet<string> = new Set(["text", "boolean", "numeric", "date", "timestamptz", "time"]);

function columnList(columns: readonly SinkColumn[]): string {
  return columns.map((c) => quote(c.column)).join(", ");
}

export function insertSink(): RowSink {
  return {
    kind: "insert",
    async write(client, orgSchema, table, columns, rows) {
      if (rows.length === 0) return;
      for (const c of columns) {
        if (!ARCHIVE_SQL_TYPES.has(c.sqlType)) throw new Error(`insert sink: unsupported column type ${c.sqlType} for column ${c.column}`);
      }
      const arrays = columns.map((_, i) => `$${i + 1}::${columns[i]?.sqlType ?? "text"}[]`).join(", ");
      const params = columns.map((_, i) => rows.map((r) => r[i] ?? null));
      await client.query(`INSERT INTO ${quote(orgSchema)}.${quote(table)} (${columnList(columns)}) SELECT * FROM unnest(${arrays})`, params);
    },
  };
}

/** Every value quoted, NULL as an empty unquoted field: coercion never yields an empty string, so empty unquoted means NULL only. */
function* csvLines(rows: readonly (readonly (string | null)[])[], width: number): Generator<string> {
  for (const row of rows) {
    const fields: string[] = [];
    for (let i = 0; i < width; i++) {
      const v = row[i] ?? null;
      fields.push(v === null ? "" : `"${v.replaceAll('"', '""')}"`);
    }
    yield `${fields.join(",")}\n`;
  }
}

export function copySink(): RowSink {
  return {
    kind: "copy",
    async write(client, orgSchema, table, columns, rows) {
      if (rows.length === 0) return;
      const stream = client.query(copyFrom(`COPY ${quote(orgSchema)}.${quote(table)} (${columnList(columns)}) FROM STDIN WITH (FORMAT csv)`));
      await pipeline(Readable.from(csvLines(rows, columns.length)), stream);
    },
  };
}

/** Probes the server instead of trying COPY, so a pglite connection is never crashed and tests need no engine switch in product code. */
export async function chooseSink(db: Queryable, choice: SinkChoice): Promise<RowSink> {
  if (choice === "insert") return insertSink();
  if (choice === "copy") return copySink();
  const res = await db.query<{ v: string }>("SELECT version() AS v");
  return /PGlite/.test(res.rows[0]?.v ?? "") ? insertSink() : copySink();
}
