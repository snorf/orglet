import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { FIXTURE_STORE } from "../../../test/archive.js";
import { FsObjectStore, ObjectNotFoundError, blobStoreConfigFor, normalizeS3Path, parseStoreOption } from "./objectstore.js";

async function collect(stream: AsyncIterable<Buffer | string>): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const c of stream) parts.push(Buffer.from(c));
  return Buffer.concat(parts);
}

const BLOB_PREFIX = "OrgId=00D000000000001EAA/Period=0/files/";

describe("normalizeS3Path", () => {
  it("normalize_s3_path_strips_the_bucket_url_and_a_leading_slash", () => {
    expect(normalizeS3Path("s3://bkt/OrgId=X/a.csv")).toBe("OrgId=X/a.csv");
    expect(normalizeS3Path("/OrgId=X/a.csv")).toBe("OrgId=X/a.csv");
    expect(normalizeS3Path("OrgId=X/a.csv")).toBe("OrgId=X/a.csv");
    for (const bad of ["../x.csv", "a/../../x.csv", ""]) expect(() => normalizeS3Path(bad)).toThrow(RangeError);
  });
});

describe("FsObjectStore", () => {
  const store = new FsObjectStore(FIXTURE_STORE.root);

  it("fs_store_opens_keys_under_its_root_and_refuses_escapes", async () => {
    const files = [];
    for await (const k of store.list(BLOB_PREFIX)) files.push(k);
    const key = files[0] ?? "";
    expect((await collect(await store.open(key))).equals(readFileSync(join(FIXTURE_STORE.root, key)))).toBe(true);
    await expect(store.open("missing/x.csv")).rejects.toMatchObject({ name: "ObjectNotFoundError", key: "missing/x.csv" });
    await expect(store.open("missing/x.csv")).rejects.toBeInstanceOf(ObjectNotFoundError);
    await expect(store.open("../package.json")).rejects.toBeInstanceOf(RangeError);
  });

  it("fs_store_lists_a_prefix_in_ascending_key_order", async () => {
    const keys: string[] = [];
    for await (const k of store.list(BLOB_PREFIX)) keys.push(k);
    expect(keys).toHaveLength(4);
    expect(keys.every((k) => k.startsWith(BLOB_PREFIX))).toBe(true);
    expect(keys).toEqual([...keys].sort());
    const none: string[] = [];
    for await (const k of store.list("no/such/prefix/")) none.push(k);
    expect(none).toEqual([]);
  });
});

describe("store options", () => {
  it("parse_store_option_reads_a_directory_or_an_s3_url", () => {
    expect(parseStoreOption("/abs/dir")).toEqual({ kind: "fs", root: "/abs/dir" });
    expect(parseStoreOption("rel/dir")).toEqual({ kind: "fs", root: resolve("rel/dir") });
    expect(parseStoreOption("s3://bkt")).toEqual({ kind: "s3", bucket: "bkt", prefix: "" });
    expect(parseStoreOption("s3://bkt/some/prefix/")).toEqual({ kind: "s3", bucket: "bkt", prefix: "some/prefix" });
    expect(parseStoreOption("s3://bkt", "http://127.0.0.1:9000")).toEqual({ kind: "s3", bucket: "bkt", prefix: "", endpoint: "http://127.0.0.1:9000" });
    expect(() => parseStoreOption("s3://bkt", "http://u:p@host")).toThrow(/without credentials/);
    try {
      parseStoreOption("s3://bkt", "http://u:p@host");
    } catch (err) {
      expect((err as Error).message).not.toContain("u:p");
    }
    expect(() => parseStoreOption("s3://bkt", "ftp://x")).toThrow();
    expect(() => parseStoreOption("/abs/dir", "http://127.0.0.1:9000")).toThrow(/s3:\/\//);
  });

  it("blob_store_config_for_points_at_period_0_of_the_org", () => {
    expect(blobStoreConfigFor({ kind: "fs", root: "/r" }, "00DX")).toEqual({ kind: "fs", root: "/r", prefix: "OrgId=00DX/Period=0" });
    expect(blobStoreConfigFor({ kind: "s3", bucket: "b", prefix: "p", endpoint: "http://127.0.0.1:9000" }, "00DX")).toEqual({
      kind: "s3",
      bucket: "b",
      prefix: "p/OrgId=00DX/Period=0",
      endpoint: "http://127.0.0.1:9000",
    });
    expect(blobStoreConfigFor({ kind: "s3", bucket: "b", prefix: "" }, "00DX")).toEqual({ kind: "s3", bucket: "b", prefix: "OrgId=00DX/Period=0" });
  });
});
