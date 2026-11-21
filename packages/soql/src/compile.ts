/**
 * SOQL -> parameterised Postgres SQL, plus a `Shape` describing how to turn the result
 * rows back into Salesforce records (nested parents, child subquery arrays, aggregates).
 */
import { parseQuery, type FieldType, type Query, type Subquery, type WhereClause, type Condition, type ConditionWithValueQuery, type OrderByClause, type GroupByClause, type HavingClause, type FunctionExp } from "@jetstreamapp/soql-parser-js";
import { definitionTarget, hasSoftDelete, isComputed, type FieldDef, type OrgSchema, type SObjectDef } from "@orglet/metadata";
import { columnName, quote, tableName } from "@orglet/schema";
import { dateLiteralRange, dateNLiteralRange, toIsoDate, type DateRange } from "./dates.js";
import { SoqlError, contentDocumentLinkFilter, definitionRelationshipOnly, invalidField, invalidRelationship, invalidType, malformed, unsupported } from "./errors.js";
import { NAME_OBJECT_FIELDS, pseudoField } from "./polymorphic.js";
import { TYPEOF_RESTRICTIONS, assertTypeofAllowed, diagnoseTypeofParseError, notATarget, notPolymorphic } from "./typeof.js";

export interface CompileOptions {
  schema: OrgSchema;
  orgSchema: string;
  /** queryAll: include IsDeleted rows. */
  includeDeleted?: boolean;
  now?: Date;
}

/** One selected column of an sObject shape. */
export interface ShapeField {
  name: string;
  alias: string;
  /** Picklist whose label is wanted (toLabel). */
  labels?: Map<string, string>;
  /** Base64 field: the selected value is the row id; shaped into the download URL. */
  blob?: { type: string; field: string };
}

export interface SObjectShape {
  kind: "sobject";
  type: string;
  /** Column alias holding the record Id (present when Id is selected or needed). */
  idAlias: string;
  fields: ShapeField[];
  /** Formula fields requested; computed after the query by the caller, which needs the full row. */
  computed: string[];
  /** Position in `fields` at which each computed field was selected, so callers can restore SELECT order. */
  computedAt?: Map<string, number>;
  parents: Map<string, SObjectShape>;
  /** Child subqueries: column alias holding a JSON array of child rows (already shaped keys). */
  children: Map<string, { alias: string; shape: SObjectShape }>;
  /** Polymorphic parent (D-02): concrete type per row from typeAlias; fkAlias is the raw lookup value, so an Id whose prefix matches no modelled object can be reported (D-07) and shaped as a null parent (D-19). */
  poly?: { typeAlias: string; fkAlias: string };
  /** TYPEOF items keyed by relationship name. */
  typeofs?: Map<string, TypeofShape>;
}

/** A TYPEOF select item: the branch is chosen per row from the concrete type (D-04, D-18); no concrete type -> null (D-19). */
export interface TypeofShape {
  /** CASE over key prefixes: the concrete object name, null for an unmodelled prefix. */
  typeAlias: string;
  /** Raw lookup value; null means no parent. */
  fkAlias: string;
  /** WHEN branches keyed by object API name; each reads its own target's join alias. */
  branches: Map<string, SObjectShape>;
  /** ELSE: Name pseudo-object fields for a modelled type not listed in a WHEN (shape.poly set, type per row). */
  else?: SObjectShape;
}

export interface AggregateShape {
  kind: "aggregate";
  columns: { name: string; alias: string }[];
}

export type Shape = SObjectShape | AggregateShape;

export interface CompiledQuery {
  sql: string;
  params: unknown[];
  shape: Shape;
  sobject: SObjectDef;
  /** `SELECT COUNT() FROM ...`: the only column is the count. */
  countOnly: boolean;
  /** Stored columns the caller must fetch to compute `computed` formula fields (always present when computed is non-empty). */
  fetchesAllColumns: boolean;
}

const TEXT_TYPES = new Set(["Text", "TextArea", "LongTextArea", "Html", "EncryptedText", "Email", "Phone", "Url", "Picklist", "MultiselectPicklist", "AutoNumber", "Name"]);
const isText = (f: FieldDef) => TEXT_TYPES.has(f.type);
const isDateTime = (f: FieldDef) => f.type === "DateTime";
const isDate = (f: FieldDef) => f.type === "Date";

interface PolyTarget {
  obj: SObjectDef;
  alias: string;
  prefix: string;
}

/** A polymorphic lookup (declared referenceTo length > 1, D-15): one LEFT JOIN per modelled target. */
interface PolyJoin {
  rel: FieldDef;
  fk: string;
  targets: PolyTarget[];
}

interface Join {
  alias: string;
  obj: SObjectDef;
  sql: string;
  poly?: PolyJoin;
}

interface Scope {
  obj: SObjectDef;
  alias: string;
  /** Parent joins keyed by lower-cased relationship path from this scope. */
  joins: Map<string, Join>;
  /** Child subquery: polymorphic parents are refused (D-17). */
  inChildSubquery?: boolean;
}

interface Resolved {
  field: FieldDef;
  obj: SObjectDef;
  alias: string;
  /** Per-row SQL for a polymorphic parent's field (COALESCE / CASE); overrides expr(). */
  sql?: string;
}

class Compiler {
  private params: unknown[] = [];
  private aliasCounter = 0;
  private columnCounter = 0;
  private readonly now: Date;

  constructor(private readonly options: CompileOptions) {
    this.now = options.now ?? new Date();
  }

  private param(value: unknown): string {
    this.params.push(value);
    return `$${this.params.length}`;
  }

  private nextAlias(): string {
    return `t${this.aliasCounter++}`;
  }

  private nextColumn(): string {
    return `c${this.columnCounter++}`;
  }

  private table(obj: SObjectDef): string {
    return `${quote(this.options.orgSchema)}.${quote(tableName(obj))}`;
  }

  // -------------------------------------------------------------------------------------
  // Field resolution

  /** The MetadataRelationship field of `obj` whose `__r` name is `seg` and whose target is EntityDefinition/FieldDefinition (not a modelled object). */
  private definitionRelationship(obj: SObjectDef, seg: string): FieldDef | undefined {
    return obj.fields.find((f) => definitionTarget(f) !== undefined && f.relationshipName?.toLowerCase() === seg.toLowerCase());
  }

