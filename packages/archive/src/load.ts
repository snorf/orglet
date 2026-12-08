/**
 * orglet archive load (Phase 18): fills an empty archive org from a Heimdall index plus object store. Selection happens in the index, each CSV is read once,
 * rows go straight to the target through a sink, one transaction per object; everything the load cannot hold is counted by name, never echoed (D-15).
 *
 * Records listed in the erasure ledger (Phase 19) are dropped from the winner stream before any CSV is read.
 *
 * Memory: one map entry per winner of the CSV being read (15-character Id, version, flags), one LOAD_BATCH_ROWS batch, one index fetch batch and the csv_id -> path map.
 */
import type { Readable } from "node:stream";
import {
  freezeSchema,
  pushDiagnostic,
  type BuildResult,
  type Diagnostic,
  type DiagnosticSink,
  type FieldDef,
  type InfoDiagnostic,
  type SObjectDef,
} from "@orglet/metadata";
import {
  KeyPrefixError,
  formatSalesforceDatetime,
  markArchiveLoaded,
  quote,
  readErasedIdSet,
  readOrgMode,
  setArchiveLoadState,
  tableName,
  type Pool,
  type PoolClient,
} from "@orglet/schema";
import { checkBlobs, type BlobCheckResult } from "./blobcheck.js";
import { danglingReferenceCensus } from "./census.js";
import { archiveCoerce, isCalendarDate, type CoerceIssue } from "./coerce.js";
import { ArchiveCsvError } from "./csv.js";
import { readBulkCsv } from "./csvstream.js";
import { epochSeconds } from "./keys.js";
import { ObjectNotFoundError, blobStoreConfigFor, normalizeS3Path, type ObjectStore, type StoreLocation } from "./objectstore.js";
import { ArchiveOrgError, createArchiveOrg } from "./org.js";
import { sanitizeError } from "./sanitize.js";
import { planCsvColumns, type CsvColumnPlan } from "./plan.js";
import { deriveKeyPrefixMapping, preflightKeyPrefixes, readPersistedKeyPrefixes } from "./preflight.js";
import { ArchiveIndexError, failedBackupRuns, observedKeyPrefixes, readCsvPaths, resolveOrgId, streamWinners, type IndexWinner } from "./select.js";
import { LOAD_BATCH_ROWS, chooseSink, type RowSink, type SinkChoice } from "./sink.js";

/** Messages carry object names, field names, store keys and counts only. */
export class ArchiveLoadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArchiveLoadError";
  }
}

export interface LoadOptions {
  orgSchema: string;
  /** Read-only use; a different server from the target when the target is pglite (the socket serves one session). */
  index: Pool;
  store: ObjectStore;
  /** Source text and the persisted blob store config. */
  location: StoreLocation;
  /** Raw --as-of value. */
  asOf?: string;
  /** --org-id. */
  orgId?: string;
  /** Default "auto". */
  sink?: SinkChoice;
  onObject?: (r: ObjectLoadReport) => void | Promise<void>;
}

export interface ObjectLoadReport {
  object: string;
  csvFiles: number;
  loaded: number;
  deleted: number;
  skippedVersions: number;
  ties: number;
  rejected: number;
  dangling: number;
}

export interface LoadTotals {
  objects: number;
  loaded: number;
  deleted: number;
  skippedVersions: number;
  ties: number;
  rejected: number;
  dangling: number;
  unmodelledRecords: number;
  /** Phase 19 D-18: winners not loaded because the erasure ledger lists them. */
  ledgerSkipped: number;
}

export interface LoadReport {
  version: 1;
  /** refused: nothing written; failed: the org is left in load state "failed". */
  state: "loaded" | "failed" | "refused";
  asOf: string | null;
  sink: "copy" | "insert" | null;
  objects: ObjectLoadReport[];
  /** Phase 19 D-18: per object, records skipped because the erasure ledger lists them; counts only, sorted by object (code point). */
  ledgerSkipped: { object: string; count: number }[];
  totals: LoadTotals;
  blobs: BlobCheckResult | null;
  /** UNSUPPORTED:archive-* (warnings). */
  diagnostics: Diagnostic[];
  /** createArchiveOrg warnings, then formatDiagnostic(d) for each diagnostic, in order. */
  warnings: string[];
  info: InfoDiagnostic[];
  abort: { reason: string; hint: "reset" | "key-prefix" | "none" } | null;
}

