/**
 * The save pipeline: Salesforce's documented order of execution for insert, update, upsert,
 * delete and undelete, minus Apex and Flow (which plug in through TriggerExecutor).
 *
 * Per call: one transaction, or a savepoint inside the caller's transaction when one is supplied
 * (Bulk ingest commits a chunk and its results together); each record is written under its own
 * savepoint so partial success works, and allOrNone rolls the whole call back. Roll-up summaries are recomputed after
 * the batch's after-hooks, and a parent that refuses the recomputed row rolls back exactly the
 * children that point at it.
 */
import type { FieldDef, FormulaFailure, OrgSchema, SObjectDef } from "@orglet/metadata";
import {
  completedRollupBackfills,
  DEFAULT_ORG_SCHEMA,
  ensureRollupBackfillTable,
  formatSalesforceDatetime,
  generateId,
  isFormulaRollup,
  keyPrefixOf,
  markRollupBackfilled,
  matchLookupTarget,
  rollupBackfillKey,
  rollupBackfillSql,
  rollupSelectSql,
  withTransaction,
  type Pool, type PoolClient, type VirtualChildren, type VirtualRows } from "@orglet/schema";
import { asString, type EvaluationContext, type RecordData } from "@orglet/formula";
import { InlineBlobStore, type BlobStore } from "./blobs.js";
import { coerceRecord, coerceValue } from "./coerce.js";
import { Errors, failure, readOnlyArchive, saveError, unknownSObject, type SaveError, type SaveResult } from "./errors.js";
import { ChangeBus, type ChangeEvent, type ChangeType } from "./events.js";
import { finishVersion, mirrorDocument, placeVersion, prepareVersion, type PreparedFile } from "./files.js";
import { applyCompoundFields, applyFormulaFields, FormulaRegistry } from "./formulas.js";
import type { DmlOperation, Session, TriggerContext, TriggerExecutor } from "./hooks.js";
import { loadParents } from "./parents.js";
import { affectedParents, RollupRegistry, type ParentGroup, type RollupKind } from "./rollups.js";
import type { CustomMetadataPlan } from "./seed.js";
import { formatAutoNumber, Store } from "./store.js";

export interface EngineOptions {
  orgSchema?: string;
  /** Custom-metadata records (planCustomMetadataSeed) for $CustomMetadata formulas; without it every record is unknown (blank + warning). */
  customMetadata?: CustomMetadataPlan;
  executors?: TriggerExecutor[];
  /**
   * Data-migration mode: records may carry their original Id and audit fields, lookups are
   * not checked (so parents and children can arrive in any order), object- and field-level
   * create/update/delete flags are not enforced, and validation rules and hooks are bypassed.
   * Postgres foreign keys are disabled for the session while it is on.
   */
  importMode?: boolean;
  /** Where file bytes live; defaults to the inline bytea store. Archive mode plugs its external store in here, Phase 17/18. */
  blobs?: BlobStore;
  /** Phase 17 (D-05, D-13): an archive org refuses every DML call first, before rules, hooks or lookups. Default "live". Mutually exclusive with importMode. */
  mode?: "live" | "archive";
  /** Archive only: the backup's as-of date, named in the refusal message. */
  asOf?: string;
}

/**
 * A caller-owned transaction a DML call can join. The engine runs on `client` inside
 * `SAVEPOINT dml_run`, never issues BEGIN/COMMIT/ROLLBACK itself, and appends its change
 * events to `events` instead of publishing them; whoever commits publishes them afterwards
 * (DmlEngine.transaction does). In import mode the replica session_replication_role set by
 * the call lasts until the caller's transaction ends.
 */
export interface DmlTransaction {
  readonly client: PoolClient;
  readonly events: ChangeEvent[];
}

export interface DmlOptions {
  allOrNone?: boolean;
  /** Join the caller's open transaction instead of opening one (see DmlTransaction). */
  transaction?: DmlTransaction;
}

export interface RetrieveOptions {
  includeDeleted?: boolean;
}

interface Work {
  index: number;
  errors: SaveError[];
  /** Coerced client values (insert/update). */
  changes: RecordData;
  /** Previous row (update/delete/undelete). */
  old?: RecordData;
  /** Full new row as it will be written. */
  next: RecordData;
  id?: string;
  created?: boolean;
  /** ContentVersion insert: decoded VersionData and document bookkeeping (files.ts). */
  file?: PreparedFile;
}

interface Globals {
  user?: RecordData;
  profile?: RecordData;
  organization?: RecordData;
  userRole?: RecordData;
  setup?: Map<string, RecordData>;
  /** $Api: present only when the session carries a request context. */
  api?: { baseUrl: string; sessionId: string; organizationId: string };
}

type ObjectOperation = "insert" | "update" | "upsert" | "delete" | "undelete";

const isPgUniqueViolation = (err: unknown): err is { code: string; constraint?: string } =>
  typeof err === "object" && err !== null && (err as { code?: string }).code === "23505";

const NO_IDS: ReadonlySet<string> = new Set<string>();
/** Chain levels a roll-up recompute may climb; load-time cycle detection makes this unreachable in practice. */
const MAX_ROLLUP_DEPTH = 16;

export class DmlEngine {
  readonly store: Store;
  readonly formulas: FormulaRegistry;
  readonly rollups: RollupRegistry;
  readonly bus = new ChangeBus();
  readonly executors: TriggerExecutor[];
  readonly orgSchema: string;
  readonly importMode: boolean;
  readonly blobs: BlobStore;
  readonly mode: "live" | "archive";
  readonly asOf: string | undefined;

  constructor(
    readonly pool: Pool,
    readonly schema: OrgSchema,
    options: EngineOptions = {},
  ) {
    this.mode = options.mode ?? "live";
    this.asOf = options.asOf;
    if (this.mode === "archive" && options.importMode === true) throw new Error("DmlEngine: importMode cannot be combined with an archive org; archive orgs are read-only (Phase 17 D-05)");
    this.orgSchema = options.orgSchema ?? DEFAULT_ORG_SCHEMA;
    this.store = new Store(schema, this.orgSchema);
    this.formulas = new FormulaRegistry(schema, options.customMetadata);
    this.rollups = new RollupRegistry(schema, this.formulas);
    this.executors = options.executors ?? [];
    this.importMode = options.importMode ?? false;
    this.blobs = options.blobs ?? new InlineBlobStore(this.store);
  }

  get warnings(): string[] {
    return this.formulas.warnings;
  }

