/** Streaming Bulk CSV reader: equivalence with parseBulkCsv, pinned divergences, value-free errors, flat memory. */
import { readFile, readdir } from "node:fs/promises";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { ArchiveCsvError, parseBulkCsv, type BulkCsv } from "./csv.js";
import { readBulkCsv } from "./csvstream.js";

const STORE = fileURLToPath(new URL("../../../examples/acme-archive/store", import.meta.url));

function chunked(text: string, size?: number): Readable {
  const buf = Buffer.from(text, "utf8");
  const parts: Buffer[] = [];
  const step = size ?? Math.max(buf.length, 1);
  for (let i = 0; i < buf.length; i += step) parts.push(buf.subarray(i, i + step));
  return Readable.from(parts, { objectMode: false });
}

async function collect(text: string, size?: number, maxRecordSize?: number): Promise<BulkCsv | ArchiveCsvError> {
  const out: string[][] = [];
  try {
    for await (const r of readBulkCsv(chunked(text, size), maxRecordSize === undefined ? {} : { maxRecordSize })) out.push(r);
  } catch (e) {
    if (e instanceof ArchiveCsvError) return e;
    throw e;
  }
  const [header, ...rows] = out;
  return { header: header!, rows };
}

function reference(text: string): BulkCsv | ArchiveCsvError {
  try {
    return parseBulkCsv(text);
  } catch (e) {
    return e as ArchiveCsvError;
  }
}

const CASES: Record<string, string> = {
  quotedComma: 'Id,Name\n1,"a,b"\n',
  doubledQuote: 'Id,Name\n1,"say ""hi"""\n',
  quotedLf: 'Id,Name\n1,"a\nb"\n2,c\n',
  quotedCrMidCell: 'Id,Name\n1,"a\rb"\n',
  emptyCells: "Id,Name,X\n1,,\n,,\n",
  headerOnly: "Id\n",
  empty: "",
  missingFinalNewline: "Id,Name\n1,a",
  unterminatedQuote: 'Id,Name\n1,"a\n',
  raggedRow: "Id,Name\n1,a,b\n",
  crlf: "Id,Name\r\n1,a\r\n",
  unicode: "Id,Name\n1,åäö €\n",
};

async function fixtureCsvs(): Promise<string[]> {
  const entries = await readdir(STORE, { recursive: true });
  return entries.filter((e) => e.endsWith(".csv")).map((e) => join(STORE, e));
}

function expectSame(got: BulkCsv | ArchiveCsvError, want: BulkCsv | ArchiveCsvError, label: string): void {
  if (want instanceof ArchiveCsvError) {
    expect(got, label).toBeInstanceOf(ArchiveCsvError);
    expect((got as ArchiveCsvError).reason, label).toBe(want.reason);
  } else {
    expect(got, label).toEqual(want);
  }
}