  /** Resolve a possibly dotted field path within `scope`, adding parent joins as needed. */
  private resolve(scope: Scope, path: string[]): Resolved {
    let obj = scope.obj;
    let alias = scope.alias;
    let key = "";
    for (let i = 0; i < path.length - 1; i++) {
      const seg = path[i] ?? "";
      key = key ? `${key}.${seg.toLowerCase()}` : seg.toLowerCase();
      let join = scope.joins.get(key);
      if (!join) {
        const def = this.definitionRelationship(obj, seg);
        if (def !== undefined) {
          const defLeaf = path[path.length - 1] ?? "";
          if (i !== path.length - 2 || defLeaf.toLowerCase() !== "qualifiedapiname") throw definitionRelationshipOnly(def.relationshipName ?? seg, path.join("."));
          return { field: pseudoField("QualifiedApiName"), obj, alias, sql: `${alias}.${quote(columnName(def))}` };
        }
        const resolved = this.options.schema.resolveRelationship(obj.name, seg);
        if (resolved === undefined) throw invalidRelationship(seg, obj.name);
        const { field: rel, target, targets } = resolved;
        const fk = `${alias}.${quote(columnName(rel))}`;
        if ((rel.referenceTo?.length ?? 0) > 1) {
          if (scope.inChildSubquery) throw unsupported("polymorphic-subquery", `polymorphic relationship ${rel.relationshipName ?? seg} in a child subquery is not supported yet`);
          // D-08: an object without a key prefix cannot be told apart by an Id's first three characters, so it is never a polymorphic join candidate.
          const polyTargets: PolyTarget[] = targets.flatMap((t) => (t.keyPrefix === null ? [] : [{ obj: t, alias: this.nextAlias(), prefix: t.keyPrefix }]));
          const sql = polyTargets.map((t) => `LEFT JOIN ${this.table(t.obj)} ${t.alias} ON ${t.alias}.${quote("id")} = ${fk} AND left(${fk}, 3) = '${t.prefix}'`).join(" ");
          join = { alias: polyTargets[0]?.alias ?? "", obj: target, sql, poly: { rel, fk, targets: polyTargets } };
        } else {
          const joinAlias = this.nextAlias();
          join = { alias: joinAlias, obj: target, sql: `LEFT JOIN ${this.table(target)} ${joinAlias} ON ${joinAlias}.${quote("id")} = ${fk}` };
        }
        scope.joins.set(key, join);
      }
      if (join.poly) {
        if (i < path.length - 2) throw unsupported("polymorphic-traversal", `${path.join(".")}: fields past the polymorphic relationship ${seg} can't be traversed`);
        return this.polyLeaf(join.poly, path[path.length - 1] ?? "");
      }
      obj = join.obj;
      alias = join.alias;
    }
    const leaf = path[path.length - 1] ?? "";
    const field = this.options.schema.getField(obj.name, leaf);
    if (!field) throw invalidField(path.join("."), obj.name);
    return { field, obj, alias };
  }

  private sqlOf(r: Resolved): string {
    return r.sql ?? this.expr(r.alias, r.obj, r.field);
  }

  // Prefixes and object names come from the schema (3 alphanumerics, API names), never from user
  // input, so they are inlined as literals; params stay for user literals.
  private typeCase(poly: PolyJoin): string {
    return `CASE left(${poly.fk}, 3) ${poly.targets.map((t) => `WHEN '${t.prefix}' THEN '${t.obj.name}'`).join(" ")} END`;
  }

  private coalesce(parts: string[]): string {
    return parts.length === 0 ? "NULL" : parts.length === 1 ? (parts[0] ?? "NULL") : `COALESCE(${parts.join(", ")})`;
  }

  private polyId(poly: PolyJoin): string {
    return this.coalesce(poly.targets.map((t) => `${t.alias}.${quote("id")}`));
  }

  /** A field read through a polymorphic parent: the Name pseudo-object (D-01), each value from the row's concrete target. */
  private polyLeaf(poly: PolyJoin, leaf: string): Resolved {
    const first = poly.targets[0];
    const relName = poly.rel.relationshipName ?? poly.rel.name;
    if (!first) throw invalidRelationship(relName, poly.rel.name);
    // Type is the concrete object's API name from the Id prefix (D-03); checked before any column
    // lookup so Group's own Type column ('Queue') never answers Owner.Type.
    if (leaf.toLowerCase() === "type") return { field: pseudoField("Type"), obj: first.obj, alias: first.alias, sql: this.typeCase(poly) };
    const entry = NAME_OBJECT_FIELDS.get(leaf.toLowerCase());
    if (!entry) throw invalidField(leaf, "Name");
    if (entry.name === "Profile" || entry.name === "UserRole") throw unsupported("polymorphic-field", `${relName}.${entry.name} on a polymorphic relationship is not supported yet`);
    if (entry.name === "Id") return { field: this.options.schema.getField(first.obj.name, "Id") ?? pseudoField("Id"), obj: first.obj, alias: first.alias, sql: this.polyId(poly) };
    const contributors = poly.targets
      .filter((t) => !entry.userOnly || t.obj.name === "User")
      .flatMap((t) => {
        const f = this.options.schema.getField(t.obj.name, entry.name);
        return f && !isComputed(f) ? [{ t, f }] : [];
      });
    const sql = this.coalesce(contributors.map(({ t, f }) => this.expr(t.alias, t.obj, f)));
    return { field: contributors[0]?.f ?? pseudoField(entry.name), obj: first.obj, alias: first.alias, sql };
  }