/** A bare date means the end of that day in UTC (A-13); the bound is whole epoch seconds, the index resolution. */
export function parseAsOf(raw: string): { asOf: string; versionBound: number } {
  const fail = (): never => {
    throw new ArchiveLoadError("--as-of must be an ISO date (YYYY-MM-DD) or datetime");
  };
  let asOf: string;
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    if (!isCalendarDate(raw)) return fail();
    asOf = `${raw}T23:59:59.999+0000`;
  } else {
    const coerced = archiveCoerce({ type: "DateTime", nillable: true } as FieldDef, raw);
    if (coerced.value === null) return fail();
    asOf = coerced.value;
  }
  return { asOf, versionBound: epochSeconds(asOf) };
}

interface WinnerState {
  version: number;
  isDeleted: boolean;
  matched: boolean;
}

/** Per-object tallies, values never kept. */
interface ObjectTally {
  uncoercible: Map<string, { type: string; n: number }>;
  picklist: Map<string, number>;
  length: Map<string, number>;
  required: Map<string, number>;
  lacking: Map<string, number>;
  duplicates: Map<string, number>;
  derived: Set<string>;
  noModstampKeys: string[];
}

interface ObjectRun {
  obj: SObjectDef;
  client: PoolClient;
  report: ObjectLoadReport;
  tally: ObjectTally;
}

interface Group {
  objectName: string;
  csvId: number | null;
  winners: IndexWinner[];
}

function bump<K>(map: Map<K, number>, key: K, by = 1): void {
  map.set(key, (map.get(key) ?? 0) + by);
}

/** Consecutive winners (ordered by object, csv_id, id) with the same object and csv_id; at most one CSV's winners are held. */
async function* groupsOf(winners: AsyncIterable<IndexWinner>): AsyncGenerator<Group> {
  let current: Group | undefined;
  for await (const w of winners) {
    if (current !== undefined && current.objectName === w.objectName && current.csvId === w.csvId) {
      current.winners.push(w);
      continue;
    }
    if (current !== undefined) yield current;
    current = { objectName: w.objectName, csvId: w.csvId, winners: [w] };
  }
  if (current !== undefined) yield current;
}

function sanitizeAbort(err: unknown): string {
  return sanitizeError(err, [ArchiveLoadError, ArchiveIndexError, KeyPrefixError, ArchiveOrgError, ObjectNotFoundError, ArchiveCsvError]);
}

const byObject = ([a]: [string, number], [b]: [string, number]): number => (a < b ? -1 : a > b ? 1 : 0);

/** Phase 19 ERASE-02: a ledgered record is dropped before its CSV is read, so no row of it is ever written; skips are counted per object, Ids are never kept. */
async function* withoutErased(winners: AsyncIterable<IndexWinner>, erased: ReadonlySet<string>, skipped: Map<string, number>): AsyncGenerator<IndexWinner> {
  for await (const w of winners) {
    if (erased.size > 0 && erased.has(w.id.slice(0, 15))) {
      bump(skipped, w.objectName);
      continue;
    }
    yield w;
  }
}

function emptyTally(): ObjectTally {
  return { uncoercible: new Map(), picklist: new Map(), length: new Map(), required: new Map(), lacking: new Map(), duplicates: new Map(), derived: new Set(), noModstampKeys: [] };
}

function sumTotals(objects: ObjectLoadReport[], unmodelledRecords: number, ledgerSkipped: number): LoadTotals {
  const t: LoadTotals = { objects: objects.length, loaded: 0, deleted: 0, skippedVersions: 0, ties: 0, rejected: 0, dangling: 0, unmodelledRecords, ledgerSkipped };
  for (const o of objects) {
    t.loaded += o.loaded;
    t.deleted += o.deleted;
    t.skippedVersions += o.skippedVersions;
    t.ties += o.ties;
    t.rejected += o.rejected;
    t.dangling += o.dangling;
  }
  return t;
}

