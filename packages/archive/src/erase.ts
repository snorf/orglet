/** orglet archive erase (Phase 19 ERASE-01/02): irreversible removal of named records from a loaded archive org with raw SQL, outside DmlEngine (no validation rules, triggers, hooks or roll-up recompute; Phase 17 D-19). Every erased or named Id is appended to the value-free erasure ledger so archive load never brings it back. Output carries object names, field names and counts only, never an Id or a value (D-13). */
import { freezeSchema, type BuildResult, type SObjectDef } from "@orglet/metadata";
import {
  KeyPrefixError,
  appendErasures,
  columnName,
  ensureErasureLedger,
  isVirtual,
  keyPrefixOf,
  ledgerKey,
  normalizeId,
  quote,
  readErasedIdSet,
  readOrgMode,
  setSourceOrgId,
  tableName,
  type Pool,
  type PoolClient,
  type Queryable,
} from "@orglet/schema";
import { readPersistedKeyPrefixes } from "./preflight.js";
import { sanitizeError } from "./sanitize.js";

export class ArchiveEraseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArchiveEraseError";
  }
}

export interface EraseInputId {
  /** Canonical 18-character Id. */
  id: string;
  /** Position for messages that must not echo the value (D-13): "--id argument 2", "line 7 of --ids-file". */
  where: string;
}
export interface ParsedEraseIds {
  ids: EraseInputId[];
  duplicates: number;
}

export const ERASE_REASON_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/#-]{0,63}$/;
export const ERASE_OPERATOR_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._@:/#-]{0,63}$/;

const NO_IDS = "no Ids given: pass --id <id> or --ids-file <file>";

/** --id values in order, then --ids-file lines. File: one Id per line, UTF-8 BOM stripped, CRLF accepted, whitespace trimmed, blank lines and lines starting with # skipped. 15- and 18-character spellings collapse; repeats are counted, not refused. */
export function parseEraseIds(args: readonly string[], fileText?: string): ParsedEraseIds {
  const candidates: { value: string; where: string }[] = args.map((a, i) => ({ value: a.trim(), where: `--id argument ${i + 1}` }));
  if (fileText !== undefined) {
    const text = fileText.charCodeAt(0) === 0xfeff ? fileText.slice(1) : fileText;
    text.split(/\r?\n/).forEach((line, i) => {
      const value = line.trim();
      if (value === "" || value.startsWith("#")) return;
      candidates.push({ value, where: `line ${i + 1} of --ids-file` });
    });
  }
  const invalid: string[] = [];
  const seen = new Set<string>();
  const ids: EraseInputId[] = [];
  let duplicates = 0;
  for (const c of candidates) {
    const id = normalizeId(c.value);
    if (id === undefined) {
      invalid.push(c.where);
      continue;
    }
    if (seen.has(id)) {
      duplicates += 1;
      continue;
    }
    seen.add(id);
    ids.push({ id, where: c.where });
  }
  if (invalid.length > 0) {
    const more = invalid.length - 20;
    throw new ArchiveEraseError(`not a 15- or 18-character Salesforce Id: ${invalid.slice(0, 20).join(", ")}${more > 0 ? ` and ${more} more` : ""}; nothing was erased`);
  }
  if (ids.length === 0) throw new ArchiveEraseError(NO_IDS);
  return { ids, duplicates };
}

export interface EraseOptions {
  orgSchema: string;
  ids: readonly EraseInputId[];
  /** Input repeats, reported only. */
  duplicates?: number;
  /** D-01: also erase master-detail and Cascade-lookup descendants. */
  cascade: boolean;
  /** D-10: plan and report only; the transaction is rolled back. */
  dryRun: boolean;
  /** D-09, D-16: required for a real run. */
  reason?: string;
  operator?: string;
  /** Source org Id for an archive loaded before it was recorded; written to the mode row by a real run. */
  orgId?: string;
  /** D-07: removes every Bulk job of the org schema on the erase transaction's client; the CLI passes @orglet/api dropBulkJobs. */
  purgeBulkJobs: (db: Queryable, orgSchema: string) => Promise<number>;
}