  /** SQL expression reading `field` from table alias `alias`, including virtual fields. */
  private expr(alias: string, obj: SObjectDef, field: FieldDef): string {
    // Phase 17 D-19: a frozen formula (archive org) is a stored column and takes the ordinary path below; live formulas are still computed after the query.
    if (isComputed(field)) throw unsupported("soql-formula", `formula field ${obj.name}.${field.name} cannot be used in WHERE, ORDER BY or GROUP BY yet`);
    if (field.type === "Base64") throw new SoqlError("INVALID_FIELD", `\nfield '${field.name}' can not be filtered, sorted or grouped in a query call`);
    switch (field.type) {
      case "Name": {
        const parts = obj.fields.filter((f) => f.compoundFieldName === field.name && (f.name === "FirstName" || f.name === "LastName")).sort((a) => (a.name === "FirstName" ? -1 : 1));
        return `NULLIF(concat_ws(' ', ${parts.map((p) => `${alias}.${quote(columnName(p))}`).join(", ")}), '')`;
      }
      case "Address": {
        const prefix = field.name.replace(/Address$/, "");
        const comp = (suffix: string) => {
          const f = obj.fields.find((c) => c.compoundFieldName === field.name && c.name.toLowerCase() === `${prefix}${suffix}`.toLowerCase());
          return f ? `${alias}.${quote(columnName(f))}` : "NULL";
        };
        const pairs = ["city", "country", "geocodeAccuracy", "latitude", "longitude", "postalCode", "state", "street"].map((k) => `'${k}', ${comp(k.charAt(0).toUpperCase() + k.slice(1))}`);
        return `CASE WHEN ${["City", "Country", "PostalCode", "State", "Street"].map((s) => `${comp(s)} IS NULL`).join(" AND ")} THEN NULL ELSE json_build_object(${pairs.join(", ")}) END`;
      }
      case "Location":
        return "NULL";
      default:
        return `${alias}.${quote(columnName(field))}`;
    }
  }

  // -------------------------------------------------------------------------------------
  // SELECT

  private objectFor(name: string): SObjectDef {
    const obj = this.options.schema.getObject(name);
    if (!obj) throw invalidType(name);
    return obj;
  }

  compile(soql: string): CompiledQuery {
    let query: Query;
    try {
      query = parseQuery(soql.replace(/\s+ALL\s+ROWS\s*$/i, ""));
    } catch (err) {
      const detail = (err as Error).message;
      throw malformed(/\bTYPEOF\b/i.test(soql) ? (diagnoseTypeofParseError(soql) ?? detail) : detail);
    }
    if (!query.sObject) throw malformed("unexpected token: FROM");
    assertTypeofAllowed(query);
    // FOR VIEW / FOR REFERENCE only touch LastViewedDate; FOR UPDATE locks rows for the
    // transaction, which a single-statement REST query never observes. All three are accepted.
    if (query.withDataCategory || query.withSecurityEnforced || query.withAccessLevel) throw unsupported("soql-with", "WITH clauses are not supported yet");
    const obj = this.objectFor(query.sObject);
    const scope: Scope = { obj, alias: this.nextAlias(), joins: new Map() };
    const stripAlias = (name: string) => (query.sObjectAlias && name.toLowerCase().startsWith(`${query.sObjectAlias.toLowerCase()}.`) ? name.slice(query.sObjectAlias.length + 1) : name);
    requiresLinkFilter(obj, query.where, stripAlias);

    const fields = query.fields ?? [];
    const countOnly = fields.length === 1 && fields[0]?.type === "FieldFunctionExpression" && fields[0].functionName.toUpperCase() === "COUNT" && fields[0].parameters.length === 0;
    const aggregate = !countOnly && (fields.some((f) => f.type === "FieldFunctionExpression" && f.isAggregateFn) || query.groupBy !== undefined);

    const selectItems: string[] = [];
    let shape: Shape;
    if (countOnly) {
      selectItems.push(`count(*) AS ${quote("c0")}`);
      shape = { kind: "aggregate", columns: [{ name: "expr0", alias: "c0" }] };
    } else if (aggregate) {
      shape = this.compileAggregateSelect(scope, fields, selectItems, stripAlias);
    } else {
      shape = this.compileSObjectSelect(scope, fields, selectItems, stripAlias);
    }

    const where = this.compileWhere(scope, query.where, stripAlias);
    // Custom metadata types have no recycle bin and no IsDeleted column (D-16).
    const deletedFilter = this.options.includeDeleted || !hasSoftDelete(obj) ? undefined : `${scope.alias}.${quote("isdeleted")} = false`;
    const whereSql = [deletedFilter, where].filter(Boolean).join(" AND ");
    const groupBy = aggregate ? this.compileGroupBy(scope, query.groupBy, stripAlias) : "";
    const having = aggregate ? this.compileHaving(scope, query.having, stripAlias) : "";
    const orderBy = this.compileOrderBy(scope, query.orderBy, stripAlias, aggregate);

    const sql =
      `SELECT ${selectItems.join(", ")} FROM ${this.table(obj)} ${scope.alias}` +
      [...scope.joins.values()].map((j) => ` ${j.sql}`).join("") +
      (whereSql ? ` WHERE ${whereSql}` : "") +
      (groupBy ? ` GROUP BY ${groupBy}` : "") +
      (having ? ` HAVING ${having}` : "") +
      (orderBy ? ` ORDER BY ${orderBy}` : "") +
      (query.limit !== undefined ? ` LIMIT ${Number(query.limit)}` : "") +
      (query.offset !== undefined ? ` OFFSET ${Number(query.offset)}` : "");

    return { sql, params: this.params, shape, sobject: obj, countOnly, fetchesAllColumns: shape.kind === "sobject" && shape.computed.length > 0 };
  }

  private expandFieldsFn(obj: SObjectDef, which: string): FieldDef[] {
    switch (which.toUpperCase()) {
      case "ALL":
        return obj.fields;
      case "STANDARD":
        return obj.fields.filter((f) => !f.custom);
      case "CUSTOM":
        return obj.fields.filter((f) => f.custom);
      default:
        throw malformed(`FIELDS(${which}) is not valid`);
    }
  }

