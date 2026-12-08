/**
 * Formatting for `orglet archive load`: pure functions over the loader's LoadReport, so --summary and --json behave like check's
 * (Phase 18 LOAD-08). The report holds names and counts only (D-15).
 */
import type { LoadReport } from "@orglet/archive";

export interface LoadAreaCount {
  area: string;
  severity: "warning" | "info";
  count: number;
}
export type LoadSummary = Pick<LoadReport, "version" | "state" | "asOf" | "sink" | "totals" | "blobs"> & { areas: LoadAreaCount[] };

// Code-point order, never localeCompare: ICU collation differs between macOS and Linux and the report must not.
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** One entry per (area, severity), sorted by area; warnings before info for the same area. */
export function summariseLoadReport(report: LoadReport): LoadSummary {
  const counts = new Map<string, LoadAreaCount>();
  const add = (area: string, severity: "warning" | "info"): void => {
    const key = `${area}\u0000${severity}`;
    const entry = counts.get(key);
    if (entry) entry.count += 1;
    else counts.set(key, { area, severity, count: 1 });
  };
  for (const d of report.diagnostics) add(d.area, "warning");
  for (const d of report.info) add(d.area, "info");
  const areas = [...counts.values()].sort((a, b) => cmp(a.area, b.area) || cmp(a.severity, b.severity));
  const { version, state, asOf, sink, totals, blobs } = report;
  return { version, state, asOf, sink, totals, blobs, areas };
}

function verdict(r: Pick<LoadReport, "state" | "asOf" | "totals">): string {
  return `archive load: ${r.state} - ${r.totals.loaded} records in ${r.totals.objects} objects${r.asOf !== null ? ` as of ${r.asOf}` : ""}`;
}

function blobsLine(b: NonNullable<LoadReport["blobs"]>): string {
  return `blobs: ${b.references} file references, ${b.resolved} resolved, ${b.missing} missing (${b.distinctBlobs} distinct blobs)`;
}

/** Default-mode stdout lines. The `warning:` lines are printed by main.ts from report.warnings. */
export function formatLoadReport(report: LoadReport): string[] {
  const lines = report.objects.map(
    (o) => `  ${o.object}  loaded ${o.loaded} (deleted ${o.deleted}), versions skipped ${o.skippedVersions}, ties ${o.ties}, rejected ${o.rejected}, dangling ${o.dangling}`,
  );
  if (report.blobs) lines.push(blobsLine(report.blobs));
  for (const i of report.info) lines.push(`info: ${i.message}`);
  lines.push(verdict(report));
  return lines;
}

/** --summary stdout lines: totals and per-area counts, no object or field names. */
export function formatLoadSummary(summary: LoadSummary): string[] {
  const t = summary.totals;
  const lines = [`totals: loaded ${t.loaded} (deleted ${t.deleted}), versions skipped ${t.skippedVersions}, ties ${t.ties}, rejected ${t.rejected}, dangling ${t.dangling}, erased-skipped ${t.ledgerSkipped}`];
  if (summary.blobs) lines.push(blobsLine(summary.blobs));
  for (const a of summary.areas) lines.push(`  ${a.area} ${a.severity} ${a.count}`);
  lines.push(verdict(summary));
  return lines;
}