export interface EraseObjectReport {
  object: string;
  named: number;
  cascaded: number;
  erased: number;
  notPresent: number;
  ledgered: number;
  alreadyLedgered: number;
}

export interface EraseReport {
  version: 1;
  /** planned: dry run, nothing written; erased: committed; refused: rejected before any write; failed: rolled back, nothing changed. */
  state: "planned" | "erased" | "refused" | "failed";
  cascade: boolean;
  objects: EraseObjectReport[];
  /** D-02: detail records that block a run without cascade. */
  blockingChildren: { object: string; count: number }[];
  /** D-03: lookups on surviving rows that keep an erased Id. */
  references: { object: string; field: string; count: number }[];
  bulkJobsPurged: number | null;
  duplicates: number;
  notices: string[];
  totals: { named: number; cascaded: number; erased: number; notPresent: number; ledgered: number; alreadyLedgered: number; references: number };
  abort: { reason: string; hint: "cascade" | "org-id" | "none" } | null;
}

export const ERASE_NOTICES = {
  derived: "only the named records and, with --cascade, their detail records are erased; values copied from them into other records (formula values frozen at backup time, free text) are not touched; name those records too",
  references: "lookups on other records that point at an erased record keep the Id (counted above); relationship traversal yields null",
  files: "file chain not followed: ContentVersion, ContentDocument and ContentDocumentLink records are erased exactly as named; other versions, the document and its links are kept, and the file bytes remain in the backup store",
  backup: "the backup store and its index are not changed; the erasure ledger keeps these records out of every later archive load of this org",
  residue: "Postgres keeps dead row versions, WAL and database backups until they are vacuumed, recycled or expired; orglet runs no VACUUM; that residue is the operator's responsibility",
  server: "stop orglet up for this org before erasing: a Bulk query job running during the erase can store its result after the purge",
} as const;

/** Never expanded as cascade parents (D-04). */
const CONTENT = new Set(["contentdocument", "contentversion", "contentdocumentlink"]);
const CHUNK = 5_000;
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

class Refusal extends ArchiveEraseError {
  constructor(
    message: string,
    readonly hint: "cascade" | "org-id" | "none" = "none",
  ) {
    super(message);
  }
}

interface PlanRow {
  obj: string;
  id: string;
  named: boolean;
  present: boolean;
}

function emptyReport(options: EraseOptions): EraseReport {
  return {
    version: 1,
    state: "refused",
    cascade: options.cascade,
    objects: [],
    blockingChildren: [],
    references: [],
    bulkJobsPurged: null,
    duplicates: options.duplicates ?? 0,
    notices: [],
    totals: { named: 0, cascaded: 0, erased: 0, notPresent: 0, ledgered: 0, alreadyLedgered: 0, references: 0 },
    abort: null,
  };
}

function buildNotices(planObjects: readonly string[], references: number): string[] {
  return [
    ERASE_NOTICES.derived,
    ...(references > 0 ? [ERASE_NOTICES.references] : []),
    ...(planObjects.some((o) => CONTENT.has(o.toLowerCase())) ? [ERASE_NOTICES.files] : []),
    ERASE_NOTICES.backup,
    ERASE_NOTICES.residue,
    ERASE_NOTICES.server,
  ];
}

function gateInputs(options: EraseOptions): void {
  if (options.ids.length === 0) throw new Refusal(NO_IDS);
  if (!options.dryRun) {
    if (options.reason === undefined) throw new Refusal("a real erase needs --reason <reference> (for example a ticket number; no spaces)");
    if (options.operator === undefined) throw new Refusal("a real erase needs --operator <name> (who runs the erase; never taken from the OS user)");
  }
  if (options.reason !== undefined && !ERASE_REASON_PATTERN.test(options.reason)) {
    throw new Refusal("--reason must be 1 to 64 characters of A-Z a-z 0-9 . _ : / # -, starting with a letter or digit");
  }
  if (options.operator !== undefined && !ERASE_OPERATOR_PATTERN.test(options.operator)) {
    throw new Refusal("--operator must be 1 to 64 characters of A-Z a-z 0-9 . _ @ : / # -, starting with a letter or digit");
  }
}