  get diagnostics(): FormulaFailure[] {
    return this.formulas.diagnostics;
  }

  object(name: string): SObjectDef {
    const obj = this.schema.getObject(name);
    if (!obj) throw unknownSObject(name);
    return obj;
  }

  // D-05: refuse first, so no validation rule, trigger executor or lookup runs; importMode cannot reach here (constructor).
  private refuseArchive(): void {
    if (this.mode === "archive") throw readOnlyArchive(this.asOf);
  }

  /**
   * Object-level createable/updateable/deletable/undeletable flags (the Object Reference's
   * Supported Calls; upsert needs both create and update). Import mode bypasses them, as
   * coerce.ts bypasses field-level flags, so read-only objects can be migrated (D-08). The exception
   * is custom metadata, which is refused in import mode too (D-13).
   */
  private refuse(obj: SObjectDef, operation: ObjectOperation, count: number): SaveResult[] | undefined {
    // D-13: custom metadata is refused even in import mode, a deliberate deviation from Phase 3 D-08's bypass: the record files are the only source of __mdt rows and the D-03 sync would overwrite imported ones. INVALID_TYPE_FOR_OPERATION is a convention here; no data-API StatusCode for custom-metadata DML is documented (D-12, 11-RESEARCH Open Question 2).
    if (this.importMode && obj.customMetadata !== true) return undefined;
    const allowed: Record<ObjectOperation, boolean> = {
      insert: obj.createable,
      update: obj.updateable,
      upsert: obj.createable && obj.updateable,
      delete: obj.deletable,
      undelete: obj.undeletable,
    };
    if (allowed[operation]) return undefined;
    // A fresh error per result, so a caller that mutates one result cannot change another.
    return Array.from({ length: count }, () => failure([Errors.invalidTypeForOperation(`entity type ${obj.name} does not support ${operation}`)]));
  }

  // ---------------------------------------------------------------------------------------
  // Public DML

  async insert(session: Session, sobject: string, inputs: Record<string, unknown>[], options: DmlOptions = {}): Promise<SaveResult[]> {
    this.refuseArchive();
    const obj = this.object(sobject);
    const refused = this.refuse(obj, "insert", inputs.length);
    if (refused) return refused;
    return this.run(session, obj, "insert", options, async (client, globals) => {
      const work = inputs.map((input, index) => this.prepareInsert(obj, input, index));
      await this.saveBatch(client, session, obj, "insert", work, globals);
      return work;
    });
  }

  async update(session: Session, sobject: string, inputs: Record<string, unknown>[], options: DmlOptions = {}): Promise<SaveResult[]> {
    this.refuseArchive();
    const obj = this.object(sobject);
    const refused = this.refuse(obj, "update", inputs.length);
    if (refused) return refused;
    return this.run(session, obj, "update", options, async (client, globals) => {
      const work = inputs.map((input, index) => this.prepareUpdate(obj, input, index));
      await this.attachOld(client, obj, work);
      await this.saveBatch(client, session, obj, "update", work, globals);
      return work;
    });
  }

  async upsert(session: Session, sobject: string, externalIdField: string, inputs: Record<string, unknown>[], options: DmlOptions = {}): Promise<SaveResult[]> {
    this.refuseArchive();
    const obj = this.object(sobject);
    const refused = this.refuse(obj, "upsert", inputs.length);
    if (refused) return refused;
    const extField = this.schema.getField(obj.name, externalIdField);
    if (!extField || !(extField.idLookup || extField.name === "Id")) {
      return inputs.map(() => failure([Errors.invalidField(externalIdField, obj.name)]));
    }
    return this.run(session, obj, "insert", options, async (client, globals) => {
      const inserts: Work[] = [];
      const updates: Work[] = [];
      const all: Work[] = [];
      for (const [index, input] of inputs.entries()) {
        const raw = input[extField.name] ?? input[externalIdField];
        const coerced = coerceValue(extField, raw);
        if (coerced.error || coerced.value === null) {
          const w: Work = { index, errors: [coerced.error ?? Errors.requiredMissing([extField.name])], changes: {}, next: {}, created: false };
          all.push(w);
          continue;
        }
        const matches = extField.name === "Id" ? [...(await this.store.loadByIds(client, obj, [String(coerced.value)])).values()] : await this.store.findByField(client, obj, extField, coerced.value);
        if (matches.length > 1) {
          const w: Work = { index, errors: [Errors.duplicateExternalId(extField.name, String(coerced.value), matches.map((m) => asString(m["Id"])))], changes: {}, next: {}, created: false };
          all.push(w);
        } else if (matches.length === 1) {
          const existing = matches[0] as RecordData;
          const w = this.prepareUpdate(obj, { ...input, Id: existing["Id"] }, index);
          w.old = existing;
          w.created = false;
          updates.push(w);
          all.push(w);
        } else {
          const w = this.prepareInsert(obj, { ...input, [extField.name]: coerced.value }, index);
          w.created = true;
          inserts.push(w);
          all.push(w);
        }
      }
      if (inserts.length > 0) await this.saveBatch(client, session, obj, "insert", inserts, globals);
      if (updates.length > 0) await this.saveBatch(client, session, obj, "update", updates, globals);
      return all;
    });
  }

  async delete(session: Session, sobject: string, ids: string[], options: DmlOptions = {}): Promise<SaveResult[]> {
    this.refuseArchive();
    const obj = this.object(sobject);
    const refused = this.refuse(obj, "delete", ids.length);
    if (refused) return refused;
    return this.run(session, obj, "delete", options, async (client, globals) => {
      const work = ids.map((raw, index) => this.prepareId(obj, raw, index));
      await this.attachOld(client, obj, work);
      await this.deleteBatch(client, session, obj, work, globals);
      return work;
    });
  }

  async undelete(session: Session, sobject: string, ids: string[], options: DmlOptions = {}): Promise<SaveResult[]> {
    this.refuseArchive();
    const obj = this.object(sobject);
    const refused = this.refuse(obj, "undelete", ids.length);
    if (refused) return refused;
    return this.run(session, obj, "undelete", options, async (client, globals) => {
      const work = ids.map((raw, index) => this.prepareId(obj, raw, index));
      await this.attachOld(client, obj, work, true);
      for (const w of work) {
        if (w.errors.length === 0 && w.old && w.old["IsDeleted"] !== true) w.errors.push(Errors.invalidOperation("The record is not in the recycle bin"));
      }
      await this.undeleteBatch(client, session, obj, work, globals);
      return work;
    });
  }

