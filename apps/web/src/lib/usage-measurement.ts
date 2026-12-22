import { createHash } from "node:crypto";
import type { RuntimeTurn, SyncDay } from "@tokenburnmarket/core";
import { checkPlausibility, usageDayInputFromSyncDay } from "@tokenburnmarket/core";
import type { Measurement, UsageReason } from "@/db/schema";
import { providerMatcher, type Identity } from "./provider-bindings";
import { PRICE_VERSION, priceUsage } from "./usage-pricing";

export type MeasuredDay = SyncDay & { measurement: Measurement; priceVersion: string | null };
export type Decision = { row: MeasuredDay } | { reason: UsageReason };
export type TurnClaim = { hash: string; claim: string; day: string };
export type ClaimTurns = (claims: readonly TurnClaim[]) => Promise<Set<string>>;
export type Measure = (
  rows: SyncDay[], device: Identity, now: Date, cutoff: string,
) => Promise<Map<SyncDay, Decision>>;

function refuse(code: string, message: string): Decision {
  return { reason: { code, message } };
}

const required = refuse("evidence_required",
  "Scoring needs matched runtime usage from T3 Code, Claude Code, Codex, Grok CLI or Antigravity, or a server-confirmed provider report. File totals alone do not count.");

const counters = ["inputTokens", "cachedInputTokens", "cacheWriteTokens", "outputTokens", "reasoningTokens"] as const;

function bind(device: Identity, row: SyncDay, turn: RuntimeTurn): TurnClaim {
  const identity = [device.builderId, device.id, row.day, row.provider, row.model, ...counters.map((k) => turn[k])];
  return { hash: turn.hash, day: row.day, claim: createHash("sha256").update(JSON.stringify(identity)).digest("hex") };
}

// A runtime driver cannot submit another provider's price list under its own name.
function supportedModel(row: SyncDay) {
  switch (row.provider) {
    case "claude": return /^claude-[a-z0-9.-]+$/.test(row.model);
    case "codex": return /^(gpt-|o[134](?:-|$))[a-z0-9.-]*$/.test(row.model);
    case "antigravity": return /^gemini-[a-z0-9.-]+$/.test(row.model);
    case "grok": return /^grok-4\.[567](?:-build(?:-fast)?)?$/.test(row.model);
    default: return false;
  }
}

function priced(row: SyncDay, measurement: "runtime" | "provider"): Decision {
  const price = priceUsage(row);
  if (price === null) return refuse("unknown_price", "No standard server price is available for this model.");
  if (price > 1_000_000) return refuse("cost_limit", "Measured usage exceeds the supported daily range.");
  return { row: { ...row, measurement, priceVersion: PRICE_VERSION, costUsd: price } };
}

/**
 * History is an upper bound. Only the sum of distinct observed turns can
 * score. A single observed turn cannot endorse the rest of a day's history.
 * T3 may group many billable inferences in one turn. Check the bounds against
 * the underlying message count, not the smaller number of T3 turns.
 */
