import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { RuntimeTurn, SyncDay } from "@tokenburnmarket/core";
import { measureUsage, type ClaimTurns, type Decision } from "./usage-measurement";
import { providerMatcher } from "./provider-bindings";
import { PRICE_VERSION, priceUsage } from "./usage-pricing";

const now = new Date("2026-12-20T14:00:00Z");
const device = { builderId: "11111111-1111-4111-8111-111111111111", id: "22222222-2222-4222-8222-222222222222" };
const turn: RuntimeTurn = {
  hash: "d".repeat(64), inputTokens: 100, cachedInputTokens: 2000, cacheWriteTokens: 300, outputTokens: 500, reasoningTokens: 0,
};
const day: SyncDay = {
  provider: "claude", model: "claude-opus-5-5", day: "2026-12-19", costUsd: 99,
  inputTokens: 5000, cachedInputTokens: 200000, cacheWriteTokens: 20000, outputTokens: 1000, reasoningTokens: 0,
  receipts: ["a".repeat(64), "b".repeat(64)], turns: [turn],
};
const unbound = async () => "unbound" as const;
const allow: ClaimTurns = async (rows) => new Set(rows.map((row) => row.hash));
async function score(row: SyncDay, claim = allow): Promise<Decision> {
  return (await measureUsage([row], device, now, "2026-12-14", claim, unbound)).get(row)!;
}

