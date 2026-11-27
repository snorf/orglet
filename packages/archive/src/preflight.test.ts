import { fileURLToPath } from "node:url";
import { freezeSchema, loadOrgSchema, type OrgSchema } from "@orglet/metadata";
import { KeyPrefixError } from "@orglet/schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openPgliteDb, type TestDb } from "../../../test/db.js";
import { FIXTURE_ORG_ID, openFixtureIndex } from "../../../test/heimdall.js";
import { deriveKeyPrefixMapping, preflightKeyPrefixes, readPersistedKeyPrefixes } from "./preflight.js";
import { observedKeyPrefixes } from "./select.js";

const ACME = fileURLToPath(new URL("../../../examples/acme/", import.meta.url));

describe("key-prefix pre-flight", () => {
  let schema: OrgSchema;
  let index: TestDb;
  let observed: Map<string, string[]>;

  beforeAll(async () => {
    schema = freezeSchema(await loadOrgSchema({ projectDir: ACME })).schema;
    index = await openFixtureIndex();
    observed = await observedKeyPrefixes(index.pool, FIXTURE_ORG_ID);
  });
  afterAll(async () => {
    await index.close();
  });

  it("the_fixture_custom_objects_get_their_prefixes_from_the_index_ids", () => {
    const mapping = deriveKeyPrefixMapping(schema, observed);
    const customWithRows = [...observed.keys()].filter((n) => schema.getObject(n)?.custom === true && schema.getObject(n)?.customMetadata !== true);
    expect(customWithRows.length).toBeGreaterThan(0);
    expect(Object.keys(mapping).sort()).toEqual(customWithRows.map((n) => schema.getObject(n)?.name ?? n).sort());
    for (const [name, prefix] of Object.entries(mapping)) expect(observed.get(name)).toEqual([prefix]);
    for (const name of Object.keys(mapping)) expect(schema.getObject(name)?.custom).toBe(true);
    expect(Object.keys(mapping)).not.toContain("Account");
  });

  it("the_derived_mapping_passes_the_pre_flight_on_an_empty_target", () => {
    expect(() => preflightKeyPrefixes(schema, deriveKeyPrefixMapping(schema, observed), new Map())).not.toThrow();
  });

  it("an_object_with_two_prefixes_in_the_index_aborts", () => {
    const err = (() => {
      try {
        deriveKeyPrefixMapping(schema, new Map([["Project__c", ["a01", "a02"]]]));
      } catch (e) {
        return e;
      }
      return undefined;
    })();
    expect(err).toBeInstanceOf(KeyPrefixError);
    expect((err as Error).message).toContain("Project__c");
    expect((err as Error).message).toContain("2 key prefixes");
  });

  it("a_persisted_assignment_that_disagrees_aborts_before_any_write", () => {
    const mapping = deriveKeyPrefixMapping(schema, observed);
    const persisted = new Map([["project__c", { name: "Project__c", keyPrefix: "a09" }]]);
    expect(mapping["Project__c"]).toBeDefined();
    expect(mapping["Project__c"]).not.toBe("a09");
    expect(() => preflightKeyPrefixes(schema, mapping, persisted)).toThrow(KeyPrefixError);
  });

  it("a_persisted_assignment_that_agrees_passes", () => {
    const mapping = deriveKeyPrefixMapping(schema, observed);
    const persisted = new Map(Object.entries(mapping).map(([name, keyPrefix]) => [name.toLowerCase(), { name, keyPrefix }]));
    expect(() => preflightKeyPrefixes(schema, mapping, persisted)).not.toThrow();
  });
});

describe("persisted key prefixes", () => {
  it("read_persisted_key_prefixes_is_empty_without_the_table", async () => {
    const db = await openPgliteDb();
    try {
      expect((await readPersistedKeyPrefixes(db.pool, "public")).size).toBe(0);
      const res = await db.pool.query("SELECT 1 FROM information_schema.schemata WHERE schema_name = '_orglet'");
      expect(res.rowCount).toBe(0);
    } finally {
      await db.close();
    }
  });
});