function runtime(row: SyncDay, now: Date, repeated: Set<string>): Decision {
  const { turns, receipts, ...history } = row;
  if (!turns?.length || !receipts.length) return required;
  if (row.onlyIfMissing || turns.length > receipts.length) {
    return refuse("incomplete_history", "Runtime usage needs a complete matching message history.");
  }
  const measured: SyncDay = {
    ...history, receipts, inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0,
    outputTokens: 0, reasoningTokens: 0, costUsd: 0,
  };
  const transcript = new Set(receipts);
  const responses = row.provider === "antigravity"
    ? new Set(receipts.map((hash) => createHash("sha256").update("t3-agy-v1:" + hash).digest("hex")))
    : null;
  for (const turn of turns) {
    if (responses && (!responses.has(turn.hash) || turn.cacheWriteTokens !== 0)) {
      return refuse("response_mismatch", "The observed Antigravity response does not match local response metadata.");
    }
    if (repeated.has(turn.hash) || transcript.has(turn.hash)) {
      return refuse("repeated_turn", "A turn identifier must be distinct from every other observation and receipt.");
    }
    if (turn.outputTokens + turn.reasoningTokens === 0 || (row.provider === "claude" && turn.reasoningTokens > 0)) {
      return refuse("invalid_turn", "These counters are inconsistent with a completed runtime turn.");
    }
    for (const key of counters) measured[key] += turn[key];
  }
  const fits = measured.inputTokens <= row.inputTokens &&
    measured.cachedInputTokens <= row.cachedInputTokens &&
    measured.cacheWriteTokens <= row.cacheWriteTokens &&
    measured.outputTokens + measured.reasoningTokens <= row.outputTokens + row.reasoningTokens &&
    (row.reasoningTokens === 0 || (measured.reasoningTokens <= row.reasoningTokens && measured.outputTokens <= row.outputTokens));
  if (!fits || !Number.isSafeInteger(counters.reduce((n, k) => n + measured[k], 0))) {
    return refuse("history_mismatch", "The observed counters exceed the matching history. Resync after collection finishes.");
  }
  const input = measured.inputTokens + measured.cachedInputTokens + measured.cacheWriteTokens;
  // A receipt represents one inference. Allow headroom above long-context models.
  // A Grok receipt is a whole turn, which rereads its context on every response.
  const maxInputPerReceipt = row.provider === "grok" ? 1_000_000_000 : 4_000_000;
  if (input > receipts.length * maxInputPerReceipt ||
      checkPlausibility(usageDayInputFromSyncDay({ ...row, costUsd: 0 }), { now }).trustLevel !== "verified") {
    return refuse("incoherent_history", "The message count cannot support these usage totals.");
  }
  return priced(measured, "runtime");
}

/** Server-only eligibility, before any usage or rollup can be written. */
export async function measureUsage(
  rows: SyncDay[], device: Identity, now: Date, cutoff: string, claimTurns: ClaimTurns,
  match = providerMatcher(device, now),
): Promise<Map<SyncDay, Decision>> {
  const decisions = new Map<SyncDay, Decision>();
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const row of rows) {
    for (const { hash } of row.turns ?? []) {
      if (seen.has(hash)) repeated.add(hash);
      seen.add(hash);
    }
  }

  await Promise.all(rows.map(async (row) => {
    if (row.day < cutoff || row.day > now.toISOString().slice(0, 10)) {
      decisions.set(row, refuse("evidence_window", "Only the last seven UTC days can be reconciled. Existing history is unchanged."));
      return;
    }
    if (!supportedModel(row) || !Number.isSafeInteger(counters.reduce((n, k) => n + row[k], 0))) {
      decisions.set(row, required);
      return;
    }
    const report = await match(row);
    if (report === "confirmed") {
      // The APIs include reasoning in output and don't independently confirm
      // the local split. No client-supplied split can change provider pricing.
      const observed = { ...row, outputTokens: row.outputTokens + row.reasoningTokens, reasoningTokens: 0 };
      delete observed.turns;
      decisions.set(row, priced(observed, "provider"));
    } else if (report === "mismatch") {
      decisions.set(row, refuse("provider_mismatch", "This dedicated key's daily provider report does not yet match. Retry later."));
    } else {
      const result = runtime(row, now, repeated);
      decisions.set(row, report === "unavailable" && result === required
        ? refuse("provider_unavailable", "The provider report is unavailable. Retry later.") : result);
    }
  }));

  const pending = rows.filter((row) => {
    const decision = decisions.get(row)!;
    return "row" in decision && decision.row.measurement === "runtime";
  });
  const claims = pending.flatMap((row) => row.turns!.map((turn) => bind(device, row, turn)));
  if (claims.length) {
    const owned = await claimTurns(claims);
    for (const row of pending) {
      if (row.turns!.some((turn) => !owned.has(turn.hash))) {
        decisions.set(row, refuse("turn_conflict", "One or more turns were already claimed with different details. Sync from the original device. A replacement can count new UTC days."));
      }
    }
  }
  return decisions;
}