/**
 * Plans, refuses or executes the erase in one transaction on one client; the dry run ends in ROLLBACK. Never throws: every failure becomes a report
 * whose abort reason is sanitised (a pg message can quote a value, D-13).
 */
export async function eraseArchive(pool: Pool, build: BuildResult, options: EraseOptions): Promise<EraseReport> {
  const report = emptyReport(options);
  const { orgSchema } = options;
  const org = quote(orgSchema);
  let plan: PlanRow[] | null = null;
  let references: EraseReport["references"] = [];
  let client: PoolClient | null = null;
  let writing = false;
  try {
    gateInputs(options);
    const mode = await readOrgMode(pool, orgSchema);
    if (mode.mode !== "archive") throw new Refusal(`schema "${orgSchema}" is a live org; archive erase works on archive orgs only`);
    if (mode.loadState !== "loaded") {
      throw new Refusal(`schema "${orgSchema}" is an archive org whose load state is ${mode.loadState ?? "never loaded"}; erase needs a completely loaded archive`);
    }

    if (options.orgId !== undefined) {
      if (normalizeId(options.orgId) === undefined || keyPrefixOf(options.orgId) !== "00D") throw new Refusal("--org-id must be a 15- or 18-character organization Id", "org-id");
      if (mode.sourceOrgId !== undefined && ledgerKey(mode.sourceOrgId) !== ledgerKey(options.orgId)) {
        throw new Refusal("--org-id differs from the source org Id recorded for this archive", "org-id");
      }
    }
    const sourceOrgId = mode.sourceOrgId ?? options.orgId;
    if (sourceOrgId === undefined) {
      throw new Refusal("this archive was loaded before orglet recorded its source org Id; pass --org-id <Id of the backed-up org> once and it is recorded", "org-id");
    }
    const writeBack = mode.sourceOrgId === undefined;

    const schema = freezeSchema(build).schema;
    const persisted = await readPersistedKeyPrefixes(pool, orgSchema);
    const byPrefix = new Map<string, SObjectDef>();
    for (const o of schema.objects.values()) {
      const prefix = persisted.get(o.name.toLowerCase())?.keyPrefix ?? o.keyPrefix;
      if (prefix !== null) byPrefix.set(prefix, o);
    }
    const tablesRes = await pool.query<{ table_name: string }>("SELECT table_name FROM information_schema.tables WHERE table_schema = $1", [orgSchema]);
    const tables = new Set(tablesRes.rows.map((r) => r.table_name));
    const hasTable = (o: SObjectDef): boolean => tables.has(tableName(o));

    const unknownPrefix: string[] = [];
    const metadataIds: string[] = [];
    const objectOf = new Map<string, SObjectDef>();
    for (const input of options.ids) {
      const obj = byPrefix.get(keyPrefixOf(input.id));
      if (obj === undefined) unknownPrefix.push(input.where);
      else if (obj.customMetadata) metadataIds.push(input.where);
      else objectOf.set(input.id, obj);
    }
    if (unknownPrefix.length > 0) throw new Refusal(`no object in this org's retrieve has the key prefix of: ${unknownPrefix.join(", ")}; nothing was erased`);
    if (metadataIds.length > 0) throw new Refusal(`custom metadata records come from the retrieve and cannot be erased: ${metadataIds.join(", ")}; nothing was erased`);

    client = await pool.connect();
    await client.query("BEGIN");
    await client.query("CREATE TEMP TABLE _erase_plan (obj text NOT NULL, id text PRIMARY KEY, named boolean NOT NULL, present boolean NOT NULL) ON COMMIT DROP");
    const named = [...objectOf.entries()];
    for (let i = 0; i < named.length; i += CHUNK) {
      const chunk = named.slice(i, i + CHUNK);
      await client.query("INSERT INTO _erase_plan (obj, id, named, present) SELECT u.obj, u.id, true, false FROM unnest($1::text[], $2::text[]) AS u(obj, id)", [
        chunk.map(([, o]) => o.name),
        chunk.map(([id]) => id),
      ]);
    }
    for (const obj of new Set(objectOf.values())) {
      if (!hasTable(obj)) continue;
      await client.query(`UPDATE _erase_plan p SET present = true WHERE p.obj = $1 AND EXISTS (SELECT 1 FROM ${org}.${quote(tableName(obj))} x WHERE x."id" = p.id)`, [obj.name]);
    }

    // Cascade closure (D-01): fixpoint; only new Ids insert, so cycles terminate.
    for (;;) {
      let inserted = 0;
      const parents = await client.query<{ obj: string }>("SELECT DISTINCT obj FROM _erase_plan WHERE present");
      for (const parentName of parents.rows.map((r) => r.obj).sort(cmp)) {
        if (CONTENT.has(parentName.toLowerCase())) continue;
        for (const rel of schema.childRelationships(parentName).filter((r) => r.cascadeDelete)) {
          const child = schema.getObject(rel.childSObject);
          const field = schema.getField(rel.childSObject, rel.field);
          if (child === undefined || field === undefined || child.customMetadata || isVirtual(field) || !hasTable(child)) continue;
          const res = await client.query(
            `INSERT INTO _erase_plan (obj, id, named, present) SELECT $1, c."id", false, true FROM ${org}.${quote(tableName(child))} c
             WHERE c.${quote(columnName(field))} IN (SELECT id FROM _erase_plan WHERE obj = $2 AND present) ON CONFLICT (id) DO NOTHING`,
            [child.name, parentName],
          );
          inserted += res.rowCount ?? 0;
        }
      }
      if (inserted === 0) break;
    }

    if (!options.cascade) {
      const blocking = await client.query<{ obj: string; n: number }>("SELECT obj, count(*)::int AS n FROM _erase_plan WHERE NOT named GROUP BY obj");
      if (blocking.rows.length > 0) {
        report.blockingChildren = blocking.rows.map((r) => ({ object: r.obj, count: Number(r.n) })).sort((a, b) => cmp(a.object, b.object));
        const total = report.blockingChildren.reduce((s, b) => s + b.count, 0);
        report.notices = buildNotices(
          named.map(([, o]) => o.name),
          0,
        );
        throw new Refusal(`${total} detail records would be left without their master; re-run with --cascade or name them; nothing was erased`, "cascade");
      }
    }

    const rowsRes = await client.query<PlanRow>("SELECT obj, id, named, present FROM _erase_plan");
    plan = rowsRes.rows;
    const planObjects = [...new Set(plan.filter((r) => r.present).map((r) => r.obj))].sort(cmp);
    const planObjectsLower = new Set(planObjects.map((o) => o.toLowerCase()));

    // D-03: lookups on surviving rows that keep an erased Id, counted before any delete.
    const found: EraseReport["references"] = [];
    for (const o of [...schema.objects.values()].sort((a, b) => cmp(a.name, b.name))) {
      if (o.customMetadata || !hasTable(o)) continue;
      for (const f of [...o.fields].sort((a, b) => cmp(a.name, b.name))) {
        if ((f.type !== "Lookup" && f.type !== "MasterDetail") || isVirtual(f)) continue;
        const targets = (f.referenceTo ?? []).flatMap((n) => {
          const t = schema.getObject(n);
          return t !== undefined && planObjectsLower.has(t.name.toLowerCase()) ? [t.name] : [];
        });
        if (targets.length === 0) continue;
        const res = await client.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM ${org}.${quote(tableName(o))} c
           WHERE c.${quote(columnName(f))} IN (SELECT id FROM _erase_plan WHERE present AND obj = ANY($1::text[]))
           AND NOT EXISTS (SELECT 1 FROM _erase_plan p WHERE p.id = c."id")`,
          [planObjects.filter((p) => targets.some((t) => t.toLowerCase() === p.toLowerCase()))],
        );
        const n = Number(res.rows[0]?.n ?? 0);
        if (n > 0) found.push({ object: o.name, field: f.name, count: n });
      }
    }
    references = found.sort((a, b) => cmp(a.object, b.object) || cmp(a.field, b.field));

    const already = await readErasedIdSet(client, sourceOrgId);
    const perObject = new Map<string, EraseObjectReport>();
    const row = (obj: string): EraseObjectReport => {
      let r = perObject.get(obj);
      if (r === undefined) {
        r = { object: obj, named: 0, cascaded: 0, erased: 0, notPresent: 0, ledgered: 0, alreadyLedgered: 0 };
        perObject.set(obj, r);
      }
      return r;
    };
    for (const p of plan) {
      const r = row(p.obj);
      if (p.named) r.named += 1;
      else r.cascaded += 1;
      if (p.present) r.erased += 1;
      else r.notPresent += 1;
      if (already.has(p.id.slice(0, 15))) r.alreadyLedgered += 1;
      else r.ledgered += 1;
    }

    let state: EraseReport["state"] = "planned";
    if (options.dryRun) {
      await client.query("ROLLBACK");
    } else {
      writing = true;
      await ensureErasureLedger(client);
      if (writeBack) await setSourceOrgId(client, orgSchema, sourceOrgId);
      const reason = options.reason ?? "";
      const operator = options.operator ?? "";
      for (const obj of planObjects) {
        const def = schema.getObject(obj);
        if (def === undefined) continue;
        const res = await client.query(`DELETE FROM ${org}.${quote(tableName(def))} WHERE "id" IN (SELECT id FROM _erase_plan WHERE obj = $1 AND present)`, [obj]);
        row(obj).erased = res.rowCount ?? 0;
      }
      const added = await appendErasures(
        client,
        { sourceOrgId, reason, operator, orgSchema },
        plan.map((r) => ({ recordId: r.id, objectName: r.obj })),
      );
      for (const r of perObject.values()) {
        const total = r.named + r.cascaded;
        r.ledgered = added.get(r.object) ?? 0;
        r.alreadyLedgered = total - r.ledgered;
      }
      report.bulkJobsPurged = await options.purgeBulkJobs(client, orgSchema);
      await client.query("COMMIT");
      state = "erased";
    }

    report.state = state;
    report.objects = [...perObject.values()].sort((a, b) => cmp(a.object, b.object));
    report.references = references;
    report.notices = buildNotices([...perObject.keys()], references.length);
    const sum = (k: Exclude<keyof EraseObjectReport, "object">): number => report.objects.reduce((s, o) => s + o[k], 0);
    report.totals = {
      named: sum("named"),
      cascaded: sum("cascaded"),
      erased: sum("erased"),
      notPresent: sum("notPresent"),
      ledgered: sum("ledgered"),
      alreadyLedgered: sum("alreadyLedgered"),
      references: references.reduce((s, r) => s + r.count, 0),
    };
    return report;
  } catch (err) {
    if (client !== null) await client.query("ROLLBACK").catch(() => undefined);
    report.state = writing ? "failed" : "refused";
    report.objects = [];
    report.references = [];
    report.bulkJobsPurged = null;
    report.totals = { named: 0, cascaded: 0, erased: 0, notPresent: 0, ledgered: 0, alreadyLedgered: 0, references: 0 };
    report.abort = { reason: sanitizeError(err, [ArchiveEraseError, KeyPrefixError]), hint: err instanceof Refusal ? err.hint : "none" };
    return report;
  } finally {
    client?.release();
  }
}
