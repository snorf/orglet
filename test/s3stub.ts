/**
 * In-process S3 stand-in on node:http for tests (research: no MinIO in CI). Path-style only.
 */
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";

export interface S3Stub {
  endpoint: string;
  bucket: string;
  requests: { method: string; url: string; headers: IncomingHttpHeaders }[];
  failWith?: { status: number; code: string };
  close(): Promise<void>;
}

const xmlEscape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");

export async function startS3Stub(opts: { bucket: string; objects: Map<string, Buffer>; pageSize?: number }): Promise<S3Stub> {
  const stub: S3Stub = { endpoint: "", bucket: opts.bucket, requests: [], close: () => Promise.resolve() };
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://stub");
    stub.requests.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers });
    const xml = (status: number, body: string) => {
      res.writeHead(status, { "content-type": "application/xml" });
      res.end(`<?xml version="1.0" encoding="UTF-8"?>${body}`);
    };
    if (stub.failWith) return xml(stub.failWith.status, `<Error><Code>${stub.failWith.code}</Code><Message>stub failure</Message></Error>`);
    const path = decodeURIComponent(url.pathname);
    const bucketRoot = `/${opts.bucket}`;
    if (path === bucketRoot || path === `${bucketRoot}/`) {
      const prefix = url.searchParams.get("prefix") ?? "";
      const after = url.searchParams.get("continuation-token");
      const keys = [...opts.objects.keys()].filter((k) => k.startsWith(prefix) && (after === null || k > after)).sort();
      const page = opts.pageSize ? keys.slice(0, opts.pageSize) : keys;
      const truncated = page.length < keys.length;
      const contents = page.map((k) => `<Contents><Key>${xmlEscape(k)}</Key><Size>${opts.objects.get(k)?.length ?? 0}</Size></Contents>`).join("");
      return xml(
        200,
        `<ListBucketResult><Name>${opts.bucket}</Name><Prefix>${xmlEscape(prefix)}</Prefix><KeyCount>${page.length}</KeyCount><IsTruncated>${truncated}</IsTruncated>${
          truncated ? `<NextContinuationToken>${xmlEscape(page[page.length - 1] ?? "")}</NextContinuationToken>` : ""
        }${contents}</ListBucketResult>`,
      );
    }
    if (path.startsWith(`${bucketRoot}/`)) {
      const body = opts.objects.get(path.slice(bucketRoot.length + 1));
      if (!body) return xml(404, "<Error><Code>NoSuchKey</Code><Message>The specified key does not exist.</Message></Error>");
      res.writeHead(200, { "content-length": body.length, "content-type": "application/octet-stream" });
      return res.end(body);
    }
    return xml(404, "<Error><Code>NoSuchBucket</Code></Error>");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  stub.endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  stub.close = () =>
    new Promise<void>((resolve, reject) => {
      server.closeAllConnections();
      server.close((err) => (err ? reject(err) : resolve()));
    });
  return stub;
}