  private compileSObjectSelect(scope: Scope, fields: FieldType[], selectItems: string[], stripAlias: (n: string) => string): SObjectShape {
    const shape: SObjectShape = { kind: "sobject", type: scope.obj.name, idAlias: "", fields: [], computed: [], parents: new Map(), children: new Map() };
    const idAlias = this.nextColumn();
    selectItems.push(`${scope.alias}.${quote("id")} AS ${quote(idAlias)}`);
    shape.idAlias = idAlias;

    const addField = (target: SObjectShape, alias: string, obj: SObjectDef, field: FieldDef, labels?: Map<string, string>) => {
      if (isComputed(field)) {
        if (target !== shape) throw unsupported("soql-formula", `formula field ${obj.name}.${field.name} on a parent relationship cannot be selected yet`);
        if (!target.computed.includes(field.name)) {
          target.computed.push(field.name);
          (target.computedAt ??= new Map()).set(field.name, target.fields.length);
        }
        return;
      }
      if (target.fields.some((f) => f.name === field.name && !labels)) return;
      if (field.type === "Base64") {
        const bcol = this.nextColumn();
        selectItems.push(`${alias}.${quote("id")} AS ${quote(bcol)}`);
        target.fields.push({ name: field.name, alias: bcol, blob: { type: obj.name, field: field.name } });
        return;
      }
      const col = this.nextColumn();
      selectItems.push(`${this.expr(alias, obj, field)} AS ${quote(col)}`);
      const sf: ShapeField = { name: field.name, alias: col };
      if (labels) sf.labels = labels;
      target.fields.push(sf);
    };

    const parentShape = (path: string[]): { shape: SObjectShape; alias: string; obj: SObjectDef; poly?: PolyJoin } => {
      let current = shape;
      let obj = scope.obj;
      let alias = scope.alias;
      let poly: PolyJoin | undefined;
      let key = "";
      for (const seg of path) {
        key = key ? `${key}.${seg.toLowerCase()}` : seg.toLowerCase();
        // A definition relationship is never an intermediate hop (D-10).
        const def = this.definitionRelationship(obj, seg);
        if (def !== undefined) throw definitionRelationshipOnly(def.relationshipName ?? seg, path.join("."));
        // Resolve through the scope (creates the join) to get the canonical relationship name.
        const resolved = this.options.schema.resolveRelationship(obj.name, seg);
        if (resolved === undefined) throw invalidRelationship(seg, obj.name);
        const rel = resolved.field;
        if (!rel.relationshipName) throw invalidRelationship(seg, obj.name);
        this.resolve(scope, [...key.split("."), "Id"]);
        const join = scope.joins.get(key);
        if (!join) throw invalidRelationship(seg, obj.name);
        let next = current.parents.get(rel.relationshipName);
        if (!next) {
          const pid = this.nextColumn();
          if (join.poly) {
            selectItems.push(`${this.polyId(join.poly)} AS ${quote(pid)}`);
            const typeAlias = this.nextColumn();
            selectItems.push(`${this.typeCase(join.poly)} AS ${quote(typeAlias)}`);
            const fkAlias = this.nextColumn();
            selectItems.push(`${join.poly.fk} AS ${quote(fkAlias)}`);
            // `type` is never set for a poly shape: shape.ts takes it from typeAlias per row, and a row without one is a null parent (D-02, D-19).
            next = { kind: "sobject", type: "", idAlias: pid, poly: { typeAlias, fkAlias }, fields: [], computed: [], parents: new Map(), children: new Map() };
          } else {
            selectItems.push(`${join.alias}.${quote("id")} AS ${quote(pid)}`);
            next = { kind: "sobject", type: join.obj.name, idAlias: pid, fields: [], computed: [], parents: new Map(), children: new Map() };
          }
          current.parents.set(rel.relationshipName, next);
        }
        current = next;
        obj = join.obj;
        alias = join.alias;
        poly = join.poly;
      }
      return poly ? { shape: current, alias, obj, poly } : { shape: current, alias, obj };
    };

    for (const f of fields) {
      switch (f.type) {
        case "Field": {
          const name = stripAlias(f.field);
          const field = this.options.schema.getField(scope.obj.name, name);
          if (!field) throw invalidField(name, scope.obj.name);
          addField(shape, scope.alias, scope.obj, field);
          break;
        }
        case "FieldRelationship": {
          const rels = f.relationships[0]?.toLowerCase() === scope.obj.name.toLowerCase() || (f.relationships[0] && stripAlias(`${f.relationships[0]}.x`) === "x") ? f.relationships.slice(1) : f.relationships;
          if (rels.length === 0) {
            const field = this.options.schema.getField(scope.obj.name, f.field);
            if (!field) throw invalidField(f.field, scope.obj.name);
            addField(shape, scope.alias, scope.obj, field);
            break;
          }
          const last = rels[rels.length - 1] ?? "";
          const host = rels.length > 1 ? parentShape(rels.slice(0, -1)) : { shape, alias: scope.alias, obj: scope.obj, poly: undefined };
          const def = host.poly ? undefined : this.definitionRelationship(host.obj, last);
          if (def !== undefined) {
            if (f.field.toLowerCase() !== "qualifiedapiname") throw definitionRelationshipOnly(def.relationshipName ?? last, `${rels.join(".")}.${f.field}`);
            // D-10, orglet choice: the stored qualified API name doubles as the parent's id, so attributes.url is /sobjects/EntityDefinition/<name> and a null value is a null parent.
            const relName = def.relationshipName ?? last;
            if (!host.shape.parents.has(relName)) {
              const col = this.nextColumn();
              selectItems.push(`${host.alias}.${quote(columnName(def))} AS ${quote(col)}`);
              host.shape.parents.set(relName, { kind: "sobject", type: definitionTarget(def) ?? "", idAlias: col, fields: [{ name: "QualifiedApiName", alias: col }], computed: [], parents: new Map(), children: new Map() });
            }
            break;
          }
          const p = parentShape(rels);
          if (p.poly) {
            const r = this.polyLeaf(p.poly, f.field);
            if (p.shape.fields.some((sf) => sf.name === r.field.name)) break;
            const col = this.nextColumn();
            selectItems.push(`${this.sqlOf(r)} AS ${quote(col)}`);
            p.shape.fields.push({ name: r.field.name, alias: col });
            break;
          }
          const field = this.options.schema.getField(p.obj.name, f.field);
          if (!field) throw invalidField(f.rawValue ?? f.field, p.obj.name);
          addField(p.shape, p.alias, p.obj, field);
          break;
        }
        case "FieldSubquery": {
          const { alias, childShape } = this.compileChildSubquery(scope, f.subquery);
          selectItems.push(alias.sql);
          shape.children.set(childShape.relationshipName, { alias: alias.column, shape: childShape.shape });
          break;
        }
        case "FieldFunctionExpression": {
          const fn = f.functionName.toUpperCase();
          if (fn === "FIELDS") {
            const which = f.parameters[0];
            for (const field of this.expandFieldsFn(scope.obj, typeof which === "string" ? which : "ALL")) addField(shape, scope.alias, scope.obj, field);
            break;
          }
          if (fn === "TOLABEL" || fn === "FORMAT" || fn === "CONVERTCURRENCY") {
            const name = f.parameters[0];
            if (typeof name !== "string") throw malformed(`${f.functionName}() needs a field argument`);
            const path = stripAlias(name).split(".");
            const r = this.resolve(scope, path);
            if (r.sql !== undefined) throw unsupported("polymorphic-field", `${f.functionName}() on a polymorphic relationship field is not supported yet`);
            const target = path.length > 1 ? parentShape(path.slice(0, -1)).shape : shape;
            const labels = fn === "TOLABEL" && r.field.picklist ? new Map(r.field.picklist.values.map((v) => [v.value, v.label])) : undefined;
            addField(target, r.alias, r.obj, r.field, labels);
            break;
          }
          throw unsupported("soql-function", `${f.functionName}() in SELECT is not supported without GROUP BY`);
        }
        case "FieldTypeof": {
          const path = stripAlias(f.field).split(".");
          const rels = path.length > 1 && path[0]?.toLowerCase() === scope.obj.name.toLowerCase() ? path.slice(1) : path;
          const relSeg = rels[rels.length - 1] ?? "";
          this.resolve(scope, [...rels, "Id"]);
          const join = scope.joins.get(rels.map((s) => s.toLowerCase()).join("."));
          if (!join?.poly) throw malformed(notPolymorphic(f.field));
          const poly = join.poly;
          const host = rels.length > 1 ? parentShape(rels.slice(0, -1)).shape : shape;
          const key = poly.rel.relationshipName ?? relSeg;
          const typeAlias = this.nextColumn();
          selectItems.push(`${this.typeCase(poly)} AS ${quote(typeAlias)}`);
          const fkAlias = this.nextColumn();
          selectItems.push(`${poly.fk} AS ${quote(fkAlias)}`);
          const branches = new Map<string, SObjectShape>();
          let elseShape: SObjectShape | undefined;
          for (const c of f.conditions) {
            if (c.type === "WHEN") {
              const wanted = (c.objectType ?? "").toLowerCase();
              const declared = (poly.rel.referenceTo ?? []).find((n) => n.toLowerCase() === wanted);
              if (!declared) throw malformed(notATarget(f.field, c.objectType ?? "", relSeg));
              const target = poly.targets.find((t) => t.obj.name === declared);
              // Declared but not modelled (D-13): no row can ever have this type, so the branch is dropped.
              if (!target) continue;
              const idAlias = this.nextColumn();
              selectItems.push(`${target.alias}.${quote("id")} AS ${quote(idAlias)}`);
              const branch: SObjectShape = { kind: "sobject", type: target.obj.name, idAlias, fields: [], computed: [], parents: new Map(), children: new Map() };
              for (const name of c.fieldList) {
                if (name.includes(".")) throw unsupported("polymorphic-traversal", `TYPEOF ${f.field} WHEN ${target.obj.name}: relationship path ${name} is not supported yet`);
                const field = this.options.schema.getField(target.obj.name, name);
                if (!field) throw invalidField(name, target.obj.name);
                addField(branch, target.alias, target.obj, field);
              }
              branches.set(target.obj.name, branch);
            } else {
              const idAlias = this.nextColumn();
              selectItems.push(`${this.polyId(poly)} AS ${quote(idAlias)}`);
              // ELSE reads the Name pseudo-object; `type` stays "" because shape.ts takes it per row from typeAlias, and a row without one is a null parent (D-19).
              elseShape = { kind: "sobject", type: "", idAlias, poly: { typeAlias, fkAlias }, fields: [], computed: [], parents: new Map(), children: new Map() };
              for (const name of c.fieldList) {
                const leaf = this.polyLeaf(poly, name);
                if (elseShape.fields.some((sf) => sf.name === leaf.field.name)) continue;
                const col = this.nextColumn();
                selectItems.push(`${this.sqlOf(leaf)} AS ${quote(col)}`);
                elseShape.fields.push({ name: leaf.field.name, alias: col });
              }
            }
          }
          host.typeofs ??= new Map();
          host.typeofs.set(key, { typeAlias, fkAlias, branches, ...(elseShape ? { else: elseShape } : {}) });
          break;
        }
        default:
          throw unsupported("soql-select", `unsupported select item ${JSON.stringify(f)}`);
      }
    }
    return shape;
  }

