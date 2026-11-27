/**
 * Where a Heimdall backup's CSVs and blobs live (D-02): a local directory mirroring the bucket root, or an S3-compatible bucket.
 * Keys are untrusted index data, so every key is confined to the store root.
 */
import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import type { Readable } from "node:stream";
import type { BlobStoreConfig } from "@orglet/schema";

export class ObjectNotFoundError extends Error {
  constructor(readonly key: string) {
    super(`object store: no object at key ${key}`);
    this.name = "ObjectNotFoundError";
  }
}

export interface ObjectStore {
  readonly kind: "fs" | "s3";
  open(key: string): Promise<Readable>;
  /** Keys relative to the store root, ascending code-point order. */
  list(prefix: string): AsyncIterable<string>;
}

export type StoreLocation = { kind: "fs"; root: string } | { kind: "s3"; bucket: string; prefix: string; endpoint?: string };

/** An index s3path is a bare key or `s3://bucket/key`; either way the result is a key relative to the store root. */
export function normalizeS3Path(s3path: string): string {
  const key = s3path.replace(/^s3:\/\/[^/]+\//, "").replace(/^\//, "");
  if (key === "") throw new RangeError("s3path must not be empty");
  if (/^[A-Za-z]:/.test(key) || key.includes("\\")) throw new RangeError("s3path must not be a Windows-style path");
  if (key.split("/").includes("..")) throw new RangeError("s3path must stay below the store root (no .. segments)");
  return key;
}

export function parseStoreOption(store: string, s3Endpoint?: string): StoreLocation {
  const m = /^s3:\/\/([^/]+)(?:\/(.*))?$/.exec(store);
  if (!m) {
    if (s3Endpoint !== undefined) throw new Error("--s3-endpoint needs an s3:// store");
    return { kind: "fs", root: resolve(store) };
  }
  const prefix = (m[2] ?? "").replace(/^\/+|\/+$/g, "");
  if (s3Endpoint === undefined) return { kind: "s3", bucket: m[1] ?? "", prefix };
  let url: URL;
  try {
    url = new URL(s3Endpoint);
  } catch {
    throw new Error("--s3-endpoint must be an http(s) URL without credentials");
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username !== "" || url.password !== "") {
    throw new Error("--s3-endpoint must be an http(s) URL without credentials");
  }
  return { kind: "s3", bucket: m[1] ?? "", prefix, endpoint: s3Endpoint };
}

export class FsObjectStore implements ObjectStore {
  readonly kind = "fs" as const;
  private readonly root: string;

  constructor(root: string) {
    this.root = resolve(root);
  }

  private confine(key: string): string {
    const path = resolve(this.root, key);
    if (!path.startsWith(this.root + sep)) throw new RangeError("object key must stay below the store root");
    return path;
  }

  async open(key: string): Promise<Readable> {
    const path = this.confine(key);
    try {
      if (!(await stat(path)).isFile()) throw new ObjectNotFoundError(key);
    } catch (err) {
      if (err instanceof ObjectNotFoundError) throw err;
      if ((err as NodeJS.ErrnoException).code === "ENOENT" || (err as NodeJS.ErrnoException).code === "ENOTDIR") throw new ObjectNotFoundError(key);
      throw err;
    }
    return createReadStream(path);
  }

  async *list(prefix: string): AsyncIterable<string> {
    const start = this.confine(prefix.replace(/\/+$/, "") || ".");
    yield* this.walk(start);
  }

  private async *walk(dir: string): AsyncIterable<string> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT" || (err as NodeJS.ErrnoException).code === "ENOTDIR") return;
      throw err;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      const path = join(dir, e.name);
      if (e.isDirectory()) yield* this.walk(path);
      else if (e.isFile()) yield relative(this.root, path).split(sep).join("/");
    }
  }
}

/** The blob store `up` reads: Period=0 of the org (as keys.ts blobObjectKey). */
export function blobStoreConfigFor(location: StoreLocation, orgId: string): BlobStoreConfig {
  const base = `OrgId=${orgId}/Period=0`;
  if (location.kind === "fs") return { kind: "fs", root: location.root, prefix: base };
  return {
    kind: "s3",
    bucket: location.bucket,
    prefix: location.prefix ? `${location.prefix}/${base}` : base,
    ...(location.endpoint ? { endpoint: location.endpoint } : {}),
  };
}

export function openObjectStore(location: StoreLocation): ObjectStore {
  if (location.kind === "fs") return new FsObjectStore(location.root);
  throw new Error("s3 store not available yet");
}