describe("readBulkCsv", () => {
  it("csv_stream_equals_parse_bulk_csv_on_fixture_and_documented_edge_cases", async () => {
    const files = await fixtureCsvs();
    expect(files.length).toBeGreaterThan(0);
    const texts: [string, string][] = [];
    for (const f of files) texts.push([f, await readFile(f, "utf8")]);
    for (const [k, v] of Object.entries(CASES)) texts.push([k, v]);
    for (const [label, text] of texts) {
      const want = reference(text);
      expectSame(await collect(text), want, `${label} (one chunk)`);
      expectSame(await collect(text, 1), want, `${label} (1-byte chunks)`);
    }
  });

  it("documented_divergences_from_parse_bulk_csv_are_pinned", async () => {
    // (1) BOM: stripped by the stream reader, kept in the first header cell by parseBulkCsv.
    const bom = "﻿Id,Name\n1,a\n";
    expect(await collect(bom)).toEqual({ header: ["Id", "Name"], rows: [["1", "a"]] });
    expect(await collect(bom, 1)).toEqual({ header: ["Id", "Name"], rows: [["1", "a"]] });
    expect(parseBulkCsv(bom).header).toEqual(["﻿Id", "Name"]);

    // (2) Stray quote mid-field: strict in the stream reader, literal in parseBulkCsv.
    const stray = 'Id,Name\n1,a"b\n';
    const strayGot = await collect(stray);
    expect(strayGot).toBeInstanceOf(ArchiveCsvError);
    expect((strayGot as ArchiveCsvError).reason).toBe("malformed");
    expect(parseBulkCsv(stray).rows).toEqual([["1", 'a"b']]);

    // (3) Lone CR in an unquoted non-last cell: kept by the stream reader, rejected by parseBulkCsv.
    const cr = "a\rb,c\n";
    expect(await collect(cr)).toEqual({ header: ["a\rb", "c"], rows: [] });
    expect(reference(cr)).toBeInstanceOf(ArchiveCsvError);
    expect((reference(cr) as ArchiveCsvError).reason).toBe("carriage-return");
  });

  it("record_larger_than_the_cap_is_too_large", async () => {
    const got = await collect("Id,Name\n1," + "x".repeat(500) + "\n", undefined, 100);
    expect(got).toBeInstanceOf(ArchiveCsvError);
    expect((got as ArchiveCsvError).reason).toBe("too-large");
  });

  it("source_failures_are_rethrown_unchanged", async () => {
    const boom = new Error("store down");
    const src = new Readable({
      read() {
        this.push("Id\n");
        this.destroy(boom);
      },
    });
    await expect(
      (async () => {
        for await (const r of readBulkCsv(src)) void r;
      })(),
    ).rejects.toBe(boom);
  });

  it("no_error_message_contains_cell_content", async () => {
    const S = "SENTINEL-c5v";
    const bad: string[] = [
      "",
      `Id,Name\n1,${S}`,
      `Id,Name\r\n1,${S}\r\n`,
      `Id,Name\n1,"${S}\n`,
      `Id,Name\n1,${S},b\n`,
      `Id,Name\n1,${S}"b\n`,
      `Id,Name\n1,${S}${"x".repeat(300)}\n`,
    ];
    for (const text of bad) {
      const got = await collect(text, undefined, text.length > 200 ? 100 : undefined);
      expect(got, text).toBeInstanceOf(ArchiveCsvError);
      expect(String(got as ArchiveCsvError)).not.toContain("SENTINEL");
      expect((got as ArchiveCsvError).message).not.toContain("SENTINEL");
    }
  });
});

function* rows(count: number, onRow: () => void): Generator<Buffer> {
  for (let i = 0; i < count; i++) {
    onRow();
    yield Buffer.from(i === 0 ? "c0,c1,c2,c3,c4,c5,c6,c7,c8,c9\n" : `${i},b${i},c,d,e,f,g,h,i,j\n`);
  }
}

describe("readBulkCsv memory", () => {
  it("reader_never_runs_more_than_one_batch_ahead_of_the_sink", async () => {
    let produced = 0;
    let consumed = 0;
    const src = Readable.from(
      rows(200_000, () => produced++),
      { objectMode: false },
    );
    let worst = 0;
    for await (const r of readBulkCsv(src)) {
      void r;
      consumed++;
      if (consumed % 1000 === 0) {
        await new Promise((res) => setImmediate(res));
        worst = Math.max(worst, produced - consumed);
        expect(produced - consumed).toBeLessThan(20_000);
      }
    }
    expect(consumed).toBe(200_000);
    expect(worst).toBeLessThan(20_000);
  });

  it("heap_does_not_grow_with_row_count", async (ctx) => {
    setFlagsFromString("--expose-gc");
    const gc = runInNewContext("gc") as (() => void) | undefined;
    if (typeof gc !== "function") {
      ctx.skip("needs gc to measure heap");
      return;
    }
    async function peak(count: number): Promise<number> {
      gc!();
      let max = 0;
      let n = 0;
      for await (const r of readBulkCsv(Readable.from(rows(count, () => undefined), { objectMode: false }))) {
        void r;
        // Collect first: the claim is about what the reader retains, and uncollected garbage
        // depends on GC timing, which shifts when the whole suite runs in parallel.
        if (++n % 10_000 === 0) {
          gc!();
          max = Math.max(max, process.memoryUsage().heapUsed);
        }
      }
      return max;
    }
    const small = await peak(50_000);
    const large = await peak(200_000);
    expect(large).toBeLessThan(small + 16 * 1024 * 1024);
  });
});