export async function loadArchive(target: Pool, build: BuildResult, options: LoadOptions): Promise<LoadReport> {
  const { orgSchema, index, store, location } = options;
  const diag: DiagnosticSink = { warnings: [], diagnostics: [] };
  const info: InfoDiagnostic[] = [];
  const objects: ObjectLoadReport[] = [];
  let unmodelledRecords = 0;
  let asOf: string | null = null;
  let sinkKind: "copy" | "insert" | null = null;
  let blobs: BlobCheckResult | null = null;
  let createdWarnings: string[] = [];
  let created = false;
  let active: ObjectRun | undefined;
  const skipped = new Map<string, number>();

  const report = (state: LoadReport["state"], abort: LoadReport["abort"]): LoadReport => ({
    version: 1,
    state,
    asOf,
    sink: sinkKind,
    objects,
    ledgerSkipped: [...skipped].sort(byObject).map(([object, count]) => ({ object, count })),
    totals: sumTotals(objects, unmodelledRecords, [...skipped.values()].reduce((a, b) => a + b, 0)),
    blobs,
    diagnostics: diag.diagnostics,
    warnings: [...createdWarnings, ...diag.warnings],
    info,
    abort,
  });
  const addInfo = (area: string, message: string, object?: string, field?: string): void => {
    info.push({ area, message, ...(object !== undefined ? { object } : {}), ...(field !== undefined ? { field } : {}), severity: "info" });
  };
  const warn = (area: string, message: string, object?: string, field?: string): void => {
    pushDiagnostic(diag, { area, message, ...(object !== undefined ? { object } : {}), ...(field !== undefined ? { field } : {}) });
  };

  let hint: "reset" | "key-prefix" | "none" = "none";
  try {
    // 1. Pre-flight, no writes.
    let versionBound: number | undefined;
    if (options.asOf !== undefined) {
      const parsed = parseAsOf(options.asOf);
      asOf = parsed.asOf;
      versionBound = parsed.versionBound;
    }
    const orgId = await resolveOrgId(index, options.orgId);
    const erased = await readErasedIdSet(target, orgId);
    hint = "reset";
    const existing = await readOrgMode(target, orgSchema);
    const tables = await target.query<{ n: string }>("SELECT count(*)::text AS n FROM information_schema.tables WHERE table_schema = $1", [orgSchema]);
    if (existing.mode === "archive" || Number(tables.rows[0]?.n ?? 0) > 0) {
      throw new ArchiveLoadError(`schema "${orgSchema}" is not empty; archive load fills an empty schema only`);
    }
    hint = "key-prefix";
    const planning = freezeSchema(build);
    const mapping = deriveKeyPrefixMapping(planning.schema, await observedKeyPrefixes(index, orgId));
    preflightKeyPrefixes(planning.schema, mapping, await readPersistedKeyPrefixes(target, orgSchema));
    hint = "none";
    const csvPaths = await readCsvPaths(index);
    for (const f of await failedBackupRuns(index, orgId)) {
      addInfo("archive-backup-run-failed", `${f.objectName}: ${f.runs} failed backup runs in the index; its backup may be incomplete`, f.objectName);
    }
    const sink: RowSink = await chooseSink(target, options.sink ?? "auto");
    sinkKind = sink.kind;

    // 2. Create the org in "loading"; from here a failure leaves it "failed".
    // The mode row is the first write inside createArchiveOrg, so any failure from here on is "failed", not "refused".
    created = true;
    const org = await createArchiveOrg(target, build, {
      orgSchema,
      source: `heimdall backup (${location.kind} store)`,
      ...(asOf !== null ? { asOf } : {}),
      blobStore: blobStoreConfigFor(location, orgId),
      keyPrefixes: mapping,
      loadState: "loading",
      sourceOrgId: orgId,
    });
    hint = "reset";
    createdWarnings = org.warnings;
    const schema = org.build.schema;

    // 3. Stream winners and load object by object.
    let unmodelled: { name: string; n: number } | undefined;
    let cmdt: { name: string; n: number } | undefined;
    const flushSkipped = (): void => {
      if (unmodelled !== undefined) {
        warn("archive-object-unmodelled", `${unmodelled.name}: ${unmodelled.n} records in the backup not loaded; the retrieve does not model the object`, unmodelled.name);
        unmodelled = undefined;
      }
      if (cmdt !== undefined) {
        addInfo("archive-cmdt-skipped", `${cmdt.name}: ${cmdt.n} custom metadata records in the backup not loaded; __mdt rows are seeded from the retrieve`, cmdt.name);
        cmdt = undefined;
      }
    };
    const finishObject = async (): Promise<void> => {
      const run = active;
      if (run === undefined) return;
      await run.client.query("COMMIT");
      await run.client.query(`ANALYZE ${quote(orgSchema)}.${quote(tableName(run.obj))}`);
      active = undefined;
      run.client.release();
      emitObjectDiagnostics(run);
      objects.push(run.report);
      await options.onObject?.(run.report);
    };
    const emitObjectDiagnostics = (run: ObjectRun): void => {
      const name = run.obj.name;
      for (const [field, u] of run.tally.uncoercible) warn("archive-uncoercible", `${name}.${field}: ${u.n} cells could not be read as ${u.type} and were stored as NULL`, name, field);
      for (const [header, n] of run.tally.lacking) warn("archive-column", `${name}.${header}: CSV column not in the retrieve, not loaded (${n} loaded rows had a value)`, name, header);
      for (const [header, n] of run.tally.duplicates) warn("archive-column", `${name}.${header}: repeated CSV column, only the first is loaded (${n} loaded rows had a value)`, name, header);
      if (run.report.rejected > 0) warn("archive-row-rejected", `${name}: ${run.report.rejected} rows not loaded; their Id is not a valid 15- or 18-character Id`, name);
      for (const header of run.tally.derived) addInfo("archive-column-derived", `${name}.${header}: derived column, not stored`, name, header);
      for (const [field, n] of run.tally.picklist) addInfo("archive-picklist-value", `${name}.${field}: ${n} values outside the picklist value set, kept`, name, field);
      for (const [field, n] of run.tally.length) addInfo("archive-text-length", `${name}.${field}: ${n} values longer than the declared length, kept`, name, field);
      for (const [field, n] of run.tally.required) addInfo("archive-required-empty", `${name}.${field}: empty in ${n} rows although required, kept`, name, field);
      for (const key of run.tally.noModstampKeys) addInfo("archive-no-modstamp", `${name}: CSV without SystemModstamp, rows matched by Id only: ${key}`, name);
    };

    try {
      for await (const group of groupsOf(withoutErased(streamWinners(index, orgId, versionBound), erased, skipped))) {
        if (active !== undefined && active.obj.name !== group.objectName) await finishObject();
        if (active === undefined) flushSkipped();
        const first = group.winners[0];
        if (first === undefined) continue;
        if (active === undefined) {
          const obj = schema.getObject(group.objectName);
          if (obj === undefined) {
            if (unmodelled?.name === group.objectName) unmodelled.n += group.winners.length;
            else {
              flushSkipped();
              unmodelled = { name: group.objectName, n: group.winners.length };
            }
            unmodelledRecords += group.winners.length;
            continue;
          }
          if (obj.customMetadata) {
            if (cmdt?.name === obj.name) cmdt.n += group.winners.length;
            else {
              flushSkipped();
              cmdt = { name: obj.name, n: group.winners.length };
            }
            continue;
          }
          flushSkipped();
          const client = await target.connect();
          active = {
            obj,
            client,
            report: { object: obj.name, csvFiles: 0, loaded: 0, deleted: 0, skippedVersions: 0, ties: 0, rejected: 0, dangling: 0 },
            tally: emptyTally(),
          };
          await client.query("BEGIN");
        }
        await loadGroup(active, group, csvPaths, store, sink, orgSchema);
      }
      await finishObject();
      flushSkipped();
    } catch (err) {
      const run = active;
      if (run !== undefined) {
        active = undefined;
        try {
          await run.client.query("ROLLBACK");
        } catch {
          // the connection may already be gone; release below discards it
        }
        run.client.release();
      }
      throw err;
    }

    for (const [object, count] of [...skipped].sort(byObject)) {
      addInfo("archive-ledger-skipped", `${object}: ${count} records in the backup not loaded; the erasure ledger lists them`, object);
    }

    // 4. Census (LOAD-06).
    const dangling = await danglingReferenceCensus(target, schema, orgSchema);
    for (const d of dangling) {
      warn("archive-dangling-reference", `${d.object}.${d.field}: ${d.count} references to records not in the archive (kept as written)`, d.object, d.field);
      const o = objects.find((x) => x.object === d.object);
      if (o) o.dangling += d.count;
    }

    // 5. Blob check (D-04).
    const base = `OrgId=${orgId}/Period=0/`;
    const listing = (async function* (): AsyncGenerator<string> {
      for await (const key of store.list(`${base}files/`)) yield key.slice(base.length);
    })();
    blobs = await checkBlobs(target, schema, orgSchema, listing);
    if (blobs.missing > 0) {
      warn("archive-blob-missing", `ContentVersion: ${blobs.missing} of ${blobs.references} file references have no blob in the store (${blobs.invalidKey} with an invalid key)`, "ContentVersion");
    }

    // 6. Loaded, last (D-06).
    await markArchiveLoaded(target, orgSchema, formatSalesforceDatetime(new Date()));
    return report("loaded", null);
  } catch (err) {
    const reason = sanitizeAbort(err);
    if (!created) {
      return report("refused", { reason, hint: err instanceof KeyPrefixError ? "key-prefix" : hint });
    }
    try {
      await setArchiveLoadState(target, orgSchema, "failed");
    } catch {
      // best effort: the mode row stays "loading", which `up` refuses just the same
    }
    return report("failed", { reason, hint: "reset" });
  }
}