  private compileChildSubquery(parentScope: Scope, sub: Subquery): { alias: { sql: string; column: string }; childShape: { relationshipName: string; shape: SObjectShape } } {
    const rel = this.options.schema.childRelationships(parentScope.obj.name).find((c) => c.relationshipName?.toLowerCase() === sub.relationshipName.toLowerCase());
    if (!rel?.relationshipName) throw invalidRelationship(sub.relationshipName, parentScope.obj.name);
    const child = this.objectFor(rel.childSObject);
    const linkField = this.options.schema.getField(child.name, rel.field);
    if (!linkField) throw invalidRelationship(sub.relationshipName, parentScope.obj.name);
    const scope: Scope = { obj: child, alias: this.nextAlias(), joins: new Map(), inChildSubquery: true };
    const stripAlias = (name: string) => (sub.sObjectAlias && name.toLowerCase().startsWith(`${sub.sObjectAlias.toLowerCase()}.`) ? name.slice(sub.sObjectAlias.length + 1) : name);
    const selectItems: string[] = [];
    if (sub.fields?.some((f) => f.type === "FieldTypeof")) throw unsupported("polymorphic-subquery", `TYPEOF in child subquery ${sub.relationshipName} is not supported yet`);
    if (sub.fields?.some((f) => f.type === "FieldFunctionExpression" && f.isAggregateFn)) throw unsupported("soql-subquery-aggregate", "aggregate functions in child subqueries are not supported");
    const shape = this.compileSObjectSelect(scope, sub.fields ?? [], selectItems, stripAlias);
    if (shape.computed.length > 0) throw unsupported("soql-formula", `formula fields in child subquery ${sub.relationshipName} are not supported yet`);
    const where = this.compileWhere(scope, sub.where, stripAlias);
    const deleted = this.options.includeDeleted || !hasSoftDelete(scope.obj) ? "" : ` AND ${scope.alias}.${quote("isdeleted")} = false`;
    const orderBy = this.compileOrderBy(scope, sub.orderBy, stripAlias, false);
    const inner =
      `SELECT ${selectItems.join(", ")} FROM ${this.table(child)} ${scope.alias}` +
      [...scope.joins.values()].map((j) => ` ${j.sql}`).join("") +
      ` WHERE ${scope.alias}.${quote(columnName(linkField))} = ${parentScope.alias}.${quote("id")}${deleted}${where ? ` AND (${where})` : ""}` +
      (orderBy ? ` ORDER BY ${orderBy}` : "") +
      (sub.limit !== undefined ? ` LIMIT ${Number(sub.limit)}` : "") +
      (sub.offset !== undefined ? ` OFFSET ${Number(sub.offset)}` : "");
    const column = this.nextColumn();
    const sql = `(SELECT json_agg(row_to_json(sub)) FROM (${inner}) sub) AS ${quote(column)}`;
    return { alias: { sql, column }, childShape: { relationshipName: rel.relationshipName, shape } };
  }

