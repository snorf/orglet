import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { blobKey } from "@orglet/engine";
import type { OrgSchema } from "@orglet/metadata";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestArchiveOrg, dropTestArchiveOrg, insertRows } from "../../../test/archive.js";
import { openTestDb, type TestDb } from "../../../test/db.js";
import { checkBlobs } from "./blobcheck.js";

const ACME = fileURLToPath(new URL("../../../examples/acme/", import.meta.url));
const SUM_A = "a".repeat(32);
const SUM_B = "b".repeat(32);
const SUM_C = "c".repeat(32);
const SUM_UNUSED = "d".repeat(32);

async function* listOf(keys: string[]): AsyncGenerator<string> {
  for (const k of keys) yield await Promise.resolve(k);
}

describe("blob check", () => {
  let db: TestDb;
  const schemas: string[] = [];
  const fresh = async (): Promise<{ orgSchema: string; schema: OrgSchema }> => {
    const orgSchema = `arch_${randomBytes(4).toString("hex")}`;
    schemas.push(orgSchema);
    const { build } = await createTestArchiveOrg(db.pool, { project: ACME, orgSchema });
    return { orgSchema, schema: build.schema };
  };
  const version = (n: number, checksum: string | null, fileextension: string | null): Record<string, unknown> => ({
    id: `068000000000${String(n).padStart(3, "0")}AAA`,
    isdeleted: false,
    checksum,
    fileextension,
  });

  beforeAll(async () => {
    db = await openTestDb();
  });
  afterAll(async () => {
    for (const s of schemas) await dropTestArchiveOrg(db.pool, s);
    await db.close();
  });

  it("blob_check_counts_resolved_and_missing_without_aborting", async () => {
    const { orgSchema, schema } = await fresh();
    await insertRows(db.pool, orgSchema, "contentversion", [
      version(1, SUM_A, "pdf"),
      version(2, SUM_A, "pdf"),
      version(3, SUM_B, "txt"), // blob absent from the listing
      version(4, "not-hex", "txt"),
      version(5, null, null),
    ]);
    const listing = [blobKey(SUM_A, "pdf"), blobKey(SUM_C, "png"), blobKey(SUM_UNUSED, "")].sort();

    const result = await checkBlobs(db.pool, schema, orgSchema, listOf(listing));
    // distinctBlobs counts the invalid key as one group: (A.pdf), (B.txt), (not-hex.txt)
    expect(result).toEqual({ references: 4, resolved: 2, missing: 2, invalidKey: 1, distinctBlobs: 3, distinctMissing: 2 });
  });

  it("an_unsorted_listing_is_refused", async () => {
    const { orgSchema, schema } = await fresh();
    await insertRows(db.pool, orgSchema, "contentversion", [version(1, SUM_C, "pdf")]);
    const keyA = blobKey(SUM_A, "pdf");
    const keyB = blobKey(SUM_B, "pdf");

    const err = await checkBlobs(db.pool, schema, orgSchema, listOf([keyB, keyA])).then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(err?.message).toMatch(/not in ascending key order/);
    expect(err?.message).not.toContain(SUM_A);
    expect(err?.message).not.toContain(SUM_B);
  });

  it("no_content_version_object_means_zero_counts", async () => {
    const { orgSchema, schema } = await fresh();
    const stub = { getObject: (n: string) => (n === "ContentVersion" ? undefined : schema.getObject(n)) } as unknown as OrgSchema;
    const result = await checkBlobs(db.pool, stub, orgSchema, listOf([blobKey(SUM_A, "pdf")]));
    expect(result).toEqual({ references: 0, resolved: 0, missing: 0, invalidKey: 0, distinctBlobs: 0, distinctMissing: 0 });
  });
});
