/**
 * Archive orgs keep file bytes in the backup's object store, never in Postgres (Phase 17 D-21). This is the filesystem form: a local
 * directory mirroring the store layout, read-only. The S3 form is Phase 18.
 */
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { isAbsolute, resolve, sep } from "node:path";
import { blobKey, readOnlyArchive, type BlobRef, type BlobStore, type OpenedBlob } from "@orglet/engine";
import type { BlobStoreConfig, Queryable } from "@orglet/schema";

export class FsBlobStore implements BlobStore {
  readonly kind = "external" as const;
  private readonly base: string;

  constructor(config: Extract<BlobStoreConfig, { kind: "fs" }>) {
    if (!isAbsolute(config.root)) throw new Error(`blob store root must be an absolute directory: ${config.root}`);
    const prefix = config.prefix ?? "";
    if (isAbsolute(prefix) || prefix.split(/[/\\]/).includes("..")) throw new Error(`blob store prefix must be relative and stay below the root: ${prefix}`);
    this.base = resolve(config.root, prefix);
  }

  put(_client: Queryable, _ref: BlobRef, _bytes: Buffer): Promise<void> {
    return Promise.reject(readOnlyArchive());
  }

  async open(_client: Queryable, ref: BlobRef): Promise<OpenedBlob | undefined> {
    if (ref.checksum === null) return undefined;
    let key: string;
    try {
      key = blobKey(ref.checksum, ref.extension ?? "");
    } catch {
      return undefined; // A-12: an invalid key takes the 404 path, never a 500
    }
    const path = resolve(this.base, key);
    if (!path.startsWith(this.base + sep)) return undefined; // defence in depth; blobKey already rejects traversal
    try {
      const s = await stat(path);
      if (!s.isFile()) return undefined;
      return { stream: createReadStream(path), size: s.size };
    } catch {
      return undefined;
    }
  }
}
