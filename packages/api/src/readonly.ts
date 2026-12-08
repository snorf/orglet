/**
 * Phase 17 D-03/D-06: one table classifies every non-GET route of the REST surface. An archive org refuses `write` routes (and
 * anything unclassified) before the handler runs, so no engine call, Bulk ingest job row or trigger executor can happen. Composite
 * wrappers stay allowed because their subrequests re-enter through `app.inject` and are classified individually. The SOAP helpers
 * recognise the write operations of the partner API, which orglet never executes.
 */
import type { FastifyInstance } from "fastify";
import { readOnlyArchive } from "@orglet/engine";
import { apiError, sendErrors, type ApiContext } from "./server.js";

export type RouteClass = "write" | "read" | "auth" | "wrapper" | "soap";

const V = "/services/data/v:version";

export const ROUTE_CLASSES: ReadonlyMap<string, RouteClass> = new Map<string, RouteClass>([
  ["POST /services/Soap/:api/:version", "soap"],
  // Registered in archive orgs only (A-4): the serverUrl the SOAP login advertises.
  ["POST /services/Soap/:api/:version/:orgId", "soap"],
  ["POST /services/oauth2/token", "auth"],
  [`POST ${V}/sobjects/:type`, "write"],
  [`PATCH ${V}/sobjects/:type/:id`, "write"],
  [`DELETE ${V}/sobjects/:type/:id`, "write"],
  [`PATCH ${V}/sobjects/:type/:field/:value`, "write"],
  [`DELETE ${V}/sobjects/:type/:field/:value`, "write"],
  [`POST ${V}/composite/sobjects`, "write"],
  [`PATCH ${V}/composite/sobjects`, "write"],
  [`DELETE ${V}/composite/sobjects`, "write"],
  // Retrieve is a POST that only reads.
  [`POST ${V}/composite/sobjects/:type`, "read"],
  [`PATCH ${V}/composite/sobjects/:type/:field`, "write"],
  [`POST ${V}/composite`, "wrapper"],
  [`POST ${V}/composite/batch`, "wrapper"],
  [`POST ${V}/composite/tree/:type`, "write"],
  [`POST ${V}/jobs/ingest`, "write"],
  [`PUT ${V}/jobs/ingest/:id/batches`, "write"],
  [`PATCH ${V}/jobs/ingest/:id`, "write"],
  [`DELETE ${V}/jobs/ingest/:id`, "write"],
  // Query jobs touch only _orglet job bookkeeping, never org data.
  [`POST ${V}/jobs/query`, "read"],
  [`PATCH ${V}/jobs/query/:id`, "read"],
  [`DELETE ${V}/jobs/query/:id`, "read"],
]);

export const routeKey = (method: string, url: string): string => `${method.toUpperCase()} ${url}`;

const routes = new WeakMap<FastifyInstance, { method: string; url: string }[]>();

/** Call first in createApiServer: records every route as the router sees it (D-06 test). */
export function recordRoutes(app: FastifyInstance): void {
  const list: { method: string; url: string }[] = [];
  routes.set(app, list);
  app.addHook("onRoute", (r) => {
    for (const m of [r.method].flat()) list.push({ method: m, url: r.url });
  });
}

export function registeredRoutes(app: FastifyInstance): readonly { method: string; url: string }[] {
  return routes.get(app) ?? [];
}

/** Archive orgs only. Registered after the auth hook, so a missing session still answers 401. */
export function registerReadOnlyGuard(app: FastifyInstance, ctx: ApiContext): void {
  if (ctx.orgMode.mode !== "archive") return;
  app.addHook("onRequest", (req, reply, done) => {
    if (reply.sent) return done();
    const method = req.method.toUpperCase();
    if (method === "GET" || method === "HEAD" || method === "OPTIONS") return done();
    const url = req.routeOptions.url;
    if (url === undefined) return done(); // no route matched: the not-found handler answers as in a live org
    const klass = ROUTE_CLASSES.get(routeKey(method, url));
    if (klass === "read" || klass === "auth" || klass === "wrapper" || klass === "soap") return done();
    // "write" and unclassified routes: fail closed.
    const err = readOnlyArchive(ctx.orgMode.asOf);
    void sendErrors(reply, err.httpStatus, [apiError(err.statusCode, err.message)]);
    done();
  });
}

/** D-04: SOAP calls that would write. Only recognised, never executed: there is no SOAP DML. */
export const SOAP_WRITE_OPERATIONS: ReadonlySet<string> = new Set(["create", "update", "upsert", "delete", "undelete", "emptyRecycleBin", "merge"]);

/** Local name of the first element inside soapenv:Body, or undefined. */
export function soapOperation(xml: string): string | undefined {
  const m = /<(?:[\w-]+:)?Body(?:\s[^>]*)?>\s*<(?:[\w-]+:)?([A-Za-z]+)[\s/>]/.exec(xml);
  return m?.[1];
}