  private compileAggregateSelect(scope: Scope, fields: FieldType[], selectItems: string[], stripAlias: (n: string) => string): AggregateShape {
    const shape: AggregateShape = { kind: "aggregate", columns: [] };
    let exprIndex = 0;
    for (const f of fields) {
      if (f.type === "Field" || f.type === "FieldRelationship") {
        const raw = f.type === "Field" ? stripAlias(f.field) : `${f.relationships.join(".")}.${f.field}`;
        const r = this.resolve(scope, raw.split("."));
        const col = this.nextColumn();
        selectItems.push(`${this.sqlOf(r)} AS ${quote(col)}`);
        shape.columns.push({ name: ("alias" in f && f.alias) || r.field.name, alias: col });
      } else if (f.type === "FieldFunctionExpression") {
        const col = this.nextColumn();
        selectItems.push(`${this.compileFunction(scope, f, stripAlias)} AS ${quote(col)}`);
        shape.columns.push({ name: f.alias ?? `expr${exprIndex++}`, alias: col });
      } else {
        throw unsupported("soql-aggregate", `unsupported select item in aggregate query: ${JSON.stringify(f)}`);
      }
    }
    return shape;
  }

  private compileFunction(scope: Scope, fn: FunctionExp, stripAlias: (n: string) => string): string {
    const name = (fn.functionName ?? "").toUpperCase();
    const argExpr = () => {
      const p = fn.parameters?.[0];
      if (typeof p !== "string") throw malformed(`${name}() needs a field argument`);
      const r = this.resolve(scope, stripAlias(p).split("."));
      return this.sqlOf(r);
    };
    switch (name) {
      case "COUNT":
        return fn.parameters && fn.parameters.length > 0 ? `count(${argExpr()})` : "count(*)";
      case "COUNT_DISTINCT":
        return `count(DISTINCT ${argExpr()})`;
      case "SUM":
        return `sum(${argExpr()})`;
      case "AVG":
        return `avg(${argExpr()})`;
      case "MIN":
        return `min(${argExpr()})`;
      case "MAX":
        return `max(${argExpr()})`;
      case "CALENDAR_YEAR":
      case "FISCAL_YEAR":
        return `EXTRACT(YEAR FROM ${argExpr()})::int`;
      case "CALENDAR_MONTH":
      case "FISCAL_MONTH":
        return `EXTRACT(MONTH FROM ${argExpr()})::int`;
      case "CALENDAR_QUARTER":
      case "FISCAL_QUARTER":
        return `EXTRACT(QUARTER FROM ${argExpr()})::int`;
      case "DAY_IN_MONTH":
        return `EXTRACT(DAY FROM ${argExpr()})::int`;
      case "DAY_IN_WEEK":
        return `(EXTRACT(DOW FROM ${argExpr()})::int + 1)`;
      case "DAY_IN_YEAR":
        return `EXTRACT(DOY FROM ${argExpr()})::int`;
      case "DAY_ONLY":
        return `(${argExpr()})::date`;
      case "HOUR_IN_DAY":
        return `EXTRACT(HOUR FROM ${argExpr()})::int`;
      case "WEEK_IN_YEAR":
        return `EXTRACT(WEEK FROM ${argExpr()})::int`;
      case "TOLABEL":
      case "FORMAT":
      case "CONVERTCURRENCY":
        return argExpr();
      default:
        throw unsupported("soql-function", `${fn.functionName ?? "?"}() is not supported`);
    }
  }

  // -------------------------------------------------------------------------------------
  // WHERE / HAVING

  private compileWhere(scope: Scope, clause: WhereClause | undefined, stripAlias: (n: string) => string): string {
    if (!clause) return "";
    let sql = "";
    let current: WhereClause | undefined = clause;
    while (current) {
      if ("left" in current && current.left !== null && "field" in current.left) {
        sql += this.compileCondition(scope, current.left, stripAlias);
      } else if ("left" in current && current.left !== null && "fn" in current.left) {
        sql += this.compileCondition(scope, current.left, stripAlias);
      } else if ("left" in current && current.left !== null && "openParen" in current.left) {
        // NegationCondition: NOT followed by an opening parenthesis count.
        sql += "NOT " + "(".repeat(current.left.openParen);
        current = "right" in current ? current.right : undefined;
        continue;
      } else if ("operator" in current && current.operator === "NOT") {
        sql += "NOT ";
        current = current.right;
        continue;
      }
      if ("operator" in current && current.operator !== "NOT") {
        sql += ` ${current.operator} `;
        current = current.right;
      } else {
        current = undefined;
      }
    }
    return sql;
  }

  private compileHaving(scope: Scope, clause: HavingClause | undefined, stripAlias: (n: string) => string): string {
    if (!clause) return "";
    let sql = "";
    let current: HavingClause | undefined = clause;
    while (current) {
      sql += this.compileCondition(scope, current.left, stripAlias);
      if ("operator" in current) {
        sql += ` ${current.operator} `;
        current = current.right;
      } else {
        current = undefined;
      }
    }
    return sql;
  }

