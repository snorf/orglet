/**
 * Archive blob bytes from an S3-compatible store for `up` (Phase 17 D-21, Phase 18 D-03): read-only, credentials from the SDK default chain.
 */
import { blobKey, readOnlyArchive, type BlobRef, type BlobStore, type OpenedBlob } from "@orglet/engine";
import type { BlobStoreConfig, Queryable } from "@orglet/schema";
import { FsBlobStore } from "./fsblobs.js";
import { ObjectNotFoundError, S3ObjectStore } from "./objectstore.js";

export class S3BlobStore implements BlobStore {
  readonly kind = "external" as const;
  private readonly store: S3ObjectStore;

  constructor(config: Extract<BlobStoreConfig, { kind: "s3" }>) {
    this.store = new S3ObjectStore({ bucket: config.bucket, prefix: config.prefix ?? "", ...(config.endpoint ? { endpoint: config.endpoint } : {}) });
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
      return undefined; // an invalid key takes the 404 path, as FsBlobStore
    }
    try {
      return await this.store.openWithSize(key);
    } catch (err) {
      if (err instanceof ObjectNotFoundError) return undefined;
      throw new Error(`s3 blob store: ${err instanceof Error ? err.message.replace(/^s3 store: /, "") : "GetObject failed"}`);
    }
  }
}

export function openBlobStore(config: BlobStoreConfig): BlobStore {
  return config.kind === "s3" ? new S3BlobStore(config) : new FsBlobStore(config);
}
