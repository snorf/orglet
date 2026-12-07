/** Random but valid Salesforce Ids for tests that must not share a key with other test files (Phase 19: the erasure ledger is keyed by source org Id across schemas). */
import { randomInt } from "node:crypto";
import { toCaseSafeId } from "@orglet/schema";

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/** An 18-character organization Id (prefix 00D) no other test file uses. */
export function randomOrgId(): string {
  let s = "00D";
  for (let i = 0; i < 12; i++) s += BASE62.charAt(randomInt(62));
  return toCaseSafeId(s);
}
