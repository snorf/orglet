/**
 * The engine layer of the read-only refusal (Phase 17 D-05): an archive engine fails every DML call
 * with one 403 before it touches the pool or runs a hook. No database is needed; the pool is a stub that throws.
 */
import { describe, expect, it, vi } from "vitest";
import { fileURLToPath } from "node:url";
import { loadOrgSchema } from "@orglet/metadata";
import type { Pool } from "@orglet/schema";
import { DmlEngine } from "./engine.js";
import { DmlError, READ_ONLY_STATUS_CODE, readOnlyArchive } from "./errors.js";
import type { Session } from "./hooks.js";

const ACME = fileURLToPath(new URL("../../../examples/acme/", import.meta.url));
const AS_OF = "2026-02-28T00:00:00.000+0000";
const session: Session = { userId: "005000000000000AAA", profileId: "00e000000000000AAA", organizationId: "00D000000000000AAA" };
const pool = {
  connect: () => {
    throw new Error("pool must not be used");
  },
  query: () => {
    throw new Error("pool must not be used");
  },
} as unknown as Pool;

async function archiveEngine() {
  const { schema } = await loadOrgSchema({ projectDir: ACME });
  const spy = { run: vi.fn(async () => {}) };
  return { schema, spy, engine: new DmlEngine(pool, schema, { mode: "archive", asOf: AS_OF, executors: [spy] }) };
}

describe("archive engine guard", () => {
  it("refuses every DML call with 403 before hooks, lookups or the pool", async () => {
    const { engine, spy } = await archiveEngine();
    const calls: Array<() => Promise<unknown>> = [
      () => engine.insert(session, "Account", [{ Name: "x" }]),
      () => engine.update(session, "Account", [{ Id: "001000000000000AAA", Name: "x" }]),
      () => engine.upsert(session, "Account", "Id", [{ Id: "001000000000000AAA" }]),
      () => engine.delete(session, "Account", ["001000000000000AAA"]),
      () => engine.undelete(session, "Account", ["001000000000000AAA"]),
      () => engine.insert(session, "NoSuchObject__c", [{}]),
      () => engine.backfillFormulaRollups(),
    ];
    for (const call of calls) {
      const err = await call().then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(DmlError);
      const dml = err as DmlError;
      expect(dml.statusCode).toBe(READ_ONLY_STATUS_CODE);
      expect(dml.httpStatus).toBe(403);
      expect(dml.message).toContain(AS_OF);
    }
    expect(spy.run).not.toHaveBeenCalled();
  });

  it("import mode cannot be combined with archive", async () => {
    const { schema } = await loadOrgSchema({ projectDir: ACME });
    expect(() => new DmlEngine(pool, schema, { mode: "archive", importMode: true })).toThrow(/importMode.*archive/);
  });

  it("a live engine defaults to live mode and still accepts import mode", async () => {
    const { schema } = await loadOrgSchema({ projectDir: ACME });
    expect(new DmlEngine(pool, schema).mode).toBe("live");
    expect(new DmlEngine(pool, schema, { importMode: true }).importMode).toBe(true);
  });

  it("refusal message names the as-of date and carries no UNSUPPORTED marker", () => {
    expect(readOnlyArchive().message).toBe("This org is a read-only archive; records cannot be created, changed or deleted.");
    expect(readOnlyArchive(AS_OF).message).toBe(`This org is a read-only archive (as of ${AS_OF}); records cannot be created, changed or deleted.`);
    expect(readOnlyArchive(AS_OF).message).not.toContain("UNSUPPORTED");
    expect(readOnlyArchive().fields).toEqual([]);
  });
});