describe("runtime measurement", () => {
  it("counts the observed subset and never adds or prices the surrounding history", async () => {
    const original = structuredClone(day);
    for (const costUsd of [0, 0.000001, 50, 999999]) {
      const result = await score({ ...day, costUsd });
      expect(result).toMatchObject({ row: {
        measurement: "runtime", priceVersion: PRICE_VERSION, costUsd: 0.0123,
        inputTokens: 100, cachedInputTokens: 2000, cacheWriteTokens: 300, outputTokens: 500, reasoningTokens: 0,
      } });
      expect(result).not.toHaveProperty("row.turns");
    }
    expect(day).toEqual(original);
  });

  it.each([
    ["no runtime", { turns: undefined }, "evidence_required"],
    ["no transcript", { receipts: [] }, "evidence_required"],
    ["partial collection", { onlyIfMissing: true }, "incomplete_history"],
    ["expired", { day: "2026-12-13" }, "evidence_window"],
    ["future", { day: "2026-12-21" }, "evidence_window"],
    ["unknown price", { model: "claude-unknown" }, "unknown_price"],
    ["provider substitution", { provider: "codex" }, "evidence_required"],
    ["unsupported source", { provider: "cursor" }, "evidence_required"],
    ["same turn twice", { turns: [turn, turn] }, "repeated_turn"],
    ["receipt re-labelled as turn", { turns: [{ ...turn, hash: day.receipts[0] }] }, "repeated_turn"],
    ["unsupported split", { turns: [{ ...turn, reasoningTokens: 3 }] }, "invalid_turn"],
    ["no completion", { turns: [{ ...turn, outputTokens: 0 }] }, "invalid_turn"],
    ["input overage", { inputTokens: 99 }, "history_mismatch"],
    ["cache read overage", { cachedInputTokens: 1999 }, "history_mismatch"],
    ["cache creation overage", { cacheWriteTokens: 299 }, "history_mismatch"],
    ["output overage", { outputTokens: 499 }, "history_mismatch"],
    ["unsafe sum", { inputTokens: Number.MAX_SAFE_INTEGER }, "evidence_required"],
    ["implausible history", { outputTokens: 500000 }, "incoherent_history"],
    ["implausible context", { inputTokens: 9e6, turns: [{ ...turn, inputTokens: 9e6 }] }, "incoherent_history"],
  ] as const)("refuses %s without claiming anything", async (_label, overrides, code) => {
    const claim = vi.fn(allow);
    expect(await score({ ...day, ...overrides } as SyncDay, claim)).toMatchObject({ reason: { code } });
    expect(claim).not.toHaveBeenCalled();
  });

  it("rejects both rows sharing a turn, while admitting unrelated usage", async () => {
    const rows = [day, { ...day, day: "2026-12-18" },
      { ...day, day: "2026-12-14", turns: [{ ...turn, hash: "e".repeat(64) }] }];
    const decisions = await measureUsage(rows, device, now, "2026-12-14", allow, unbound);
    expect(decisions.get(rows[0]!)).toMatchObject({ reason: { code: "repeated_turn" } });
    expect(decisions.get(rows[1]!)).toMatchObject({ reason: { code: "repeated_turn" } });
    expect(decisions.get(rows[2]!)).toHaveProperty("row");
  });

  it("binds resends to the same counters, builder, device, calendar day and model", async () => {
    const claims = new Map<string, string>();
    const own: ClaimTurns = async (rows) => {
      for (const row of rows) if (!claims.has(row.hash)) claims.set(row.hash, row.claim);
      return new Set(rows.filter((r) => claims.get(r.hash) === r.claim).map((r) => r.hash));
    };
    expect(await score(day, own)).toHaveProperty("row");
    expect(await score({ ...day, costUsd: 5 }, own)).toHaveProperty("row");
    for (const row of [
      { ...day, day: "2026-12-18" }, { ...day, model: "claude-sonnet-5-5" },
      { ...day, turns: [{ ...turn, inputTokens: 101 }] },
    ]) {
      expect(await score(row, own)).toMatchObject({ reason: { code: "turn_conflict" } });
    }
    for (const other of [{ ...device, id: "other" }, { ...device, builderId: "other" }]) {
      expect((await measureUsage([day], other, now, "2026-12-14", own, unbound)).get(day))
        .toMatchObject({ reason: { code: "turn_conflict" } });
    }
  });

  it("handles inclusive Codex output without pricing reasoning twice", async () => {
    const codex = { ...day, provider: "codex", model: "gpt-6.3-astra",
      turns: [{ ...turn, reasoningTokens: 150 }] };
    expect(await score(codex)).toMatchObject({ row: { reasoningTokens: 150, outputTokens: 500 } });
    expect(await score({ ...codex, reasoningTokens: 149 })).toMatchObject({ reason: { code: "history_mismatch" } });
    expect(await score({ ...codex, outputTokens: 649 })).toMatchObject({ reason: { code: "history_mismatch" } });
  });

  it("scores Grok turns for the priced Grok models only", async () => {
    const grok = { ...day, provider: "grok", model: "grok-4.7-build", turns: [{ ...turn, cacheWriteTokens: 0 }] };
    expect(await score(grok)).toHaveProperty("row.measurement", "runtime");
    for (const model of ["grok-4.7-mega", "grok-9", "gpt-6.3-astra", "claude-opus-5-5"]) {
      expect(await score({ ...grok, model })).toMatchObject({ reason: { code: "evidence_required" } });
    }
  });

  it("accepts a long Grok turn, whose one receipt covers many responses", async () => {
    // 60 responses that each reread a 150,000 token context.
    const usage = { inputTokens: 100_000, cachedInputTokens: 9_000_000, cacheWriteTokens: 0, outputTokens: 30_000, reasoningTokens: 0 };
    const grok = { ...day, ...usage, provider: "grok", model: "grok-4.7-build",
      receipts: ["a".repeat(64)], turns: [{ hash: turn.hash, ...usage }] };
    expect(await score(grok)).toHaveProperty("row.measurement", "runtime");
    const absurd = { ...usage, cachedInputTokens: 2_000_000_000 };
    expect(await score({ ...grok, ...absurd, turns: [{ hash: turn.hash, ...absurd }] })).toMatchObject({ reason: { code: "incoherent_history" } });
  });

  it("requires the Antigravity response identity that was matched locally", async () => {
    const hash = createHash("sha256").update("t3-agy-v1:" + day.receipts[0]).digest("hex");
    const agy = { ...day, provider: "antigravity", model: "gemini-4-neon", cacheWriteTokens: 0,
      turns: [{ ...turn, cacheWriteTokens: 0, hash }] };
    expect(await score(agy)).toHaveProperty("row");
    expect(await score({ ...agy, receipts: [day.receipts[1]!] })).toMatchObject({ reason: { code: "response_mismatch" } });
  });
});