  private compileCondition(scope: Scope, cond: ConditionWithValueQuery | Condition, stripAlias: (n: string) => string): string {
    const open = "(".repeat("openParen" in cond ? (cond.openParen ?? 0) : 0);
    const close = ")".repeat("closeParen" in cond ? (cond.closeParen ?? 0) : 0);
    if (!("operator" in cond)) return open + close;

    let lhs: string;
    let field: FieldDef | undefined;
    if ("fn" in cond) {
      lhs = this.compileFunction(scope, cond.fn, stripAlias);
    } else {
      const r = this.resolve(scope, stripAlias(cond.field).split("."));
      field = r.field;
      lhs = this.sqlOf(r);
    }

    if ("valueQuery" in cond) {
      const inner = new Compiler({ ...this.options });
      inner.params = this.params;
      inner.aliasCounter = this.aliasCounter + 100;
      const q = cond.valueQuery;
      if (!q.sObject) throw malformed("semi-join needs an object");
      const innerObj = this.objectFor(q.sObject);
      requiresLinkFilter(innerObj, q.where, (n) => n);
      const innerScope: Scope = { obj: innerObj, alias: inner.nextAlias(), joins: new Map() };
      if (q.fields?.some((f) => f.type === "FieldTypeof")) throw malformed(TYPEOF_RESTRICTIONS.semiJoin);
      const innerField = q.fields?.[0];
      if (!innerField || innerField.type !== "Field" || (q.fields?.length ?? 0) !== 1) throw malformed("semi-join subquery must select a single Id or lookup field");
      const r = inner.resolve(innerScope, [innerField.field]);
      const where = inner.compileWhere(innerScope, q.where, (n) => n);
      const deleted = this.options.includeDeleted || !hasSoftDelete(innerScope.obj) ? "" : ` AND ${innerScope.alias}.${quote("isdeleted")} = false`;
      const sub = `SELECT ${inner.expr(innerScope.alias, innerObj, r.field)} FROM ${this.table(innerObj)} ${innerScope.alias}` + [...innerScope.joins.values()].map((j) => ` ${j.sql}`).join("") + ` WHERE TRUE${deleted}${where ? ` AND (${where})` : ""}`;
      this.params = inner.params;
      const op = cond.operator === "NOT IN" ? "NOT IN" : "IN";
      return `${open}${lhs} ${op} (${sub})${close}`;
    }

    const literalType = Array.isArray(cond.literalType) ? cond.literalType[0] : cond.literalType;
    const values = Array.isArray(cond.value) ? cond.value : [cond.value];
    const op = cond.operator;

    // Date literals compare against ranges.
    if (literalType === "DATE_LITERAL" || literalType === "DATE_N_LITERAL") {
      const literal = String(values[0]);
      const n = "dateLiteralVariable" in cond ? Number(Array.isArray(cond.dateLiteralVariable) ? cond.dateLiteralVariable[0] : cond.dateLiteralVariable) : 0;
      const range = literalType === "DATE_LITERAL" ? dateLiteralRange(literal, this.now) : dateNLiteralRange(literal.split(":")[0] ?? literal, n, this.now);
      if (!range) throw malformed(`unknown date literal ${literal}`);
      return `${open}${this.rangeCondition(lhs, op, range, field)}${close}`;
    }

    if (literalType === "NULL" || (values.length === 1 && String(values[0]).toUpperCase() === "NULL")) {
      if (op === "=") return `${open}${lhs} IS NULL${close}`;
      if (op === "!=") return `${open}${lhs} IS NOT NULL${close}`;
      throw malformed(`operator ${op} cannot be used with null`);
    }

    const converted = values.map((v) => this.literal(String(v), literalType, field));
    const textual = field ? isText(field) && field.type !== "MultiselectPicklist" : literalType === "STRING";
    const caseInsensitive = textual && !(field?.unique && field.caseSensitive);
    const lhsCmp = caseInsensitive ? `lower(${lhs})` : lhs;
    const p = (v: unknown) => (caseInsensitive && typeof v === "string" ? `lower(${this.param(v)})` : this.param(v));

    switch (op) {
      case "=":
        return `${open}${lhsCmp} = ${p(converted[0])}${close}`;
      case "!=":
        return `${open}${lhsCmp} IS DISTINCT FROM ${p(converted[0])}${close}`;
      case "<":
      case "<=":
      case ">":
      case ">=":
        return `${open}${lhsCmp} ${op} ${p(converted[0])}${close}`;
      case "LIKE":
        return `${open}${lhs} ILIKE ${this.param(converted[0])}${close}`;
      case "IN":
        return `${open}${lhsCmp} IN (${converted.map(p).join(", ")})${close}`;
      case "NOT IN":
        return `${open}(${lhsCmp} NOT IN (${converted.map(p).join(", ")}) OR ${lhs} IS NULL)${close}`;
      case "INCLUDES":
      case "EXCLUDES": {
        const groups = converted.map((v) => `string_to_array(${lhs}, ';') @> ${this.param(String(v).split(";"))}`);
        const includes = `(${groups.join(" OR ")})`;
        return `${open}${op === "INCLUDES" ? includes : `NOT coalesce(${includes}, false)`}${close}`;
      }
      default:
        throw malformed(`unsupported operator ${String(op)}`);
    }
  }

  private rangeCondition(lhs: string, op: string, range: DateRange, field: FieldDef | undefined): string {
    const asDate = field ? isDate(field) : false;
    const start = asDate ? toIsoDate(range.start) : range.start.toISOString();
    const end = asDate ? toIsoDate(range.end) : range.end.toISOString();
    switch (op) {
      case "=":
        return `(${lhs} >= ${this.param(start)} AND ${lhs} < ${this.param(end)})`;
      case "!=":
        return `NOT (${lhs} >= ${this.param(start)} AND ${lhs} < ${this.param(end)})`;
      case "<":
        return `${lhs} < ${this.param(start)}`;
      case "<=":
        return `${lhs} < ${this.param(end)}`;
      case ">":
        return `${lhs} >= ${this.param(end)}`;
      case ">=":
        return `${lhs} >= ${this.param(start)}`;
      default:
        throw malformed(`operator ${op} cannot be used with a date literal`);
    }
  }

