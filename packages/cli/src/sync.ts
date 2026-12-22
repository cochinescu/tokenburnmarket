/*
  `tokenburnmarket sync`: read this machine's Usage, sign it, upload it.

  Upload aggregate history, observed counters and hashed identifiers only.
  No prompts, raw session IDs, file names or project paths.
*/
import { homedir } from "node:os";
import { dirname } from "node:path";
import {
  checkPlausibility,
  createSignedSync,
  inSyncWindow,
  MAX_RUNTIME_TURNS,
  MAX_SYNC_DAYS,
  SYNC_PAYLOAD_VERSION,
  receiptCutoffDay,
  nextSyncSlot,
  SYNC_JITTER_MS,
  SYNC_TRIGGER_HEADER,
  syncSlotStart,
  SyncDaySchema,
  SyncPayloadSchema,
} from "@tokenburnmarket/core";
import type { SyncDay, SyncPayload, SyncTrigger, TrustLevel } from "@tokenburnmarket/core";
import { antigravityCalls } from "./antigravity.js";
import { readUsageAggregates } from "./ccusage.js";
import { buildSyncDays, windowStart } from "./collect.js";
import { currentConfigPath, readConfig, writeConfig } from "./config.js";
import { fullerTurns, largestFirst, readLiveTurns, type TranscriptCall } from "./live-usage.js";
import { readReceiptStreams, receiptKey } from "./receipts.js";
import { acquireSyncLock } from "./sync-lock.js";
import { usageEnvironment } from "./usage-environment.js";
import { readT3Turns } from "./t3-turns.js";
import { readMachineUsage, type MachineUsage } from "./machine-usage.js";

/** One row of the server's answer, or of the local preview a dry run prints. */
interface DayOutcome {
  costUsd?: number;
  measurement?: "legacy" | "runtime" | "provider" | "file only";
  day: string;
  provider: string;
  model: string;
  trustLevel: TrustLevel;
  reasons: { code: string; message: string }[];
}

interface SyncResponse {
  days: DayOutcome[];
  nextWatermark: string | null;
}

export interface SyncOptions {
  configPath?: string;
  signal?: AbortSignal;
  /** `--since N`: collect the last N days instead of the days since the watermark. */
  sinceDays?: number;
  /** `--all`: collect every day on this machine. */
  all?: boolean;
  dryRun?: boolean;
  /**
   * A sync nobody asked for, from the MCP server or the daemon. It only runs
   * inside a Sync Slot window and once per slot (ADR 0005): the server refuses
   * automatic syncs outside the windows, and several agents waking at the same
   * slot should not read the same transcripts twice.
   */
  scheduled?: boolean;
  /** The total line only, no per-day table. For when the sync is a step in something else. */
  brief?: boolean;
  /** Page boundary in JSON bytes. Tests lower it; nothing else should. */
  maxPayloadBytes?: number;
  log?: (line: string) => void;
  now?: () => Date;
  env?: NodeJS.ProcessEnv;
  home?: string;
  /** Injected in tests. Defaults spawn ccusage and talk to the real server. */
  readUsage?: typeof readUsageAggregates;
  readTurns?: typeof readT3Turns;
  collectUsage?: typeof readMachineUsage;
  fetch?: typeof fetch;
}

/*
  The server runs on Vercel, which refuses a function request body over 4.5 MB.
  A first sync from a machine with years of transcripts is many times that, so
  the days go up in pages, oldest first, each under this budget. Oldest first
  so a refused page leaves the saved watermark before the days it held.
*/
export const MAX_PAYLOAD_BYTES = 3_500_000;

/**
 * Rows cut into pages that stay under both the transport budget and the API's
 * row limit. Rows remain in ascending day order, so advancing the watermark
 * after one page never makes a later page stale.
 */
export function pageDays(
  days: readonly SyncDay[],
  maxBytes: number,
  maxRows = MAX_SYNC_DAYS,
): SyncDay[][] {
  const pages: SyncDay[][] = [];
  let page: SyncDay[] = [];
  let bytes = 0;
  for (const day of days) {
    const size = Buffer.byteLength(JSON.stringify(day)) + 1;
    if (page.length > 0 && (bytes + size > maxBytes || page.length >= maxRows)) {
      pages.push(page);
      page = [];
      bytes = 0;
    }
    page.push(day);
    bytes += size;
  }
  if (page.length > 0) pages.push(page);
  return pages;
}

/** "2 minutes ago", for the one line a skipped sync prints. */
function agoLine(then: number, now: number): string {
  const minutes = Math.max(0, Math.round((now - then) / 60_000));
  if (minutes < 1) return "under a minute ago";
  return minutes === 1 ? "a minute ago" : `${minutes} minutes ago`;
}