describe("independent provider reports", () => {
  const binding = { deviceId: device.id, builderId: device.builderId, apiKeyId: "key_abc", provider: "anthropic", fromDay: "2026-12-14" };
  const env = { TBM_ANTHROPIC_ADMIN_KEY: "test", TBM_PROVIDER_BINDINGS: JSON.stringify([binding]) };
  const totals = { inputTokens: day.inputTokens, cachedInputTokens: day.cachedInputTokens,
    cacheWriteTokens: day.cacheWriteTokens, outputTokens: day.outputTokens };
  const read = async () => new Map([[day.model, totals]]);

  it("confirms exact key-bound totals, with or without a local stream, and shares one fetch per UTC day", async () => {
    const report = vi.fn(read);
    const match = providerMatcher(device, now, env, report);
    const claim = vi.fn(allow);
    const row = { ...day, receipts: [], turns: undefined };
    const result = await measureUsage([row], device, now, "2026-12-14", claim, match);
    expect(result.get(row)).toMatchObject({ row: { measurement: "provider", costUsd: priceUsage(row) } });
    expect(await match({ ...day, model: "claude-sonnet-5-5" })).toBe("mismatch");
    expect(report).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith({ provider: "anthropic", apiKeyId: "key_abc", adminKey: "test", day: row.day });
    expect(claim).not.toHaveBeenCalled();
  });

  it("makes no requests for another device, the open day, pre-binding usage, or missing credentials", async () => {
    const report = vi.fn(read);
    expect(await providerMatcher({ ...device, id: "other" }, now, env, report)(day)).toBe("unbound");
    const match = providerMatcher(device, now, env, report);
    expect(await match({ ...day, day: "2026-12-20" })).toBe("unbound");
    expect(await match({ ...day, day: "2026-12-13" })).toBe("unbound");
    expect(await match({ ...day, provider: "codex" })).toBe("unbound");
    expect(await providerMatcher(device, now, { ...env, TBM_ANTHROPIC_ADMIN_KEY: "" }, report)(day)).toBe("unavailable");
    expect(report).not.toHaveBeenCalled();
  });

  it("refuses ambiguous bindings, credentials from clients and customer-supplied endpoints", async () => {
    const report = vi.fn(read);
    for (const value of [
      "malformed", JSON.stringify([{ ...binding, url: "https://example.test/" }]),
      JSON.stringify([{ ...binding, adminKey: "no" }]),
    ]) {
      const match = providerMatcher(device, now, { ...env, TBM_PROVIDER_BINDINGS: value }, report);
      expect(await match(day)).toBe("unbound");
    }
    for (const value of [
      JSON.stringify([binding, binding]),
      JSON.stringify([binding, { ...binding, deviceId: device.builderId }]),
      JSON.stringify([{ ...binding, builderId: device.id }]),
    ]) {
      const match = providerMatcher(device, now, { ...env, TBM_PROVIDER_BINDINGS: value }, report);
      expect(await match(day)).toBe("unavailable");
    }
    expect(report).not.toHaveBeenCalled();
  });

  it("a mismatched report cannot promote a row, and a failed fetch cannot prove cheating", async () => {
    const mismatch = { ...day, inputTokens: day.inputTokens + 1 };
    const confirmations = providerMatcher(device, now, env, read);
    const result = await measureUsage([mismatch], device, now, "2026-12-14", allow, confirmations);
    expect(result.get(mismatch)).toMatchObject({ reason: { code: "provider_mismatch" } });
    const unavailable = providerMatcher(device, now, env, async () => { throw new Error("sensitive"); });
    const local = { ...day, turns: undefined };
    const decisions = await measureUsage([day, local], device, now, "2026-12-14", allow, unavailable);
    expect(decisions.get(local)).toMatchObject({ reason: { code: "provider_unavailable" } });
    expect(decisions.get(day)).toMatchObject({ row: { measurement: "runtime" } });
    expect(JSON.stringify([...decisions.values()])).not.toContain("sensitive");
  });

  it("normalizes the provider's inclusive output before pricing", async () => {
    const row = { ...day, provider: "codex", model: "gpt-6.3-astra", outputTokens: 800, reasoningTokens: 200 };
    const match = providerMatcher(device, now, {
      TBM_OPENAI_ADMIN_KEY: "test",
      TBM_PROVIDER_BINDINGS: JSON.stringify([{ ...binding, provider: "openai" }]),
    }, async () => new Map([[row.model, totals]]));
    const decisions = await measureUsage([row], device, now, "2026-12-14", allow, match);
    expect(decisions.get(row)).toMatchObject({ row: { measurement: "provider", outputTokens: 1000, reasoningTokens: 0 } });
  });
});
