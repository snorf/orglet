/**
 * Streaming Bulk 2.0 CSV reader for the archive loader (Phase 18 D-16): csv-parse plus the guards that make it as strict as
 * parseBulkCsv. Errors carry a line and a fixed reason; csv-parse messages echo cell content and are never surfaced (D-15).
 */
import { Transform, type Readable } from "node:stream";
import { parse } from "csv-parse";
import { ArchiveCsvError, type ArchiveCsvReason } from "./csv.js";

export const MAX_RECORD_BYTES = 64 * 1024 * 1024;

export interface ReadBulkCsvOptions {
  /** Upper bound for one record in bytes; an unterminated quote cannot grow past it. */
  maxRecordSize?: number;
}

function reasonOf(code: string | undefined): ArchiveCsvReason | undefined {
  if (code === "CSV_RECORD_INCONSISTENT_FIELDS_LENGTH") return "ragged-row";
  if (code === "CSV_QUOTE_NOT_CLOSED") return "unterminated-quote";
  if (code === "CSV_MAX_RECORD_SIZE") return "too-large";
  if (code !== undefined && (code.startsWith("CSV_") || code.startsWith("INVALID_"))) return "malformed";
  return undefined;
}

/** First yielded element is the header. Throws ArchiveCsvError; source/store failures are rethrown unchanged. */
export async function* readBulkCsv(source: Readable, options: ReadBulkCsvOptions = {}): AsyncGenerator<string[]> {
  let bytes = 0;
  let lastByte = -1;
  const guard = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      if (chunk.length > 0) {
        bytes += chunk.length;
        lastByte = chunk[chunk.length - 1]!;
      }
      cb(null, chunk);
    },
  });
  const parser = parse({
    bom: true,
    record_delimiter: "\n",
    relax_column_count: false,
    relax_quotes: false,
    max_record_size: options.maxRecordSize ?? MAX_RECORD_BYTES,
  });
  source.on("error", (e) => guard.destroy(e));
  guard.on("error", (e) => parser.destroy(e));
  source.pipe(guard).pipe(parser);

  let seen = 0;
  try {
    for await (const record of parser as AsyncIterable<string[]>) {
      seen++;
      if (record[record.length - 1]?.endsWith("\r")) throw new ArchiveCsvError(seen, "carriage-return");
      yield record;
    }
  } catch (err) {
    if (err instanceof ArchiveCsvError) throw err;
    const info = err as { code?: string; lines?: number };
    const reason = reasonOf(info.code);
    if (reason === undefined) throw err;
    throw new ArchiveCsvError(info.lines ?? seen + 1, reason);
  } finally {
    source.unpipe(guard);
    source.destroy();
  }
  if (bytes === 0) throw new ArchiveCsvError(1, "empty");
  if (lastByte !== 0x0a) throw new ArchiveCsvError(seen, "missing-final-newline");
}