const money = (usd: number) =>
  `$${usd.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

function outcomeCost(row: DayOutcome, costs: Map<string, number>) {
  if (row.trustLevel === "quarantined") return 0;
  return row.costUsd ?? costs.get(receiptKey(row.day, row.provider, row.model)) ?? 0;
}

/** A dense, aligned table. Numbers are right aligned; nothing is truncated silently. */
export function formatSummary(rows: readonly DayOutcome[], costs: Map<string, number>): string[] {
  const header = ["day", "provider", "model", "cost", "evidence"];
  const body = rows.map((row) => [
    row.day,
    row.provider,
    row.model,
    money(outcomeCost(row, costs)),
    row.trustLevel === "quarantined" ? "not counted" : row.measurement ?? row.trustLevel,
  ]);
  const widths = header.map((_, column) =>
    Math.max(header[column]!.length, ...body.map((cells) => cells[column]!.length)),
  );
  const line = (cells: string[]) =>
    cells
      .map((cell, column) => (column === 3 ? cell.padStart(widths[column]!) : cell.padEnd(widths[column]!)))
      .join("  ")
      .trimEnd();

  return [line(header), ...body.map(line)];
}

/**
 * What the checks say about each row, computed locally so `--dry-run` is worth
 * running. The server also matches rows against what it already has.
 */
function preview(days: readonly SyncDay[], now: Date): DayOutcome[] {
  return days.map((day) => {
    const result = checkPlausibility(
      {
        day: day.day,
        provider: day.provider,
        model: day.model,
        inputTokens: day.inputTokens,
        cachedInputTokens: day.cachedInputTokens,
        cacheWriteTokens: day.cacheWriteTokens,
        outputTokens: day.outputTokens,
        reasoningTokens: day.reasoningTokens,
        costUsd: day.costUsd,
        receiptCount: day.receipts.length,
      },
      { now },
    );
    return {
      day: day.day,
      provider: day.provider,
      model: day.model,
      trustLevel: result.trustLevel,
      measurement: day.turns?.length ? "runtime" : "file only",
      reasons: result.reasons,
    };
  });
}

/** A page the server answered with an error, kept with its status. */
class SyncRefused extends Error {
  constructor(
    readonly status: number,
    detail: string,
  ) {
    super(`Sync was refused with ${status}. ${detail.slice(0, 200)}`.trim());
  }
}

/** Refusals about the device or the clock, which every later page would get too. */
const REFUSALS_FOR_EVERY_PAGE = new Set([401, 403, 426, 429]);

async function upload(
  serverUrl: string,
  deviceToken: string,
  payload: SyncPayload,
  privateKey: string,
  trigger: SyncTrigger,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<SyncResponse> {
  const signed = await createSignedSync(privateKey, payload);
  const response = await fetchImpl(`${serverUrl}/api/sync`, {
    method: "POST",
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(60_000)]) : AbortSignal.timeout(60_000),
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${deviceToken}`,
      [SYNC_TRIGGER_HEADER]: trigger,
    },
    body: JSON.stringify(signed),
  });
  if (!response.ok) {
    throw new SyncRefused(response.status, await response.text().catch(() => ""));
  }
  return (await response.json()) as SyncResponse;
}

/**
 * How long a Collector waits for its next automatic sync: to the next slot
 * boundary, plus a random spread inside the window so a slot is not one spike.
 */
export function msUntilScheduledSync(now: Date, random: () => number = Math.random): number {
  return nextSyncSlot(now).getTime() - now.getTime() + Math.floor(random() * SYNC_JITTER_MS);
}

export async function sync(options: SyncOptions = {}): Promise<number> {
  const configPath = options.configPath ?? currentConfigPath();
  const lock = acquireSyncLock(`${configPath}.sync-lock`);
  if (!lock) {
    (options.log ?? console.log)("Another usage sync is already running. Skipping this sync.");
    return 0;
  }
  try {
    options.signal?.throwIfAborted();
    return await syncLocked({ ...options, configPath });
  } finally {
    lock.release();
  }
}