// Reads one CSV of the object and writes its winning rows; throws ArchiveLoadError for every abort condition.
async function loadGroup(run: ObjectRun, group: Group, csvPaths: Map<number, string>, objectStore: ObjectStore, sink: RowSink, schemaName: string): Promise<void> {
  const { obj, client, report: rep, tally } = run;
  if (group.csvId === null) {
    throw new ArchiveLoadError(`${obj.name}: ${group.winners.length} records whose latest version has no CSV file in the index`);
  }
  const path = csvPaths.get(group.csvId);
  if (path === undefined) throw new ArchiveLoadError(`${obj.name}: the index has no csvfiles row for csv_id ${group.csvId}`);
  let key: string;
  try {
    key = normalizeS3Path(path);
  } catch {
    throw new ArchiveLoadError(`${obj.name}: the index names an unusable CSV path for csv_id ${group.csvId}`);
  }

  const winners = new Map<string, WinnerState>();
  for (const w of group.winners) {
    winners.set(w.id.slice(0, 15), { version: w.version, isDeleted: w.isDeleted, matched: false });
    rep.skippedVersions += w.versions - 1;
    if (w.tied) rep.ties += 1;
  }

  let stream: Readable;
  try {
    stream = await objectStore.open(key);
  } catch (err) {
    if (err instanceof ObjectNotFoundError) throw new ArchiveLoadError(`${obj.name}: CSV missing from the store: ${key}`);
    throw err;
  }

  let plan: CsvColumnPlan | undefined;
  let lackingAt: { header: string; index: number }[] = [];
  let duplicateAt: { header: string; index: number }[] = [];
  let idColumn = -1;
  let msColumn: { field: FieldDef; index: number } | undefined;
  let batch: (string | null)[][] = [];
  let unverifiable = 0;
  const sinkColumns = (p: CsvColumnPlan): { column: string; sqlType: string }[] => p.columns.map((c) => ({ column: c.column, sqlType: c.sqlType }));
  const flush = async (): Promise<void> => {
    if (plan === undefined || batch.length === 0) return;
    await sink.write(client, schemaName, tableName(obj), sinkColumns(plan), batch);
    batch = [];
  };

  try {
    for await (const row of readBulkCsv(stream)) {
      if (plan === undefined) {
        plan = planCsvColumns(obj, row);
        if (plan.idIndex < 0) throw new ArchiveLoadError(`${obj.name}: CSV has no Id column: ${key}`);
        idColumn = plan.columns.findIndex((c) => c.index === plan?.idIndex);
        const ms = plan.modstampIndex === undefined ? undefined : plan.columns.find((c) => c.index === plan?.modstampIndex);
        msColumn = ms === undefined ? undefined : { field: ms.field, index: ms.index };
        for (const h of plan.derived) tally.derived.add(h);
        const known = new Set(obj.fields.map((f) => f.name.toLowerCase()));
        const seen = new Set<string>();
        lackingAt = [];
        duplicateAt = [];
        row.forEach((h, index) => {
          const lower = h.toLowerCase();
          if (!known.has(lower)) lackingAt.push({ header: h, index });
          else if (seen.has(lower)) duplicateAt.push({ header: h, index });
          else seen.add(lower);
        });
        rep.csvFiles += 1;
        continue;
      }
      const p = plan;
      const win = winners.get((row[p.idIndex] ?? "").slice(0, 15));
      if (win === undefined) continue;
      if (msColumn !== undefined) {
        const ms = archiveCoerce(msColumn.field, row[msColumn.index] ?? "").value;
        if (ms !== null && epochSeconds(ms) !== win.version) continue;
      }
      if (win.matched) {
        if (msColumn === undefined) unverifiable += 1;
        else rep.ties += 1;
        continue;
      }
      win.matched = true;

      const idCol = p.columns[idColumn];
      const idValue = idCol === undefined ? null : archiveCoerce(idCol.field, row[idCol.index] ?? "").value;
      if (idValue === null) {
        rep.rejected += 1;
        continue;
      }
      const values: (string | null)[] = [];
      const issues: { field: FieldDef; issue: CoerceIssue }[] = [];
      p.columns.forEach((col, i) => {
        if (i === p.isDeletedColumn) {
          const cell = col.index < 0 ? undefined : archiveCoerce(col.field, row[col.index] ?? "");
          if (cell?.issue === "uncoercible") issues.push({ field: col.field, issue: "uncoercible" });
          values.push(win.isDeleted ? "true" : (cell?.value ?? "false"));
          return;
        }
        if (col.index < 0) {
          values.push(null);
          return;
        }
        const c = archiveCoerce(col.field, row[col.index] ?? "");
        if (c.issue !== undefined) issues.push({ field: col.field, issue: c.issue });
        values.push(c.value);
      });
      for (const { field, issue } of issues) {
        if (issue === "uncoercible") {
          const prev = tally.uncoercible.get(field.name);
          if (prev) prev.n += 1;
          else tally.uncoercible.set(field.name, { type: field.type, n: 1 });
        } else bump(issue === "picklist" ? tally.picklist : issue === "length" ? tally.length : tally.required, field.name);
      }
      for (const l of lackingAt) if ((row[l.index] ?? "") !== "") bump(tally.lacking, l.header);
      for (const d of duplicateAt) if ((row[d.index] ?? "") !== "") bump(tally.duplicates, d.header);
      rep.loaded += 1;
      if (win.isDeleted) rep.deleted += 1;
      batch.push(values);
      if (batch.length >= LOAD_BATCH_ROWS) await flush();
    }
  } catch (err) {
    if (err instanceof ArchiveCsvError) throw new ArchiveLoadError(`${obj.name}: CSV cannot be read to its end (${err.reason} at line ${err.line}): ${key}`);
    if (err instanceof ObjectNotFoundError) throw new ArchiveLoadError(`${obj.name}: CSV missing from the store: ${key}`);
    throw err;
  }
  await flush();
  if (unverifiable > 0) {
    throw new ArchiveLoadError(`${obj.name}: ${unverifiable} repeated rows for records in ${key}, which has no SystemModstamp column; the version cannot be verified`);
  }
  let unmatched = 0;
  for (const w of winners.values()) if (!w.matched) unmatched += 1;
  if (unmatched > 0) throw new ArchiveLoadError(`${obj.name}: ${unmatched} records the index lists are missing from ${key}`);
  if (msColumn === undefined) tally.noModstampKeys.push(key);
}