  /** Run `fn` in one transaction that DML calls join via `{ transaction: tx }`; their change events are published after COMMIT. */
  async transaction<T>(fn: (tx: DmlTransaction) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    const tx: DmlTransaction = { client, events: [] };
    let result: T;
    try {
      await client.query("BEGIN");
      result = await fn(tx);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
    await this.bus.publish(tx.events);
    return result;
  }

  /** Load records by ID with formula and compound fields computed; missing IDs are absent. */
  async retrieve(session: Session, sobject: string, ids: string[], options: RetrieveOptions = {}): Promise<Map<string, RecordData>> {
    const obj = this.object(sobject);
    const client = await this.pool.connect();
    try {
      const rows = await this.store.loadByIds(client, obj, ids, options.includeDeleted ?? false);
      await this.project(client, session, obj, [...rows.values()]);
      return rows;
    } finally {
      client.release();
    }
  }

  /** Compute formula and compound fields on already-loaded rows (used by SOQL results too). */
  async project(client: PoolClient, session: Session, obj: SObjectDef, rows: RecordData[]): Promise<void> {
    if (rows.length === 0) return;
    const globals = await this.loadGlobals(client, session);
    const paths = this.formulas.parentPaths(obj, ["fields"]);
    await loadParents(client, this.store, obj, rows, paths);
    // The REST sObject Rows resource returns field values only, so parents loaded to evaluate formulas must not
    // reach recordJson (REST API Developer Guide, "sObject Rows"). Relationship names never equal field API names
    // (Owner vs OwnerId, Account__r vs Account__c).
    const parentKeys = new Set(paths.map((p) => p[0]).filter((k): k is string => k !== undefined));
    for (const row of rows) {
      applyFormulaFields(this.formulas, obj, row, globals);
      applyCompoundFields(obj, row);
      for (const key of parentKeys) delete row[key];
    }
  }

  // ---------------------------------------------------------------------------------------
  // Transaction wrapper

  private async run(session: Session, obj: SObjectDef, operation: DmlOperation, options: DmlOptions, body: (client: PoolClient, globals: Globals) => Promise<Work[]>): Promise<SaveResult[]> {
    const allOrNone = options.allOrNone ?? false;
    const events: ChangeEvent[] = [];
    let results: SaveResult[] = [];
    const external = options.transaction;
    const client = external ? external.client : await this.pool.connect();
    const begin = external ? "SAVEPOINT dml_run" : "BEGIN";
    const commit = external ? "RELEASE SAVEPOINT dml_run" : "COMMIT";
    const rollback = external ? ["ROLLBACK TO SAVEPOINT dml_run", "RELEASE SAVEPOINT dml_run"] : ["ROLLBACK"];
    try {
      await client.query(begin);
      // Import mode: no FK enforcement, so a child can be loaded before its parent.
      if (this.importMode) await client.query("SET LOCAL session_replication_role = replica");
      const globals = await this.loadGlobals(client, session);
      const work = await body(client, globals);
      work.sort((a, b) => a.index - b.index);
      const failed = work.some((w) => w.errors.length > 0);
      if (allOrNone && failed) {
        for (const s of rollback) await client.query(s);
        results = work.map((w) => {
          if (w.errors.length > 0) {
            const f = failure(w.errors);
            if (w.created !== undefined) f.created = w.created;
            return f;
          }
          const r: SaveResult = { success: false, errors: [Errors.rolledBack()] };
          if (w.id) r.id = w.id;
          if (w.created !== undefined) r.created = w.created;
          return r;
        });
        return results;
      }
      await client.query(commit);
      results = work.map((w) => {
        if (w.errors.length > 0) {
          const f = failure(w.errors);
          if (w.created !== undefined) f.created = w.created;
          return f;
        }
        const r: SaveResult = { success: true, errors: [] };
        if (w.id) r.id = w.id;
        if (w.created !== undefined) r.created = w.created;
        return r;
      });
      events.push(...this.eventsFor(obj, operation, work, session));
    } catch (err) {
      for (const s of rollback) await client.query(s).catch(() => undefined);
      throw err;
    } finally {
      if (!external) client.release();
    }
    if (external) external.events.push(...events);
    else await this.bus.publish(events);
    return results;
  }

  private eventsFor(obj: SObjectDef, operation: DmlOperation, work: Work[], session: Session): ChangeEvent[] {
    const ok = work.filter((w) => w.errors.length === 0 && w.id);
    if (ok.length === 0) return [];
    const stamp = formatSalesforceDatetime(new Date());
    const key = generateId("0e1"); // transaction key: any unique token
    const byType = new Map<ChangeType, Work[]>();
    for (const w of ok) {
      const type: ChangeType = operation === "insert" ? (w.created === false ? "UPDATE" : "CREATE") : operation === "update" ? "UPDATE" : operation === "delete" ? "DELETE" : "UNDELETE";
      byType.set(type, [...(byType.get(type) ?? []), w]);
    }
    return [...byType.entries()].map(([changeType, items]) => ({
      entityName: obj.name,
      changeType,
      recordIds: items.map((w) => w.id ?? ""),
      changedFields: changeType === "UPDATE" ? [...new Set(items.flatMap((w) => Object.keys(w.changes)))] : [],
      commitTimestamp: stamp,
      commitUser: session.userId,
      transactionKey: key,
    }));
  }

  private async loadGlobals(client: PoolClient, session: Session): Promise<Globals> {
    const load = async (name: string, id: string) => {
      const obj = this.schema.getObject(name);
      return obj ? (await this.store.loadByIds(client, obj, [id], true)).get(id) : undefined;
    };
    const globals: Globals = {};
    const user = await load("User", session.userId);
    if (user) globals.user = user;
    const profile = await load("Profile", session.profileId);
    if (profile) globals.profile = profile;
    const organization = await load("Organization", session.organizationId);
    if (organization) globals.organization = organization;
    // Only formulas that read $UserRole / $Setup pay for these queries (research Pattern 4).
    if (this.formulas.usesGlobal("$UserRole")) {
      const roleId = user?.["UserRoleId"];
      const role = typeof roleId === "string" ? await load("UserRole", roleId) : undefined;
      if (role) globals.userRole = role;
    }
    if (session.request) globals.api = { baseUrl: session.request.baseUrl, sessionId: session.request.sessionId, organizationId: session.organizationId };
    const settings = this.formulas.settingsUsed();
    if (settings.length > 0) globals.setup = await this.loadHierarchySettings(client, session, settings);
    return globals;
  }

  /**
   * Per-field merge user -> profile -> organization, as Apex `getInstance()` documents for Hierarchy settings.
   * No read-time fallback to the field's defaultValue (orglet choice, D-16): a field no level defines is blank.
   */
  private async loadHierarchySettings(client: PoolClient, session: Session, names: string[]): Promise<Map<string, RecordData>> {
    const result = new Map<string, RecordData>();
    for (const name of names) {
      const obj = this.schema.getObject(name);
      const owner = this.schema.getField(name, "SetupOwnerId");
      if (!obj || !owner) continue;
      const rows: (RecordData | undefined)[] = [];
      for (const id of [session.userId, session.profileId, session.organizationId]) rows.push((await this.store.findByField(client, obj, owner, id))[0]);
      const merged: RecordData = {};
      for (const f of obj.fields) {
        const hit = rows.find((row) => row?.[f.name] !== null && row?.[f.name] !== undefined);
        if (hit) merged[f.name] = hit[f.name];
      }
      result.set(obj.name.toLowerCase(), merged);
    }
    return result;
  }

  // ---------------------------------------------------------------------------------------
  // Preparation

  private prepareInsert(obj: SObjectDef, input: Record<string, unknown>, index: number): Work {
    const coerced = coerceRecord(obj, input, "insert", (n) => this.schema.getField(obj.name, n), this.importMode);
    const w: Work = { index, errors: coerced.errors, changes: coerced.values, next: { ...coerced.values } };
    const given = coerced.values["Id"];
    if (typeof given === "string") {
      // D-08: an object without a key prefix accepts any well-formed Id (coercion already checked the format; import mode only, D-10).
      if (obj.keyPrefix !== null && keyPrefixOf(given) !== obj.keyPrefix) w.errors.push(Errors.malformedId("Id", "Id", given));
      else w.id = given;
      delete w.changes["Id"];
    }
    return w;
  }

  private prepareUpdate(obj: SObjectDef, input: Record<string, unknown>, index: number): Work {
    const coerced = coerceRecord(obj, input, "update", (n) => this.schema.getField(obj.name, n), this.importMode);
    const w: Work = { index, errors: coerced.errors, changes: coerced.values, next: {} };
    const rawId = input["Id"] ?? input["id"];
    if (rawId === undefined || rawId === null || rawId === "") {
      w.errors.push(Errors.missingId());
      return w;
    }
    const idField = this.schema.getField(obj.name, "Id") as FieldDef;
    const id = coerceValue(idField, rawId);
    if (id.error) w.errors.push(id.error);
    else w.id = String(id.value);
    return w;
  }

  private prepareId(obj: SObjectDef, raw: string, index: number): Work {
    const w: Work = { index, errors: [], changes: {}, next: {} };
    const id = coerceValue(this.schema.getField(obj.name, "Id") as FieldDef, raw);
    if (id.error) w.errors.push(id.error);
    else w.id = String(id.value);
    return w;
  }

  private async attachOld(client: PoolClient, obj: SObjectDef, work: Work[], includeDeleted = false): Promise<void> {
    const ids = work.filter((w) => w.id && w.errors.length === 0).map((w) => w.id as string);
    const rows = await this.store.loadByIds(client, obj, ids, true);
    for (const w of work) {
      if (!w.id || w.errors.length > 0) continue;
      if (obj.keyPrefix !== null && keyPrefixOf(w.id) !== obj.keyPrefix) {
        w.errors.push(Errors.malformedId("Id", "Id", w.id));
        continue;
      }
      const old = rows.get(w.id);
      if (!old) w.errors.push(Errors.notFound());
      else if (old["IsDeleted"] === true && !includeDeleted) w.errors.push(Errors.entityDeleted());
      else w.old = old;
    }
  }

  // ---------------------------------------------------------------------------------------
  // Insert / update pipeline

  private async saveBatch(client: PoolClient, session: Session, obj: SObjectDef, operation: "insert" | "update", work: Work[], globals: Globals): Promise<void> {
    const now = formatSalesforceDatetime(new Date());
    const live = () => work.filter((w) => w.errors.length === 0);

    // Build the prospective row: defaults + system fields (insert) or old + changes (update).
    for (const w of live()) {
      if (operation === "insert") {
        if (w.id === undefined) {
          // D-08: never mint an Id for an object without a confirmed key prefix. Outside import mode the
          // object-flag check (createable: false, D-10) has already refused the insert.
          if (obj.keyPrefix === null) {
            w.errors.push(Errors.requiredMissing(["Id"]));
            continue;
          }
          w.id = generateId(obj.keyPrefix);
        }
        w.next = { ...(await this.defaults(client, obj, w.changes, session, globals)), ...w.changes };
        const audit = { IsDeleted: false, CreatedDate: now, CreatedById: session.userId, LastModifiedDate: now, LastModifiedById: session.userId, SystemModstamp: now };
        // Import mode keeps supplied audit values; otherwise the platform sets them.
        for (const [k, v] of Object.entries(audit)) if (!this.importMode || w.changes[k] === undefined) w.next[k] = v;
        w.next["Id"] = w.id;
        if (obj.hasOwner && w.next["OwnerId"] === undefined) w.next["OwnerId"] = session.userId;
        // D-18: a Hierarchy custom-setting row without SetupOwnerId is the org-level default (Apex Developer Guide, Custom Settings).
        if (obj.customSetting === "Hierarchy" && w.next["SetupOwnerId"] === undefined) w.next["SetupOwnerId"] = session.organizationId;
      } else {
        const stamps = this.importMode ? {} : { LastModifiedDate: now, LastModifiedById: session.userId, SystemModstamp: now };
        w.next = { ...(w.old ?? {}), ...w.changes, ...stamps };
      }
    }

    if (operation === "insert" && obj.name === "ContentVersion") {
      for (const w of live()) {
        const { file, errors } = prepareVersion(this.schema, w.changes, w.next, this.importMode);
        w.file = file;
        w.errors.push(...errors);
      }
    }

    // Before hooks may change `next`; anything they touch counts as a change.
    if (!this.importMode) await this.runHooks(session, obj, operation, "before", work.filter((w) => w.errors.length === 0));
    for (const w of live()) {
      if (operation === "update") {
        for (const [k, v] of Object.entries(w.next)) {
          if (w.old && !(k in w.changes) && v !== w.old[k] && typeof v !== "object") w.changes[k] = v;
        }
      }
    }

    for (const w of live()) this.applyPlatformRules(obj, w);

    // System validation that needs the whole row: required fields and references.
    for (const w of live()) this.checkRequired(obj, w, operation);
    if (!this.importMode) await this.checkReferences(client, obj, live());

    // Custom validation rules (bypassed in import mode, like a data load with automation off).
    if (!this.importMode) await this.runValidationRules(client, obj, live(), operation === "insert", globals);

    // Write, one savepoint per record so a unique violation only fails that record.
    const write = async (): Promise<void> => {
      for (const w of live()) {
        await client.query(`SAVEPOINT rec`);
        try {
          if (operation === "insert") {
            const stamp = { now, userId: session.userId };
            if (w.file && !this.importMode) await placeVersion(client, this.store, w.next, w.file, stamp);
            await this.store.insert(client, obj, w.next);
            if (w.file) await finishVersion(client, this.store, this.blobs, w.next, w.file, stamp, this.importMode);
          } else {
            await this.store.update(client, obj, w.id as string, { ...w.changes, ...(this.importMode ? {} : { LastModifiedDate: now, LastModifiedById: session.userId, SystemModstamp: now }) });
            // D-11: the ContentDocument mirrors its latest version; Title is the only mirrored field a version update can change.
            if (obj.name === "ContentVersion" && !this.importMode && w.next["IsLatest"] === true && "Title" in w.changes) {
              await mirrorDocument(client, this.store, w.next, { now, userId: session.userId });
            }
          }
          await client.query(`RELEASE SAVEPOINT rec`);
        } catch (err) {
          await client.query(`ROLLBACK TO SAVEPOINT rec`);
          if (!isPgUniqueViolation(err)) throw err;
          w.errors.push(await this.duplicateError(client, obj, w, err.constraint));
        }
      }
      if (!this.importMode) await this.runHooks(session, obj, operation, "after", live());
    };
    // D-02: roll-ups recompute after the children's after-hooks.
    await this.withRollups(client, obj, work.length, write, () => this.recomputeRollups(client, session, globals, obj, work, operation, NO_IDS));
  }

  // ---------------------------------------------------------------------------------------
  // Roll-up summaries

  /**
   * Runs a batch's writes and after-hooks together with the roll-up recompute under one savepoint. When a parent
   * refuses (rule or hook), the children it blames now carry errors: roll the batch back and replay the survivors,
   * so committed parents only ever reflect committed children (D-03). Terminates because every repeated pass
   * fails at least one more child. Postgres resolves a repeated savepoint name to the most recent one, so nested
   * batches (cascades) each get their own.
   */
  private async withRollups(client: PoolClient, obj: SObjectDef, size: number, body: () => Promise<void>, recompute: () => Promise<number>): Promise<void> {
    if (this.importMode || this.rollups.forChild(obj).length === 0) return body();
    for (let pass = 0; ; pass++) {
      if (pass > size) throw new Error(`roll-up replay on ${obj.name} did not converge`);
      await client.query("SAVEPOINT rollup_batch");
      await body();
      if ((await recompute()) === 0) {
        await client.query("RELEASE SAVEPOINT rollup_batch");
        return;
      }
      await client.query("ROLLBACK TO SAVEPOINT rollup_batch");
      await client.query("RELEASE SAVEPOINT rollup_batch");
    }
  }

  /**
   * Recompute every parent the batch touched, level by level up the master-detail chain, and save each parent whose
   * roll-up values changed through its own rules and hooks. A refusing parent puts its error on every child in the
   * batch that points at it (old or new FK); the chain's blame resolves back to those original children. Returns
   * how many children newly failed, so the caller can replay without them.
   */
  private async recomputeRollups(client: PoolClient, session: Session, globals: Globals, child: SObjectDef, works: Work[], kind: RollupKind, skip: ReadonlySet<string>): Promise<number> {
    const failedBefore = new Set(works.filter((w) => w.errors.length > 0));
    const newlyFailed = () => works.filter((w) => w.errors.length > 0 && !failedBefore.has(w)).length;
    // Parent work -> the original child works it answers for.
    const blame = new Map<Work, Set<Work>>();
    const childrenOf = (s: Set<Work>): Set<Work> => new Set([...s].flatMap((w) => [...(blame.get(w) ?? [w])]));

    let level = affectedParents(this.rollups.forChild(child), works, kind, skip);
    for (let depth = 1; level.length > 0; depth++) {
      if (depth > MAX_ROLLUP_DEPTH) throw new Error(`roll-up recompute on ${child.name} did not settle after ${MAX_ROLLUP_DEPTH} levels`);
      const written = new Map<SObjectDef, Work[]>();
      for (const group of level) {
        const ids = [...group.ids.keys()];
        const fresh = await this.computeRollups(client, group.parent, group.fields, ids);
        const current = await this.store.loadByIds(client, group.parent, ids);
        for (const id of ids) {
          const computed = fresh.get(id);
          const row = current.get(id);
          // A parent deleted meanwhile has nothing to recompute.
          if (!computed || !row) continue;
          const changes: RecordData = {};
          for (const f of group.fields) {
            const value = computed[f.name] ?? null;
            if (value !== (row[f.name] ?? null)) changes[f.name] = value;
          }
          // Unchanged values: no parent save, so no parent hooks or rules either.
          if (Object.keys(changes).length === 0) continue;
          const pw: Work = { index: 0, errors: [], changes, old: row, next: { ...row, ...changes }, id };
          const blamed = childrenOf(group.ids.get(id) ?? new Set<Work>());
          blame.set(pw, blamed);
          if (await this.saveRollupParent(client, session, globals, group.parent, pw)) {
            written.set(group.parent, [...(written.get(group.parent) ?? []), pw]);
          } else {
            for (const w of blamed) if (w.errors.length === 0) w.errors.push(...pw.errors.map((e) => saveError(e.statusCode, e.message)));
          }
        }
      }
      // The pass is rolled back and replayed anyway; climbing further would only run hooks for nothing.
      if (newlyFailed() > 0) break;
      const next: ParentGroup<Work>[] = [];
      for (const [parentObj, parents] of written) next.push(...affectedParents(this.rollups.forChild(parentObj), parents, "update", skip));
      level = next;
    }
    return newlyFailed();
  }

  /** Fresh roll-up values per parent id. Roll-ups over stored fields: one SQL statement exactly as before (D-16). Roll-ups over formula fields: the live children of these parents are loaded, their formulas evaluated in TS and handed to the same SQL aggregate as a derived table (D-15); cost is O(children of the affected parents). */
  private async computeRollups(client: PoolClient, parent: SObjectDef, fields: FieldDef[], ids: string[]): Promise<Map<string, RecordData>> {
    const viaFormula = fields.filter((f) => this.rollups.binding(f)?.formulaBacked === true);
    const sqlOnly = fields.filter((f) => !viaFormula.includes(f));
    const fresh = new Map<string, RecordData>();
    const run = async (subset: FieldDef[], virtual?: VirtualChildren): Promise<void> => {
      if (subset.length === 0) return;
      const { sql, params } = rollupSelectSql(this.orgSchema, this.schema, parent, subset, ids, virtual);
      for (const r of (await client.query<RecordData>(sql, params)).rows) {
        const id = asString(r["Id"]);
        fresh.set(id, { ...fresh.get(id), ...r });
      }
    };
    await run(sqlOnly);
    if (viaFormula.length > 0) await run(viaFormula, await this.evaluateChildren(client, viaFormula, ids));
    return fresh;
  }

  /** Evaluated formula values of the live children of `parentIds`, per child object, for the formula-backed roll-ups in `fields`. */
  private async evaluateChildren(client: PoolClient, fields: FieldDef[], parentIds: string[]): Promise<VirtualChildren> {
    const byChild = new Map<string, { child: SObjectDef; fks: FieldDef[]; only: Set<string> }>();
    for (const f of fields) {
      const binding = this.rollups.binding(f);
      if (!binding) continue;
      const key = binding.child.name.toLowerCase();
      const entry = byChild.get(key) ?? { child: binding.child, fks: [], only: new Set<string>() };
      const fk = this.schema.getField(binding.child.name, binding.rollup.foreignKey);
      if (fk && !entry.fks.includes(fk)) entry.fks.push(fk);
      for (const name of binding.formulas) entry.only.add(name.toLowerCase());
      byChild.set(key, entry);
    }
    const out = new Map<string, VirtualRows>();
    for (const [key, { child, fks, only }] of byChild) {
      const rows = new Map<string, RecordData>();
      for (const fk of fks) for (const r of await this.store.childrenOf(client, child, fk, parentIds)) rows.set(asString(r["Id"]), r);
      out.set(key, this.virtualRows(child, [...rows.values()], [...only]));
    }
    return out;
  }

  /** Evaluate `formulas` (and nothing else) on each row in place and shape the result as the derived-table input of a formula roll-up. */
  private virtualRows(child: SObjectDef, list: RecordData[], formulas: Iterable<string>): VirtualRows {
    const only = new Set([...formulas].map((n) => n.toLowerCase()));
    // Empty context: admitted formulas read only the record and compile-time constants (D-01).
    for (const row of list) applyFormulaFields(this.formulas, child, row, {}, only);
    const values = new Map<string, ReadonlyArray<string | number | boolean | null>>();
    for (const name of only) {
      const def = this.schema.getField(child.name, name);
      if (def) values.set(name, list.map((r) => sqlValue(r[def.name], def)));
    }
    return { ids: list.map((r) => asString(r["Id"])), values };
  }

  /**
   * Backfill every roll-up that reads a formula field (isFormulaRollup) and has no _orglet.rollup_backfills row for this org
   * (Phase 13 D-10, D-11): lower chain levels first, each column in its own transaction together with its marker row, so a
   * crash leaves the column to be redone by the next call. A data load, not a save: no parent rules, hooks, audit stamps or
   * change events (D-12); runs in import mode too (D-13). Called by orglet up after migrate() committed (never inside its
   * transaction, Phase 8: pending FK trigger events block later DDL). Returns the `Object.Field` names it computed; a later
   * `orglet rollup --recompute` (ROLLX-01) can reuse it.
   */
  async backfillFormulaRollups(): Promise<string[]> {
    this.refuseArchive();
    await ensureRollupBackfillTable(this.pool);
    const done = await completedRollupBackfills(this.pool, this.orgSchema);
    const todo = this.rollups
      .all()
      .filter((b) => isFormulaRollup(this.schema, b.field) && !done.has(rollupBackfillKey(b.parent.name, b.field.name)))
      .sort((a, b) => this.rollups.level(a.field) - this.rollups.level(b.field));
    for (const b of todo) {
      try {
        await withTransaction(this.pool, async (client) => {
          let virtual: VirtualChildren | undefined;
          if (b.formulaBacked) {
            const rows = await this.store.liveRows(client, b.child);
            virtual = new Map([[b.child.name.toLowerCase(), this.virtualRows(b.child, rows, b.formulas)]]);
          }
          const { sql, params } = rollupBackfillSql(this.orgSchema, this.schema, b.parent, b.field, virtual);
          await client.query(sql, params);
          await markRollupBackfilled(client, this.orgSchema, b.parent.name, b.field.name);
        });
      } catch (err) {
        throw new Error(`roll-up backfill of ${b.parent.name}.${b.field.name} failed: ${(err as Error).message}`, { cause: err });
      }
    }
    return todo.map((b) => `${b.parent.name}.${b.field.name}`);
  }

  /** The parent's save procedure for a roll-up change (D-01, D-02): before-hooks, its rules, the UPDATE, after-hooks. No audit stamps. */
  private async saveRollupParent(client: PoolClient, session: Session, globals: Globals, obj: SObjectDef, pw: Work): Promise<boolean> {
    await this.runHooks(session, obj, "update", "before", [pw]);
    for (const [k, v] of Object.entries(pw.next)) {
      if (pw.old && !(k in pw.changes) && v !== pw.old[k] && typeof v !== "object") pw.changes[k] = v;
    }
    if (pw.errors.length === 0) await this.runValidationRules(client, obj, [pw], false, globals);
    if (pw.errors.length > 0) return false;

    await client.query("SAVEPOINT rollup_parent");
    try {
      await this.store.update(client, obj, pw.id as string, pw.changes);
      await this.runHooks(session, obj, "update", "after", [pw]);
    } catch (err) {
      await client.query("ROLLBACK TO SAVEPOINT rollup_parent");
      await client.query("RELEASE SAVEPOINT rollup_parent");
      if (!isPgUniqueViolation(err)) throw err;
      pw.errors.push(await this.duplicateError(client, obj, pw, err.constraint));
      return false;
    }
    if (pw.errors.length > 0) {
      await client.query("ROLLBACK TO SAVEPOINT rollup_parent");
      await client.query("RELEASE SAVEPOINT rollup_parent");
      return false;
    }
    await client.query("RELEASE SAVEPOINT rollup_parent");
    return true;
  }

  /** Custom validation rules on prospective rows; failures go on each work item (shared by saveBatch and roll-up parents). */
  private async runValidationRules(client: PoolClient, obj: SObjectDef, candidates: Work[], isNew: boolean, globals: Globals): Promise<void> {
    const rules = this.formulas.validationRules(obj);
    if (rules.length === 0 || candidates.length === 0) return;
    const rows = candidates.map((w) => ({ ...w.next }));
    await loadParents(client, this.store, obj, rows, this.formulas.parentPaths(obj, ["rules"]));
    candidates.forEach((w, i) => {
      const ctx: EvaluationContext = { record: rows[i] as RecordData, isNew, ...globals, ...(w.old ? { old: w.old } : {}) };
      for (const { rule, compiled } of rules) {
        const result = this.formulas.evaluate(compiled, ctx);
        // A rule that errors at runtime blocks the save, like the platform does.
        if (result.value === true || result.error !== undefined) w.errors.push(Errors.customValidation(rule.errorMessage, rule.errorDisplayField));
      }
    });
  }

  private async defaults(client: PoolClient, obj: SObjectDef, changes: RecordData, session: Session, globals: Globals): Promise<RecordData> {
    const out: RecordData = {};
    for (const field of obj.fields) {
      if (changes[field.name] !== undefined && changes[field.name] !== null) continue;
      if (field.rollup) {
        // D-04: an empty parent counts and sums to 0; MIN/MAX stay null.
        if (field.rollup.operation === "COUNT" || field.rollup.operation === "SUM") out[field.name] = 0;
      } else if (field.type === "AutoNumber") {
        out[field.name] = formatAutoNumber(field.displayFormat, await this.store.nextAutoNumber(client, obj, field));
      } else if (field.type === "Checkbox") {
        out[field.name] = field.defaultValue === "true";
      } else if (field.picklist && field.type === "Picklist") {
        const def = field.picklist.values.find((v) => v.default && v.active);
        if (def) out[field.name] = def.value;
      } else if (field.name === "RecordTypeId" && obj.recordTypes.length > 0) {
        const first = obj.recordTypes.find((r) => r.active);
        if (first) {
          const rt = this.schema.getObject("RecordType");
          const rows = rt ? await this.store.findByField(client, rt, this.schema.getField("RecordType", "DeveloperName") as FieldDef, first.name) : [];
          const match = rows.find((r) => asString(r["SobjectType"]).toLowerCase() === obj.name.toLowerCase());
          if (match) out[field.name] = match["Id"];
        }
      }
      const compiled = this.formulas.defaultValue(obj, field);
      if (compiled && field.type !== "Checkbox") {
        const result = this.formulas.evaluate(compiled, { record: {}, isNew: true, ...globals });
        if (result.value !== null) out[field.name] = result.value;
      }
    }
    void session;
    return out;
  }

  /** Fields the platform derives from picklist metadata: Opportunity stage and Case status. */
  private applyPlatformRules(obj: SObjectDef, w: Work): void {
    if (obj.name === "Opportunity" && "StageName" in w.changes) {
      const stage = this.schema.getField("Opportunity", "StageName")?.picklist?.values.find((v) => v.value === w.next["StageName"]);
      if (stage) {
        if (!("Probability" in w.changes) && stage.probability !== undefined) w.next["Probability"] = stage.probability;
        if (stage.forecastCategory !== undefined) w.next["ForecastCategory"] = stage.forecastCategory;
        w.next["IsClosed"] = stage.closed ?? false;
        w.next["IsWon"] = stage.won ?? false;
        for (const k of ["Probability", "ForecastCategory", "IsClosed", "IsWon"]) if (w.next[k] !== w.old?.[k]) w.changes[k] = w.next[k];
      }
    }
    if (obj.name === "Case" && "Status" in w.changes) {
      const status = this.schema.getField("Case", "Status")?.picklist?.values.find((v) => v.value === w.next["Status"]);
      if (status) {
        const closed = status.isClosed ?? false;
        w.next["IsClosed"] = closed;
        w.changes["IsClosed"] = closed;
        if (closed && !w.old?.["IsClosed"]) {
          w.next["ClosedDate"] = w.next["LastModifiedDate"] ?? null;
          w.changes["ClosedDate"] = w.next["ClosedDate"];
        }
      }
    }
  }

  private checkRequired(obj: SObjectDef, w: Work, operation: "insert" | "update"): void {
    const missing: string[] = [];
    for (const field of obj.fields) {
      if (field.nillable || field.formula !== undefined || field.type === "Address" || field.type === "Name" || field.type === "Location") continue;
      if (operation === "insert" ? !field.createable || field.defaultedOnCreate : !(field.name in w.changes)) continue;
      const v = w.next[field.name];
      if (v === null || v === undefined || v === "") missing.push(field.name);
    }
    if (missing.length > 0) w.errors.push(Errors.requiredMissing(missing));
  }

  private async checkReferences(client: PoolClient, obj: SObjectDef, work: Work[]): Promise<void> {
    // Group referenced IDs by target object so each object costs one query.
    const wanted = new Map<string, Set<string>>();
    const refs: { w: Work; field: FieldDef; id: string; target: SObjectDef }[] = [];
    for (const w of work) {
      for (const field of obj.fields) {
        if ((field.type !== "Lookup" && field.type !== "MasterDetail") || !(field.name in w.changes)) continue;
        const id = w.next[field.name];
        if (typeof id !== "string") continue;
        const targets = (field.referenceTo ?? []).map((n) => this.schema.getObject(n)).filter((o): o is SObjectDef => o !== undefined);
        const target = matchLookupTarget(targets, (field.referenceTo ?? []).length, id);
        if (!target) {
          // Unknown target object (not in the baseline): accept unchecked. Known targets: wrong prefix is a bad reference.
          if (targets.length === (field.referenceTo ?? []).length) w.errors.push(Errors.invalidCrossReference(field.name));
          continue;
        }
        refs.push({ w, field, id, target });
        wanted.set(target.name, (wanted.get(target.name) ?? new Set()).add(id));
      }
    }
    const existing = new Map<string, Set<string>>();
    for (const [name, ids] of wanted) existing.set(name, await this.store.existingIds(client, this.object(name), [...ids]));
    for (const { w, field, id, target } of refs) {
      if (!existing.get(target.name)?.has(id)) w.errors.push(Errors.invalidCrossReference(field.name));
    }
  }

  private async duplicateError(client: PoolClient, obj: SObjectDef, w: Work, constraint: string | undefined): Promise<SaveError> {
    if (constraint?.endsWith("_pkey")) return Errors.duplicateValue("Id", w.id ?? "");
    const field = obj.fields.find((f) => f.unique && constraint?.endsWith(f.name.toLowerCase()));
    if (!field) return Errors.duplicateValue(constraint ?? "unique", "");
    const value = w.next[field.name];
    const rows = value === undefined || typeof value === "object" ? [] : await this.store.findByField(client, obj, field, value);
    return Errors.duplicateValue(field.name, asString(rows[0]?.["Id"]));
  }

  // ---------------------------------------------------------------------------------------
  // Delete / undelete

  /** `deleting`: ids being deleted up the cascade stack; those parents are about to be soft-deleted, so they are never recomputed, rule-checked or hooked. */
  private async deleteBatch(client: PoolClient, session: Session, obj: SObjectDef, work: Work[], globals: Globals, deleting: ReadonlySet<string> = NO_IDS): Promise<void> {
    const live = () => work.filter((w) => w.errors.length === 0);
    await this.runHooks(session, obj, "delete", "before", live());
    if (live().length === 0) return;

    // Cascade + soft delete + after-hooks replay from the surviving state when a parent refuses the recompute (D-03).
    await this.withRollups(client, obj, work.length, async () => {
      const ids = live().map((w) => w.id as string);
      if (ids.length === 0) return;
      for (const child of this.schema.childRelationships(obj.name)) {
        const childObj = this.object(child.childSObject);
        const field = this.schema.getField(childObj.name, child.field) as FieldDef;
        const rows = await this.store.childrenOf(client, childObj, field, ids);
        if (rows.length === 0) continue;
        if (child.restrictedDelete) {
          for (const w of live()) {
            const mine = rows.filter((r) => r[field.name] === w.id).map((r) => asString(r["Id"]));
            if (mine.length > 0) w.errors.push(Errors.deleteRestricted(asString(w.old?.["Name"]) || (w.id ?? ""), childObj.labelPlural, mine));
          }
        } else if (child.cascadeDelete) {
          const childWork: Work[] = rows.map((r, index) => ({ index, errors: [], changes: {}, next: {}, id: asString(r["Id"]), old: r }));
          await this.deleteBatch(client, session, childObj, childWork, globals, new Set([...deleting, ...ids]));
          const failed = childWork.filter((c) => c.errors.length > 0);
          for (const c of failed) {
            const parent = live().find((w) => w.id === c.old?.[field.name]);
            parent?.errors.push(...c.errors);
          }
        } else {
          // Pitfall 1 (Phase 15): a child row that is itself being deleted up the cascade stack (a ContentDocument whose
          // LatestPublishedVersionId points at a version cascading with it) keeps its pointer, so undelete restores it intact.
          const keep = rows.map((r) => asString(r["Id"])).filter((id) => !deleting.has(id));
          if (keep.length === 0) continue;
          await client.query(`UPDATE ${this.store.table(childObj)} SET "${field.name.toLowerCase()}" = NULL WHERE "id" = ANY($1) AND "${field.name.toLowerCase()}" = ANY($2)`, [keep, ids]);
        }
      }
      const stamp = { at: formatSalesforceDatetime(new Date()), by: session.userId };
      await this.store.setDeleted(client, obj, live().map((w) => w.id as string), true, stamp);
      await this.runHooks(session, obj, "delete", "after", live());
    }, () => this.recomputeRollups(client, session, globals, obj, work, "delete", deleting));
  }

  private async undeleteBatch(client: PoolClient, session: Session, obj: SObjectDef, work: Work[], globals: Globals): Promise<void> {
    const live = () => work.filter((w) => w.errors.length === 0);
    if (live().length === 0) return;
    // The parent is made live first, so a cascaded child's recompute already sees it; no skip set is needed.
    await this.withRollups(client, obj, work.length, async () => {
      const ids = live().map((w) => w.id as string);
      if (ids.length === 0) return;
      const stamp = { at: formatSalesforceDatetime(new Date()), by: session.userId };
      await this.store.setDeleted(client, obj, ids, false, stamp);
      for (const child of this.schema.childRelationships(obj.name)) {
        if (!child.cascadeDelete) continue;
        const childObj = this.object(child.childSObject);
        const field = this.schema.getField(childObj.name, child.field) as FieldDef;
        const rows = (await this.store.childrenOf(client, childObj, field, ids, true)).filter((r) => r["IsDeleted"] === true);
        if (rows.length === 0) continue;
        const childWork: Work[] = rows.map((r, index) => ({ index, errors: [], changes: {}, next: {}, id: asString(r["Id"]), old: r }));
        await this.undeleteBatch(client, session, childObj, childWork, globals);
      }
      await this.runHooks(session, obj, "undelete", "after", live());
    }, () => this.recomputeRollups(client, session, globals, obj, work, "undelete", NO_IDS));
  }

  // ---------------------------------------------------------------------------------------
  // Hooks

  private async runHooks(session: Session, obj: SObjectDef, operation: DmlOperation, timing: "before" | "after", work: Work[]): Promise<void> {
    if (this.executors.length === 0 || work.length === 0) return;
    const ctx: TriggerContext = {
      sobject: obj,
      operation,
      timing,
      records: operation === "delete" ? [] : work.map((w) => w.next),
      old: work.map((w) => w.old ?? {}),
      session,
      addError: (index, message, field) => {
        work[index]?.errors.push(Errors.customValidation(message, field));
      },
    };
    for (const executor of this.executors) await executor.run(ctx);
  }
}

function sqlValue(v: unknown, field: FieldDef): string | number | boolean | null {
  if (v === null || v === undefined || typeof v === "object") return null;
  // Formula datetimes are formatted with a +0000 offset; Z binds the same instant on both pglite and Postgres (13-01 probe).
  if (field.type === "DateTime" && typeof v === "string") return v.replace(/\+0000$/, "Z");
  return typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? v : null;
}
