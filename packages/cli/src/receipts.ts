/*
  Receipt Streams (ADR 0003): the hashes of per-message identifiers behind a
  day's Usage. Never content, never anything reversible into a prompt.

  Claude Code writes one JSONL per session under `projects/`; every assistant
  message carries `message.id` and `requestId`, and the pair identifies one call
  to the API. Codex writes rollout files under `sessions/` and `archived_sessions/`,
  compressing older ones to `.jsonl.zst`; each `token_count` event is one billed
  turn, identified by its session, its position in that session and its timestamp.

  Grok writes an ACP update stream per session as `sessions/<cwd>/<id>/updates.jsonl`;
  a `turn_completed` update is one billed turn and carries both its `prompt_id`
  and the model it billed to.

  Two machines reading the same transcripts produce the same hashes, which is
  the whole point: the server can then tell one day of work from two.
*/
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import * as zlib from "node:zlib";
import { codexCounters, liveCounters, type TranscriptCall } from "./live-usage.js";
import { expandUsagePath, usageEnvironment, usageRoots } from "./usage-environment.js";

/** Streams keyed by (day, provider, model). Values are unique hashes. */
export type ReceiptIndex = Map<string, Set<string>>;

export function receiptKey(day: string, provider: string, model: string): string {
  return `${day} ${provider} ${model}`;
}

