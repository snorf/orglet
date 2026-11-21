import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { DmlError, READ_ONLY_STATUS_CODE, type BlobRef } from "@orglet/engine";
import type { Queryable } from "@orglet/schema";
import { describe, expect, it } from "vitest";
import { FIXTURE_STORE } from "../../../test/archive.js";
import { FsBlobStore } from "./fsblobs.js";

const client = { query: () => { throw new Error("no db"); } } as unknown as Queryable;
const ref = (checksum: string | null, extension: string | null): BlobRef => ({ object: "ContentVersion", field: "VersionData", id: "068000000000001AAA", checksum, extension });
const filesDir = join(FIXTURE_STORE.root, FIXTURE_STORE.prefix ?? "", "files");

async function collect(stream: AsyncIterable<Buffer | string>): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const c of stream) parts.push(Buffer.from(c));
  return Buffer.concat(parts);
}

describe("FsBlobStore", () => {
  it("serves every fixture blob with matching size and MD5", async () => {
    const store = new FsBlobStore(FIXTURE_STORE);
    expect(store.kind).toBe("external");
    const files = readdirSync(filesDir, { recursive: true, encoding: "utf8" }).filter((f) => statSync(join(filesDir, f)).isFile());
    expect(files).toHaveLength(4);
    for (const file of files) {
      const name = file.split("/").pop() ?? "";
      const dot = name.indexOf(".");
      const opened = await store.open(client, ref(name.slice(0, dot), name.slice(dot + 1)));
      expect(opened, file).toBeDefined();
      const bytes = await collect(opened!.stream);
      expect(opened!.size).toBe(statSync(join(filesDir, file)).size);
      expect(bytes.equals(readFileSync(join(filesDir, file)))).toBe(true);
      expect(createHash("md5").update(bytes).digest("hex")).toBe(name.slice(0, dot));
    }
  });

  it("answers undefined for missing, null and invalid keys", async () => {
    const store = new FsBlobStore(FIXTURE_STORE);
    expect(await store.open(client, ref("0".repeat(32), "txt"))).toBeUndefined();
    expect(await store.open(client, ref(null, "txt"))).toBeUndefined();
    expect(await store.open(client, ref("0b25e62637f71ecbed16855dce2b923f", "../x"))).toBeUndefined();
    expect(await store.open(client, ref("ABC", "txt"))).toBeUndefined();
  });

  it("refuses roots and prefixes that could escape the store", () => {
    expect(() => new FsBlobStore({ kind: "fs", root: "relative/dir" })).toThrow();
    expect(() => new FsBlobStore({ kind: "fs", root: FIXTURE_STORE.root, prefix: "../outside" })).toThrow();
    expect(() => new FsBlobStore({ kind: "fs", root: FIXTURE_STORE.root, prefix: "a/../../b" })).toThrow();
    expect(() => new FsBlobStore({ kind: "fs", root: FIXTURE_STORE.root, prefix: "/etc" })).toThrow();
  });

  it("refuses put with the read-only error", async () => {
    const store = new FsBlobStore(FIXTURE_STORE);
    const err = await store.put(client, ref("0".repeat(32), "txt"), Buffer.from("x")).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(DmlError);
    expect((err as DmlError).statusCode).toBe(READ_ONLY_STATUS_CODE);
    expect((err as DmlError).httpStatus).toBe(403);
  });
});
