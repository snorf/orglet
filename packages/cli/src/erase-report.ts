/** Formatting for orglet archive erase (Phase 19): pure functions over EraseReport so --summary and --json behave like check and archive load. Object names, field names and counts only; never an Id or a value (D-13). */
import type { EraseReport } from "@orglet/archive";

export type EraseSummary = Pick<EraseReport, "version" | "state" | "cascade" | "totals" | "bulkJobsPurged" | "duplicates" | "notices">;

export function summariseEraseReport(report: EraseReport): EraseSummary {
  const { version, state, cascade, totals, bulkJobsPurged, duplicates, notices } = report;
  return { version, state, cascade, totals, bulkJobsPurged, duplicates, notices };
}

function verdict(r: Pick<EraseReport, "state" | "totals">): string {
  const t = r.totals;
  if (r.state === "planned") return `archive erase: dry run - ${t.erased} records would be erased, ${t.ledgered} would be ledgered (${t.alreadyLedgered} already)`;
  if (r.state === "erased") return `archive erase: erased - ${t.erased} records erased, ${t.ledgered} ledgered (${t.alreadyLedgered} already)`;
  return `archive erase: ${r.state} - nothing erased`;
}

function bulkLine(purged: number | null): string[] {
  return purged !== null ? [`bulk: removed ${purged} job(s) of this org`] : [];
}

export function formatEraseReport(report: EraseReport): string[] {
  const lines: string[] = [];
  for (const o of report.objects) {
    lines.push(`  ${o.object}  named ${o.named}, cascaded ${o.cascaded}, erased ${o.erased}, not in the org ${o.notPresent}, ledgered ${o.ledgered}, already ledgered ${o.alreadyLedgered}`);
  }
  if (report.blockingChildren.length > 0) lines.push(`  detail records: ${report.blockingChildren.map((b) => `${b.object} ${b.count}`).join(", ")}`);
  if (report.references.length > 0) lines.push(`  references kept: ${report.references.map((r) => `${r.object}.${r.field} ${r.count}`).join(", ")}`);
  lines.push(...bulkLine(report.bulkJobsPurged));
  if (report.duplicates > 0) lines.push(`input: ${report.duplicates} duplicate Id(s) ignored`);
  for (const n of report.notices) lines.push(`note: ${n}`);
  lines.push(verdict(report));
  return lines;
}

export function formatEraseSummary(summary: EraseSummary): string[] {
  const t = summary.totals;
  const lines = [
    `totals: named ${t.named}, cascaded ${t.cascaded}, erased ${t.erased}, not in the org ${t.notPresent}, ledgered ${t.ledgered}, already ledgered ${t.alreadyLedgered}, references kept ${t.references}`,
    ...bulkLine(summary.bulkJobsPurged),
  ];
  for (const n of summary.notices) lines.push(`note: ${n}`);
  lines.push(verdict(summary));
  return lines;
}