function add(index: ReceiptIndex, day: string, provider: string, model: string, hash: string): void {
  const key = receiptKey(day, provider, model);
  const existing = index.get(key);
  if (existing) existing.add(hash);
  else index.set(key, new Set([hash]));
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** UTC calendar day of an ISO timestamp, or null when it is not a timestamp. */
function utcDay(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return null;
  return new Date(ms).toISOString().slice(0, 10);
}

const DAY_KEY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * UTC calendar day of an epoch-second timestamp, or null when it is not one.
 *
 * Grok's stream stamps events with whole seconds rather than the ISO strings
 * Claude Code and Codex write, so `utcDay` cannot read it.
 *
 * A year outside 0000-9999 stringifies in extended ISO form (`+033658-09-27`),
 * whose first ten characters are not a day. Checking the shape rather than a
 * numeric range rejects that without dating the code, and it catches a
 * millisecond stamp too: those land far enough in the future to fail here
 * instead of being filed on a day no Usage row will ever match.
 */
function utcDayFromSeconds(value: unknown): string | null {
  if (typeof value !== "number" || !Number.isInteger(value)) return null;
  return utcDayFromMilliseconds(value * 1000);
}

function utcDayFromMilliseconds(value: number): string | null {
  const day = new Date(value);
  if (Number.isNaN(day.getTime())) return null;
  const key = day.toISOString().slice(0, 10);
  return DAY_KEY.test(key) ? key : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Every `.jsonl` under `dir`, compressed or not, skipping files untouched since
 * `sinceDay`.
 *
 * The mtime filter is what makes a Sync cheap: a year of transcripts is
 * gigabytes, and a file last written before the window cannot hold a day inside
 * it. One day of slack absorbs clock skew and timezone edges.
 */
function transcriptFiles(dir: string, sinceDay?: string): string[] {
  let entries: { name: string; parentPath: string; isFile: () => boolean }[];
  try {
    entries = readdirSync(dir, { recursive: true, withFileTypes: true });
  } catch {
    return [];
  }

  const floor = sinceDay ? Date.parse(`${sinceDay}T00:00:00.000Z`) - 86_400_000 : undefined;
  const files: string[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !(entry.name.endsWith(".jsonl") || entry.name.endsWith(".jsonl.zst"))) {
      continue;
    }
    const path = join(entry.parentPath, entry.name);
    if (floor !== undefined) {
      try {
        if (statSync(path).mtimeMs < floor) continue;
      } catch {
        continue;
      }
    }
    files.push(path);
  }
  return files.sort();
}

/*
  Codex compresses rollouts older than about a week to `.jsonl.zst`. Node can
  read them from 22.15 on, so the CLI requires 22.15. npm only warns about the
  engine, so on an older Node they read as empty, and those days stay Reported
  instead of failing the Sync.
*/
const zstdDecompressSync = (zlib as { zstdDecompressSync?: (buffer: Buffer) => Buffer })
  .zstdDecompressSync;

function readLines(path: string): string[] {
  try {
    if (!path.endsWith(".zst")) return readFileSync(path, "utf8").split("\n");
    if (!zstdDecompressSync) return [];
    return zstdDecompressSync(readFileSync(path)).toString("utf8").split("\n");
  } catch {
    return [];
  }
}

/** Config roots for Claude Code. CLAUDE_CONFIG_DIR wins and may list several, comma separated. */
export function claudeRoots(env: NodeJS.ProcessEnv, home: string): string[] {
  return usageRoots(env.CLAUDE_CONFIG_DIR, home, [join(home, ".claude"), join(home, ".config", "claude")]);
}

/** Match ccusage's comma-separated CODEX_HOME roots. */
export function codexRoots(env: NodeJS.ProcessEnv, home: string): string[] {
  return usageRoots(env.CODEX_HOME, home, [join(home, ".codex")]);
}

/** Config root for Grok. GROK_HOME wins, as the Grok CLI itself defines it. */
export function grokRoots(env: NodeJS.ProcessEnv, home: string): string[] {
  const configured = env.GROK_HOME?.trim();
  return configured ? [expandUsagePath(configured, home)] : [join(home, ".grok")];
}

/**
 * The usage shape ccusage 20 requires before it counts a Claude Code line. The
 * cache counts may be absent, but a `null` or a string makes ccusage skip the line.
 */
function countedByCcusage(usage: unknown): boolean {
  const optionalCount = (value: unknown) => value === undefined || typeof value === "number";
  return isRecord(usage) && typeof usage.input_tokens === "number" && typeof usage.output_tokens === "number" &&
    optionalCount(usage.cache_creation_input_tokens) && optionalCount(usage.cache_read_input_tokens);
}

/**
 * Claude Code: sha256(`message.id:requestId`) per assistant message.
 *
 * Claude Code copies `requestId` from the `request-id` response header. A proxy
 * in front of the API, such as CLIProxyAPI behind `ANTHROPIC_BASE_URL`, does not
 * send that header, so every message has `requestId: null`. `message.id` is still
 * the upstream response id (`msg_…`, `chatcmpl-…`, a Gemini response id), so the
 * receipt falls back to it, in its own hash shape. Both identifiers come from the
 * same local file, so the fallback is no easier to fake than the pair. It needs
 * numeric `usage.input_tokens` and `usage.output_tokens`, because ccusage skips a
 * line without them, and a receipt must not stand for a line ccusage skipped.
 *
 * Resumed and compacted sessions repeat messages across files, so the same hash
 * arriving twice is expected and the set collapses it.
 */
export function readClaudeStreams(
  roots: readonly string[],
  sinceDay?: string,
  onCall?: (call: TranscriptCall) => void,
): ReceiptIndex {
  const index: ReceiptIndex = new Map();

  for (const root of roots) {
    for (const file of transcriptFiles(join(root, "projects"), sinceDay)) {
      for (const line of readLines(file)) {
        if (line.length === 0 || !line.includes('"assistant"')) continue;

        let entry: unknown;
        try {
          entry = JSON.parse(line);
        } catch {
          continue; // A half-written last line is normal while an agent is running.
        }
        if (!isRecord(entry) || entry.type !== "assistant" || !isRecord(entry.message)) continue;

        const messageId = entry.message.id;
        const requestId = entry.requestId;
        if (typeof messageId !== "string" || !messageId) continue;
        const proxied = typeof requestId !== "string" || !requestId;
        if (proxied && !countedByCcusage(entry.message.usage)) continue;

        const day = utcDay(entry.timestamp);
        const model = typeof entry.message.model === "string" ? entry.message.model : "";
        if (!day || !model) continue;
        if (sinceDay && day < sinceDay) continue;

        const hash = proxied
          ? sha256(JSON.stringify(["claude-message", messageId]))
          : sha256(`${messageId}:${requestId}`);
        add(index, day, "claude", model, hash);

        if (!onCall || !isRecord(entry.message.usage)) continue;
        const usage = entry.message.usage;
        const counters = liveCounters(usage.input_tokens, usage.cache_read_input_tokens,
          usage.cache_creation_input_tokens, usage.output_tokens);
        if (counters) onCall({ provider: "claude", day, at: Date.parse(entry.timestamp as string),
          model, nativeModel: model, source: proxied ? "" : requestId, id: proxied ? messageId : requestId, counters });
      }
    }
  }

  return index;
}

/** ccusage identifies sessions by rollout basename without the archive extension. */
export function codexSessionFile(path: string): string {
  return basename(path).replace(/\.jsonl(?:\.zst)?$/, "");
}

/**
 * Codex Desktop's auto-review subagent writes only the alias `codex-auto-review`,
 * but ccusage prices the session under the real model. A Receipt only counts if
 * it lands on the key its Usage row was filed under. The one-model rule avoids
 * guessing when a session switched models.
 */
export function pricedModel(rolloutModel: string, priced?: readonly string[]): string {
  return priced?.length === 1 && !priced.includes(rolloutModel) ? priced[0]! : rolloutModel;
}

/**
 * Codex: sha256(`session_id:ordinal:timestamp`) per `token_count` event.
 *
 * The ordinal is the event's position in its session file, counted from zero.
 * Rollout files are append only, so the same event keeps the same ordinal on
 * every run and on every machine that reads the file.
 */
export function readCodexStreams(
  roots: readonly string[],
  sinceDay?: string,
  options: {
    sessionModels?: ReadonlyMap<string, readonly string[]>;
    onCall?: (call: TranscriptCall) => void;
  } = {},
): ReceiptIndex {
  const index: ReceiptIndex = new Map();

  for (const root of roots) {
    // Archived rollouts keep their session ids, so a session found in both
    // folders hashes the same and the set collapses it.
    const files = [
      ...transcriptFiles(join(root, "sessions"), sinceDay),
      ...transcriptFiles(join(root, "archived_sessions"), sinceDay),
    ];
    for (const file of files) {
      const priced = options.sessionModels?.get(codexSessionFile(file));
      let sessionId = "";
      let model = "";
      let ordinal = 0;
      const compactions = new Set<string>();
      const requests = new Map<string, { day: string; model: string; sessionId: string }>();

      for (const line of readLines(file)) {
        if (line.length === 0) continue;
        let entry: unknown;
        try {
          entry = JSON.parse(line);
        } catch {
          continue;
        }
        if (!isRecord(entry) || !isRecord(entry.payload)) continue;
        const payload = entry.payload;

        if (entry.type === "session_meta") {
          const id = payload.session_id ?? payload.id;
          if (typeof id === "string") sessionId = id;
          if (typeof payload.model === "string") model = payload.model;
          continue;
        }
        if (entry.type === "turn_context") {
          if (typeof payload.model === "string") model = payload.model;
          continue;
        }
        if (entry.type === "token_usage_record") {
          const responseId = payload.response_id;
          const day = utcDay(entry.timestamp);
          const requestModel = typeof payload.model === "string" && payload.model ? payload.model : model;
          if (sessionId && requestModel && day && (!sinceDay || day >= sinceDay) &&
            typeof responseId === "string" && responseId && isRecord(payload.usage)) {
            if (!requests.has(responseId)) requests.set(responseId, { day, model: requestModel, sessionId });
            const usage = payload.usage;
            const counters = codexCounters(usage.input_tokens, usage.cached_input_tokens,
              usage.cache_write_input_tokens, usage.output_tokens, usage.reasoning_output_tokens);
            if (counters && typeof payload.thread_id === "string") {
              options.onCall?.({ provider: "codex", day, at: Date.parse(entry.timestamp as string),
                model: pricedModel(requestModel, priced), nativeModel: requestModel, source: payload.thread_id, id: responseId, counters });
            }
          }
          continue;
        }
        if (entry.type === "compacted") {
          if (typeof payload.compaction_response_id === "string") compactions.add(payload.compaction_response_id);
          continue;
        }
        if (payload.type !== "token_count") continue;

        const position = ordinal;
        ordinal += 1;
        if (!sessionId || !model) continue;

        const day = utcDay(entry.timestamp);
        if (!day) continue;
        if (sinceDay && day < sinceDay) continue;

        add(index, day, "codex", pricedModel(model, priced), sha256(`${sessionId}:${position}:${entry.timestamp}`));
      }
      for (const responseId of compactions) {
        const request = requests.get(responseId);
        if (request) add(index, request.day, "codex", pricedModel(request.model, priced),
          sha256(JSON.stringify(["codex-response", request.sessionId, responseId])));
      }
    }
  }

  return index;
}

/**
 * Whether a `modelUsage` record explicitly billed zero.
 *
 * A key that billed nothing has no Usage row to sit beside, and a Receipt with
 * no tokens behind it is what the server's coherence check counts as one too
 * many. This is the ONLY shape dropped: every `*Tokens` field present and each
 * exactly the number zero. Anything else keeps its Receipt -- a non-record, a
 * record with no token fields, or any non-zero or non-numeric field -- because
 * dropping a real Receipt is the worse error: it makes a day look thinner than
 * it was. No real turn hits this branch (every observed `modelUsage` key
 * carried real tokens); it guards a turn that genuinely billed zero.
 *
 * The `*Tokens` suffix is the observed contract: every billing counter Grok
 * writes ends in it (inputTokens, outputTokens, totalTokens, cachedReadTokens,
 * cacheCreationTokens, reasoningTokens), and the fields that do not
 * (modelCalls, apiDurationMs, costUsdTicks) are not token counts.
 */
function billedZero(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const tokenFields = Object.entries(value).filter(([field]) => field.endsWith("Tokens"));
  return tokenFields.length > 0 && tokenFields.every(([, count]) => count === 0);
}

/**
 * Grok: sha256(`sessionId:prompt_id`) per `turn_completed` update.
 *
 * One `turn_completed` is one billed turn. It carries `prompt_id`, a UUID the
 * CLI assigns to the prompt, so the hash is stable across machines without
 * depending on the event's position or its wall clock. A turn that billed
 * nothing carries no `usage.modelUsage` and is skipped: with no model there is
 * no row to attach it to.
 *
 * The model comes from the `modelUsage` keys rather than `_meta.modelId`,
 * because those keys are the same strings ccusage reports (`grok-4.6-build`),
 * and a Receipt only counts if it lands on the key its Usage row was filed
 * under. A turn that split across models files one Receipt per model, matching
 * the one row per model that ccusage emits for it.
 */
export function readGrokStreams(
  roots: readonly string[],
  sinceDay?: string,
  onCall?: (call: TranscriptCall) => void,
): ReceiptIndex {
  const index: ReceiptIndex = new Map();

  for (const root of roots) {
    // A Grok session directory also holds chat_history.jsonl and events.jsonl;
    // only the ACP update stream carries turn boundaries.
    const files = transcriptFiles(join(root, "sessions"), sinceDay).filter(
      (path) => basename(path) === "updates.jsonl",
    );

    for (const file of files) {
      for (const line of readLines(file)) {
        if (line.length === 0 || !line.includes("turn_completed")) continue;

        let entry: unknown;
        try {
          entry = JSON.parse(line);
        } catch {
          continue;
        }
        if (!isRecord(entry) || !isRecord(entry.params)) continue;

        const params = entry.params;
        const update = params.update;
        if (!isRecord(update) || update.sessionUpdate !== "turn_completed") continue;

        const sessionId = params.sessionId;
        const promptId = update.prompt_id;
        if (typeof sessionId !== "string" || typeof promptId !== "string") continue;
        if (!sessionId || !promptId) continue;

        const usage = isRecord(update.usage) ? update.usage : undefined;
        const modelUsage = usage && isRecord(usage.modelUsage) ? usage.modelUsage : undefined;
        if (!modelUsage) continue;

        const metadata = isRecord(params._meta) ? params._meta : {};
        const agentTime = metadata.agentTimestampMs;
        const day = typeof agentTime === "number" && Number.isFinite(agentTime) && agentTime > 0
          ? utcDayFromMilliseconds(agentTime)
          : utcDayFromSeconds(entry.timestamp);
        if (!day) continue;
        if (sinceDay && day < sinceDay) continue;

        const hash = sha256(`${sessionId}:${promptId}`);
        for (const [model, billed] of Object.entries(modelUsage)) {
          if (!model || billedZero(billed)) continue;
          add(index, day, "grok", model, hash);
        }

        // A turn split across models cannot be matched to its reports, so only single-model turns are offered.
        const [only, ...others] = Object.entries(modelUsage);
        if (!onCall || !only?.[0] || others.length || !isRecord(only[1])) continue;
        const [model, billed] = only;
        const counters = codexCounters(billed.inputTokens, billed.cachedReadTokens,
          billed.cacheCreationTokens, billed.outputTokens, billed.reasoningTokens);
        if (!counters || typeof billed.modelCalls !== "number") continue;
        const at = typeof agentTime === "number" && agentTime > 0 ? agentTime : (entry.timestamp as number) * 1000;
        onCall({ provider: "grok", day, at, model, nativeModel: model, source: sessionId,
          id: `${sessionId}:${promptId}`, counters, modelCalls: billed.modelCalls });
      }
    }
  }

  return index;
}

/** Match the Pi assistant messages that ccusage includes in its aggregates. */
export function readPiStreams(roots: readonly string[], sinceDay?: string): ReceiptIndex {
  const index: ReceiptIndex = new Map();
  for (const root of roots) {
    for (const file of transcriptFiles(root, sinceDay)) {
      for (const line of readLines(file)) {
        if (!line.includes('"assistant"')) continue;
        let entry: unknown;
        try { entry = JSON.parse(line); } catch { continue; }
        if (!isRecord(entry) || !isRecord(entry.message) || entry.message.role !== "assistant") continue;
        const message = entry.message;
        if (typeof entry.id !== "string" || !entry.id || typeof message.model !== "string" || !message.model ||
          !isRecord(message.usage)) continue;
        const usage = message.usage;
        if (![usage.input, usage.output, usage.cacheRead, usage.cacheWrite, usage.totalTokens]
          .some((value) => typeof value === "number" && Number.isFinite(value) && value > 0)) continue;
        const day = utcDay(entry.timestamp);
        if (!day || (sinceDay && day < sinceDay)) continue;
        const model = `[pi] ${message.model}`;
        // Pi forks copy entry IDs and timestamps. Session IDs would count those copies twice.
        add(index, day, "pi", model, sha256(JSON.stringify(["pi", entry.id, entry.timestamp, model])));
      }
    }
  }
  return index;
}

/** Every adapter, merged. Any other agent ccusage reports arrives without a stream, so Reported. */
export function readReceiptStreams(
  env: NodeJS.ProcessEnv,
  home: string,
  sinceDay?: string,
  options: {
    codexSessionModels?: ReadonlyMap<string, readonly string[]>;
    onCall?: (call: TranscriptCall) => void;
  } = {},
): ReceiptIndex {
  const index = readClaudeStreams(claudeRoots(env, home), sinceDay, options.onCall);
  const rest = [
    readCodexStreams(codexRoots(env, home), sinceDay, {
      sessionModels: options.codexSessionModels, onCall: options.onCall,
    }),
    readGrokStreams(grokRoots(env, home), sinceDay, options.onCall),
    readPiStreams(usageRoots(usageEnvironment(env, home).PI_AGENT_DIR, home, [join(home, ".pi", "agent", "sessions")]), sinceDay),
  ];
  for (const stream of rest) {
    for (const [key, hashes] of stream) {
      const existing = index.get(key);
      if (existing) for (const hash of hashes) existing.add(hash);
      else index.set(key, hashes);
    }
  }
  return index;
}