  private literal(raw: string, literalType: string | undefined, field: FieldDef | undefined): unknown {
    switch (literalType) {
      case "STRING": {
        const inner = raw.startsWith("'") && raw.endsWith("'") ? raw.slice(1, -1) : raw;
        return inner.replace(/\\(['"\\nrtbf%_])/g, (_, c: string) => ({ n: "\n", r: "\r", t: "\t", b: "\b", f: "\f" })[c] ?? c);
      }
      case "INTEGER":
      case "DECIMAL":
        return Number(raw);
      case "INTEGER_WITH_CURRENCY_PREFIX":
      case "DECIMAL_WITH_CURRENCY_PREFIX":
        return Number(raw.replace(/^[A-Z]{3}/, ""));
      case "BOOLEAN":
        return raw.toUpperCase() === "TRUE";
      case "DATE":
        return raw;
      case "DATETIME":
        return new Date(raw).toISOString();
      default:
        if (field && (field.type === "Number" || field.type === "Currency" || field.type === "Percent")) return Number(raw);
        if (field && isDateTime(field)) return new Date(raw).toISOString();
        return raw;
    }
  }

  // -------------------------------------------------------------------------------------
  // GROUP BY / ORDER BY

  private compileGroupBy(scope: Scope, groupBy: GroupByClause | GroupByClause[] | undefined, stripAlias: (n: string) => string): string {
    if (!groupBy) return "";
    const items = Array.isArray(groupBy) ? groupBy : [groupBy];
    return items
      .map((g) => {
        if ("fn" in g) return this.compileFunction(scope, g.fn, stripAlias);
        const r = this.resolve(scope, stripAlias(g.field).split("."));
        return this.sqlOf(r);
      })
      .join(", ");
  }

  private compileOrderBy(scope: Scope, orderBy: OrderByClause | OrderByClause[] | undefined, stripAlias: (n: string) => string, aggregate: boolean): string {
    if (!orderBy) return "";
    const items = Array.isArray(orderBy) ? orderBy : [orderBy];
    return items
      .map((o) => {
        let expr: string;
        let text = false;
        if ("fn" in o) {
          expr = this.compileFunction(scope, o.fn, stripAlias);
        } else {
          const r = this.resolve(scope, stripAlias(o.field).split("."));
          expr = this.sqlOf(r);
          text = isText(r.field);
        }
        void aggregate;
        const direction = o.order ?? "ASC";
        // SOQL sorts text case-insensitively and puts nulls first unless told otherwise.
        const nulls = o.nulls ?? (direction === "ASC" ? "FIRST" : "LAST");
        return `${text ? `lower(${expr})` : expr} ${direction} NULLS ${nulls}`;
      })
      .join(", ");
  }
}

interface LinkCondition {
  field?: unknown;
  operator?: string;
  value?: unknown;
  literalType?: unknown;
  openParen?: number;
  closeParen?: number;
}

const LINK_FILTER_FIELDS = new Set(["id", "contentdocumentid", "linkedentityid"]);

/**
 * ContentDocumentLink may only be queried with a filter on Id, ContentDocumentId or LinkedEntityId (= or IN).
 * Salesforce lifts this with the "Query All Files" permission (API 59.0+); orglet has no permission model, so it always enforces it.
 * Reading: could a row match without a qualifying filter? Treat every qualifying condition as false and every other condition
 * (and every NOT-ed operand) as true, evaluate the WHERE chain as a boolean expression (AND before OR); true means yes -> reject.
 */
function requiresLinkFilter(obj: SObjectDef, where: WhereClause | undefined, stripAlias: (n: string) => string): void {
  if (obj.name !== "ContentDocumentLink") return;
  if (!where) throw contentDocumentLinkFilter();
  type Tok = "(" | ")" | "AND" | "OR" | boolean;
  const toks: Tok[] = [];
  let negate = false;
  let negDepth = 0; // open parentheses of a NOT ( ... ) group: everything inside counts as "may match"
  let current: WhereClause | undefined = where;
  while (current) {
    const left: unknown = "left" in current ? current.left : null;
    if (left !== null && typeof left === "object" && ("field" in left || "fn" in left)) {
      const c = left as LinkCondition;
      const open = c.openParen ?? 0;
      for (let i = 0; i < open; i++) toks.push("(");
      if (negDepth > 0) negDepth += open;
      const field = typeof c.field === "string" ? stripAlias(c.field).toLowerCase() : "";
      const op = (c.operator ?? "").toUpperCase();
      const qualifies = LINK_FILTER_FIELDS.has(field) && ((op === "=" && c.literalType !== "NULL" && c.value !== null && c.value !== undefined) || op === "IN");
      toks.push(negate || negDepth > 0 ? true : !qualifies);
      negate = false;
      const close = c.closeParen ?? 0;
      for (let i = 0; i < close; i++) toks.push(")");
      negDepth = Math.max(0, negDepth - close);
    } else if (left !== null && typeof left === "object" && "openParen" in left) {
      const n = (left as { openParen: number }).openParen;
      for (let i = 0; i < n; i++) toks.push("(");
      negDepth += n;
      current = "right" in current ? current.right : undefined;
      continue;
    } else if ("operator" in current && current.operator === "NOT") {
      negate = true;
      current = current.right;
      continue;
    }
    if ("operator" in current && current.operator !== "NOT") {
      toks.push(current.operator === "OR" ? "OR" : "AND");
      current = current.right;
    } else current = undefined;
  }
  let pos = 0;
  const orExpr = (): boolean => {
    let v = andExpr();
    while (toks[pos] === "OR") {
      pos++;
      v = andExpr() || v;
    }
    return v;
  };
  const andExpr = (): boolean => {
    let v = atom();
    while (toks[pos] === "AND") {
      pos++;
      v = atom() && v;
    }
    return v;
  };
  const atom = (): boolean => {
    const t = toks[pos++];
    if (t === "(") {
      const v = orExpr();
      pos++;
      return v;
    }
    return t === true;
  };
  if (orExpr()) throw contentDocumentLinkFilter();
}

export function compileSoql(soql: string, options: CompileOptions): CompiledQuery {
  return new Compiler(options).compile(soql);
}