async function syncLocked(options: SyncOptions): Promise<number> {
  const log = options.log ?? ((line: string) => console.log(line));
  const now = (options.now ?? (() => new Date()))();
  const home = options.home ?? homedir();
  const env = usageEnvironment(options.env ?? process.env, home);
  const configPath = options.configPath ?? currentConfigPath();
  const fetchImpl = options.fetch ?? fetch;

  const config = readConfig(configPath);
  if (!config) {
    log("Not connected. Run: tokenburnmarket connect");
    return 1;
  }

  if (options.scheduled && !options.dryRun) {
    if (!inSyncWindow(now)) {
      log(`Outside a sync slot. The next one is ${nextSyncSlot(now).toISOString().slice(11, 16)} UTC.`);
      return 0;
    }
    const last = config.lastSyncedAt ? Date.parse(config.lastSyncedAt) : Number.NaN;
    if (Number.isFinite(last) && last >= syncSlotStart(now).getTime()) {
      log(`Synced ${agoLine(last, now.getTime())}. Nothing to do yet.`);
      return 0;
    }
  }

  const requested = windowStart({
    now,
    watermarkDay: config.lastSyncedDay,
    sinceDays: options.sinceDays,
    all: options.all,
  });
  const cutoff = receiptCutoffDay(now);
  // A wide dry run can still inspect historical estimates. Never upload
  // identifiers older than the server's replay-protection window.
  const start = options.dryRun ? requested : requested && requested > cutoff ? requested : cutoff;

  log(
    start
      ? `Reading usage since ${start}.`
      : "Reading all usage on this machine. This takes a moment the first time.",
  );
  if (options.all || (requested && requested < cutoff)) {
    log(`Only usage since ${cutoff} UTC is eligible for new scoring. Earlier history is preserved.`);
  }
  const calls: TranscriptCall[] = [];
  const onCall = (call: TranscriptCall) => void calls.push(call);
  const sourceOptions = { since: start, env, home, signal: options.signal, warn: log, onCall };
  const collected = options.readUsage ? await options.readUsage(sourceOptions) : null;
  options.signal?.throwIfAborted();
  const { aggregates, receipts, antigravity }: MachineUsage = collected !== null
    ? { aggregates: collected, receipts: readReceiptStreams(env, home, start, { onCall }) }
    : await (options.collectUsage ?? readMachineUsage)(sourceOptions);
  options.signal?.throwIfAborted();
  const observations = (options.readTurns ?? readT3Turns)({ ...sourceOptions, now, antigravity });
  if (antigravity) calls.push(...antigravityCalls(antigravity));
  const live = readLiveTurns(dirname(configPath), calls, now);
  for (const [provider, name] of [["claude", "Claude Code"], ["codex", "Codex"],
    ["grok", "Grok CLI"], ["antigravity", "Antigravity"]] as const) {
    const observed = [...observations.keys(), ...live.keys()].some((key) => key.split(" ")[1] === provider);
    if (!observed && calls.some((call) => call.provider === provider)) {
      log(`No ${name} usage was recorded live, so none of it can score. Run tokenburnmarket status, and see "Score agents used outside T3 Code" in the README.`);
    }
  }
  options.signal?.throwIfAborted();
  // A row the server would refuse is left out with a note, so one bad estimate
  // cannot hold back every other day.
  const days: SyncDay[] = [];
  const skipped: string[] = [];
  for (const day of buildSyncDays(aggregates, receipts, { now, start })) {
    const key = receiptKey(day.day, day.provider, day.model);
    const turns = fullerTurns(observations.get(key), live.get(key));
    if (turns?.length && day.receipts.length && !day.onlyIfMissing) {
      // Preserve whole turns, even on a day near the per-request byte limit.
      // Keep every transcript receipt: a partial stream would change dedupe.
      const budget = MAX_PAYLOAD_BYTES - Buffer.byteLength(JSON.stringify(day)) - 512;
      let used = 0;
      const fitting = [];
      for (const turn of largestFirst(turns)) {
        used += Buffer.byteLength(JSON.stringify(turn)) + 1;
        if (used > budget || fitting.length === MAX_RUNTIME_TURNS) break;
        fitting.push(turn);
      }
      if (fitting.length) day.turns = fitting;
      if (fitting.length < turns.length) {
        log(`${day.day} ${day.provider} ${day.model} exceeds the upload limit. Sending ${fitting.length} of ${turns.length} runtime records.`);
      }
    }
    const parsed = SyncDaySchema.safeParse(day);
    if (parsed.success) days.push(day);
    else skipped.push(`${day.day} ${day.provider} ${day.model}: ${parsed.error.issues[0]?.message ?? "invalid"}`);
  }
  if (skipped.length > 0) {
    log(`Skipping ${skipped.length === 1 ? "1 row" : `${skipped.length} rows`} the server would refuse:`);
    for (const line of skipped.slice(0, 5)) log(`  ${line}`);
    if (skipped.length > 5) log(`  and ${skipped.length - 5} more`);
  }

  if (days.length === 0) {
    log("Nothing to sync.");
    return 0;
  }

  // Budget less the envelope around the days, which is small and fixed.
  const envelope = Buffer.byteLength(JSON.stringify({
    payload: { version: SYNC_PAYLOAD_VERSION, deviceId: config.deviceId, sentAt: now.toISOString(), days: [] },
    signature: "x".repeat(88),
  }));
  const pages = pageDays(days, (options.maxPayloadBytes ?? MAX_PAYLOAD_BYTES) - envelope);

  const payloads: SyncPayload[] = [];
  for (const pageDaysList of pages) {
    // sentAt is stamped again just before each upload; this one only lets the
    // schema check run before anything goes up.
    const payload: SyncPayload = {
      version: SYNC_PAYLOAD_VERSION,
      deviceId: config.deviceId,
      sentAt: (options.now ?? (() => new Date()))().toISOString(),
      days: pageDaysList,
    };
    const parsed = SyncPayloadSchema.safeParse(payload);
    if (!parsed.success) {
      // A payload this Collector cannot even describe would be rejected anyway,
      // and the local message says which field went wrong.
      log("This machine produced usage the server would reject:");
      for (const issue of parsed.error.issues.slice(0, 5)) {
        log(`  ${issue.path.join(".")}: ${issue.message}`);
      }
      return 1;
    }
    payloads.push(parsed.data);
  }

  const costs = new Map(days.map((day) => [`${day.day} ${day.provider} ${day.model}`, day.costUsd]));
  const receiptTotal = days.reduce((sum, day) => sum + day.receipts.length, 0);

  const runtimeCount = days.reduce((sum, day) => sum + (day.turns?.length ?? 0), 0);
  log(`${runtimeCount} runtime records. Scoring requires matched runtime usage or a direct provider report.`);
  if (options.dryRun) {
    log("Local estimates only. The server checks evidence, prices each model and excludes unsupported rows.");
    for (const line of formatSummary(preview(days, now), costs)) {
      log(line);
    }
    log("");
    log(`${days.length} rows, ${receiptTotal} receipts. Nothing was uploaded.`);
    return 0;
  }

  if (payloads.length > 1) log(`Uploading in ${payloads.length} parts.`);

  // Each page is its own Sync as far as the server is concerned, and the
  // watermark is saved after every one. A page the server refuses is reported,
  // and the later pages still go up, so one bad page cannot keep today off the
  // board. The watermark then stays before the refused days, so the next sync
  // sends them again. A refusal about the device itself stops the run instead.
  const outcomes: DayOutcome[] = [];
  const refused: string[] = [];
  let watermark = config.lastSyncedDay ?? null;
  for (const payload of payloads) {
    options.signal?.throwIfAborted();
    let result: SyncResponse;
    try {
      result = await upload(
        config.serverUrl,
        config.deviceToken,
        // The server checks clock skew on every page, and a long upload can
        // outlive the window a timestamp taken before the first page would get.
        { ...payload, sentAt: (options.now ?? (() => new Date()))().toISOString() },
        config.privateKey,
        options.scheduled ? "scheduled" : "manual",
        fetchImpl,
        options.signal,
      );
    } catch (error) {
      if (!(error instanceof SyncRefused) || REFUSALS_FOR_EVERY_PAGE.has(error.status)) throw error;
      refused.push(`${payload.days[0]!.day} to ${payload.days.at(-1)!.day}: ${error.message}`);
      continue;
    }
    outcomes.push(...result.days);
    if (refused.length === 0) watermark = result.nextWatermark ?? watermark;
    writeConfig({ ...config, lastSyncedDay: watermark, lastSyncedAt: now.toISOString() }, configPath);
  }

  if (!options.brief) {
    log("");
    for (const line of formatSummary(outcomes, costs)) log(line);
  }

  const quarantined = outcomes.filter((day) => day.trustLevel === "quarantined");
  if (quarantined.length > 0) {
    log("");
    log("Not counted:");
    for (const day of quarantined) {
      for (const reason of day.reasons) log(`  ${day.day} ${day.provider}  ${reason.message}`);
    }
  }

  const total = outcomes.reduce((sum, day) => sum + outcomeCost(day, costs), 0);
  if (!options.brief) log("");
  log(`${outcomes.length} rows, ${money(total)}, ${receiptTotal} receipts. @${config.handle}`);

  if (refused.length > 0) {
    log("");
    log(`The server refused ${refused.length === 1 ? "1 part" : `${refused.length} parts`}. Run the same command again to retry:`);
    for (const line of refused) log(`  ${line}`);
    return 1;
  }
  return 0;
}
