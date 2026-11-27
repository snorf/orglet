import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BlobRef } from "@orglet/engine";
import type { Queryable } from "@orglet/schema";
import { startS3Stub, type S3Stub } from "../../../test/s3stub.js";
import { FsBlobStore } from "./fsblobs.js";
import { ObjectNotFoundError, S3ObjectStore } from "./objectstore.js";
import { S3BlobStore, openBlobStore } from "./s3blobs.js";

const client = { query: () => { throw new Error("no db"); } } as unknown as Queryable;
const CHECKSUM = "0b25e62637f71ecbed16855dce2b923f";
const ref = (checksum: string | null, extension: string | null): BlobRef => ({ object: "ContentVersion", field: "VersionData", id: "068000000000001AAA", checksum, extension });

async function collect(stream: AsyncIterable<Buffer | string>): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const c of stream) parts.push(Buffer.from(c));
  return Buffer.concat(parts);
}

let stub: S3Stub;
const objects = new Map<string, Buffer>();

beforeEach(async () => {
  vi.stubEnv("AWS_ACCESS_KEY_ID", "test");
  vi.stubEnv("AWS_SECRET_ACCESS_KEY", "test");
  vi.stubEnv("AWS_REGION", "us-east-1");
  objects.clear();
  stub = await startS3Stub({ bucket: "bkt", objects, pageSize: 2 });
});

afterEach(async () => {
  await stub.close();
  vi.unstubAllEnvs();
});

describe("S3ObjectStore", () => {
  it("s3_store_opens_an_object_and_streams_its_bytes", async () => {
    objects.set("a/one.csv", Buffer.from("hello,world\n"));
    const store = new S3ObjectStore({ bucket: "bkt", prefix: "", endpoint: stub.endpoint });
    expect((await collect(await store.open("a/one.csv"))).toString()).toBe("hello,world\n");
  });

  it("s3_store_maps_no_such_key_to_object_not_found", async () => {
    const store = new S3ObjectStore({ bucket: "bkt", prefix: "", endpoint: stub.endpoint });
    await expect(store.open("nope.csv")).rejects.toBeInstanceOf(ObjectNotFoundError);
    await expect(store.open("nope.csv")).rejects.toMatchObject({ key: "nope.csv" });
  });

  it("s3_store_lists_across_pages_in_key_order", async () => {
    for (const k of ["p/e", "p/b", "p/a", "p/d", "p/c", "q/z", "o/y"]) objects.set(k, Buffer.from("x"));
    const store = new S3ObjectStore({ bucket: "bkt", prefix: "", endpoint: stub.endpoint });
    const keys: string[] = [];
    for await (const k of store.list("p/")) keys.push(k);
    expect(keys).toEqual(["p/a", "p/b", "p/c", "p/d", "p/e"]);
    expect(stub.requests.filter((r) => r.url.includes("list-type=2")).length).toBeGreaterThanOrEqual(3);
  });

  it("s3_store_applies_its_prefix_to_keys", async () => {
    objects.set("p/a.csv", Buffer.from("A"));
    objects.set("p/sub/b.csv", Buffer.from("B"));
    const store = new S3ObjectStore({ bucket: "bkt", prefix: "p", endpoint: stub.endpoint });
    expect((await collect(await store.open("a.csv"))).toString()).toBe("A");
    expect(stub.requests.some((r) => r.method === "GET" && r.url.startsWith("/bkt/p/a.csv"))).toBe(true);
    const keys: string[] = [];
    for await (const k of store.list("sub/")) keys.push(k);
    expect(keys).toEqual(["sub/b.csv"]);
  });

  it("a_custom_endpoint_does_not_send_the_checksum_mode_header", async () => {
    objects.set("a.csv", Buffer.from("A"));
    const store = new S3ObjectStore({ bucket: "bkt", prefix: "", endpoint: stub.endpoint });
    await collect(await store.open("a.csv"));
    expect(stub.requests.length).toBeGreaterThan(0);
    for (const r of stub.requests) expect(r.headers["x-amz-checksum-mode"]).toBeUndefined();
  });
});

describe("S3BlobStore", () => {
  const config = () => ({ kind: "s3" as const, bucket: "bkt", prefix: "OrgId=X/Period=0", endpoint: stub.endpoint });

  it("s3_blob_store_serves_a_blob_and_answers_undefined_for_a_missing_one", async () => {
    const bytes = Buffer.from("blob bytes");
    objects.set(`OrgId=X/Period=0/files/0b25/${CHECKSUM}.txt`, bytes);
    const store = new S3BlobStore(config());
    expect(store.kind).toBe("external");
    const opened = await store.open(client, ref(CHECKSUM, "txt"));
    expect(opened?.size).toBe(bytes.length);
    expect((await collect(opened!.stream)).equals(bytes)).toBe(true);
    expect(await store.open(client, ref("0".repeat(32), "txt"))).toBeUndefined();
    expect(await store.open(client, ref(null, null))).toBeUndefined();
    await expect(store.put(client, ref(CHECKSUM, "txt"), bytes)).rejects.toThrow();
  });

  it("s3_blob_store_does_not_map_other_errors_to_missing", async () => {
    stub.failWith = { status: 403, code: "AccessDenied" };
    const store = new S3BlobStore(config());
    const err = await store.open(client, ref(CHECKSUM, "txt")).then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(err).toBeInstanceOf(Error);
    expect(err?.message).not.toContain("test");
  });

  it("open_blob_store_picks_the_store_by_kind", () => {
    expect(openBlobStore({ kind: "fs", root: "/tmp/x" })).toBeInstanceOf(FsBlobStore);
    expect(openBlobStore(config())).toBeInstanceOf(S3BlobStore);
  });
});
