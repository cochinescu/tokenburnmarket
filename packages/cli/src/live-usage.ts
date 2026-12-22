/*
  Live usage from Claude Code, Codex, Grok CLI and Antigravity, for people who
  run them outside T3 Code.

  All four can report every API response over OpenTelemetry while they work.
  The daemon listens on loopback and keeps one line per response: its time and a
  hash of the native id, the model and the exact counters. A sync then pairs each
  line with at most one call in the local transcripts, written at that moment.
  Only paired calls become runtime records, so editing or copying transcript
  lines later cannot add usage, reprice it or move it to another day (ADR 0009).

  Grok transcripts only total each turn, and its events number their prompts
  differently from the transcript. So its line hashes the session and model, and
  keeps beside it the counters to add up and a hash that groups one prompt.

  Telemetry also carries the account email and other details. The receiver picks
  out the fields below and drops the rest unread. Only hashes, times and Grok's
  counters are kept, and nothing from a request is ever logged.
*/
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { receiptCutoffDay, type RuntimeTurn } from "@tokenburnmarket/core";
import { antigravityRuntimeHash } from "./antigravity.js";
import { decodeLogs } from "./otlp.js";
import { receiptKey } from "./receipts.js";

export const LIVE_USAGE_PORT = 47318;
const MAX_BODY_BYTES = 16 * 1024 * 1024;
/** About 200,000 responses, many times what one machine can upload for a day. */
const MAX_DAY_BYTES = 16 * 1024 * 1024;
/** Agents write the transcript line and report the response within the same second. */
const MATCH_WINDOW_MS = 60_000;
const MAX_RETRY_MS = 60_000;

/** The only attributes read from an event. */
const EVENT_FIELDS = new Set([
  "event.name", "event.kind", "event.timestamp", "model", "request_id", "conversation.id",
  "input_tokens", "cache_read_tokens", "cache_creation_tokens", "output_tokens",
  "input_token_count", "cached_token_count", "cache_write_token_count", "output_token_count", "reasoning_token_count",
  // Grok CLI.
  "session.id", "prompt.id", "reasoning_tokens",
  // Antigravity.
  "gen_ai.response.id", "gen_ai.response.model", "gen_ai.usage.input_tokens", "gen_ai.usage.output_tokens",
  "gen_ai.usage.cache_read.input_tokens", "gen_ai.usage.cache_creation.input_tokens",
  "antigravity.usage.thinking_output_tokens",
]);

type Counters = Omit<RuntimeTurn, "hash">;

/** One API response in a local transcript, or one Grok turn. The ids stay on this machine. */
export interface TranscriptCall {
  provider: "claude" | "codex" | "grok" | "antigravity";
  day: string;
  /** When the transcript line was written, in epoch milliseconds. */
  at: number;
  /** The model its Usage row is filed under. */
  model: string;
  /** The model the transcript names. It differs from `model` only for a Codex alias. */
  nativeModel: string;
  /**
   * What the live event names: Claude's request id, Codex's thread id, Grok's session id,
   * Antigravity's response hash. Empty when a proxy dropped it, which never matches.
   */
  source: string;
  /**
   * Unique per response: Claude's request id, Codex's response id, Grok's session and prompt ids.
   * For Antigravity, the runtime record hash.
   */
  id: string;
  counters: Counters;
  /** Grok only: how many responses the turn's counters add up. */
  modelCalls?: number;
}

const sha256 = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

const COUNTERS = ["inputTokens", "cachedInputTokens", "cacheWriteTokens", "outputTokens", "reasoningTokens"] as const;

/** One recorded line. Grok's also carry counters, in `COUNTERS` order, and their prompt's hash. */
interface Report {
  at: number;
  counts: number[];
  prompt: string;
}

/** Grok reports the selected model and bills under its build. The server prices both as one. */
const grokModel = (model: string) => model.replace(/^(grok-4\.[567])-build(?:-fast)?$/, "$1");
const grokFingerprint = (source: string, model: string) => sha256(["live-grok-v1", source, grokModel(model)]);

function fingerprint(provider: string, source: string, model: string, c: Counters): string {
  return sha256(["live-usage-v1", provider, source, model,
    c.inputTokens, c.cachedInputTokens, c.cacheWriteTokens, c.outputTokens, c.reasoningTokens]);
}

/** Missing counters are zero. Anything else that is not a whole count spoils the call. */
export function liveCounters(input: unknown, cached: unknown, written: unknown, output: unknown, reasoning: unknown = 0): Counters | null {
  const [i, r, w, o, t] = [input, cached, written, output, reasoning].map((value) => {
    const count = value === undefined ? 0 : typeof value === "string" && value ? Number(value) : value;
    return typeof count === "number" && Number.isSafeInteger(count) && count >= 0 ? count : NaN;
  }) as [number, number, number, number, number];
  if (![i, r, w, o, t].every(Number.isSafeInteger) || o === 0) return null;
  return { inputTokens: i, cachedInputTokens: r, cacheWriteTokens: w, outputTokens: o, reasoningTokens: t };
}

/** Codex counts cache inside input and reasoning inside output. Rows keep them apart. */
export function codexCounters(input: unknown, cached: unknown, written: unknown, output: unknown, reasoning: unknown): Counters | null {
  const c = liveCounters(input, cached, written, output, reasoning);
  if (!c) return null;
  const inputTokens = c.inputTokens - c.cachedInputTokens - c.cacheWriteTokens;
  const outputTokens = c.outputTokens - c.reasoningTokens;
  return inputTokens < 0 || outputTokens < 0 ? null : { ...c, inputTokens, outputTokens };
}

function list(value: unknown, key: string): Record<string, unknown>[] {
  const items = (value as Record<string, unknown> | null)?.[key];
  return Array.isArray(items) ? items.filter((item) => typeof item === "object" && item !== null) : [];
}

/** Grok and Antigravity events carry their time on the log record only. */
function recordTime(record: Record<string, unknown>): number {
  const at = Math.floor(Number(record.timeUnixNano) / 1_000_000);
  return Number.isSafeInteger(at) && at > 0 ? at : NaN;
}

/** `hash time` for each completed response in one OTLP logs request. Grok lines add `counters prompt`. */
export function liveFingerprints(body: unknown): string[] {
  const found: string[] = [];
  for (const record of list(body, "resourceLogs").flatMap((r) => list(r, "scopeLogs")).flatMap((s) => list(s, "logRecords"))) {
    const a = Object.fromEntries(list(record, "attributes").filter(({ key }) => EVENT_FIELDS.has(String(key))).map(({ key, value }) =>
      [String(key), Object.values((value ?? {}) as Record<string, unknown>)[0]]));
    // Grok names the event on the log record, not in an attribute.
    if ((a["event.name"] ?? record.eventName) === "grok_code.api_request") {
      const time = recordTime(record);
      const session = a["session.id"];
      const prompt = a["prompt.id"];
      // Grok counts cache inside input and reasoning inside output, as Codex does.
      const c = codexCounters(a.input_tokens, a.cache_read_tokens, a.cache_creation_tokens,
        a.output_tokens, a.reasoning_tokens);
      if (c && !Number.isNaN(time) && typeof a.model === "string" && a.model &&
          typeof session === "string" && session && typeof prompt === "string" && prompt) {
        found.push(`${grokFingerprint(session, a.model)} ${time} ${COUNTERS.map((k) => c[k]).join(",")} ${
          sha256(["live-grok-prompt-v1", session, prompt])}`);
      }
      continue;
    }
    if (a["event.name"] === "antigravity.gen_ai.usage") {
      const time = recordTime(record);
      const id = a["gen_ai.response.id"];
      const model = a["gen_ai.response.model"];
      // Antigravity counts cache outside input, and thinking inside output.
      const c = liveCounters(a["gen_ai.usage.input_tokens"], a["gen_ai.usage.cache_read.input_tokens"],
        a["gen_ai.usage.cache_creation.input_tokens"], a["gen_ai.usage.output_tokens"],
        a["antigravity.usage.thinking_output_tokens"]);
      if (c && c.outputTokens >= c.reasoningTokens && !Number.isNaN(time) &&
          typeof id === "string" && id && typeof model === "string" && model) {
        const hash = antigravityRuntimeHash(createHash("sha256").update(`antigravity:${id}`).digest("hex"));
        found.push(`${fingerprint("antigravity", hash, model,
          { ...c, outputTokens: c.outputTokens - c.reasoningTokens })} ${time}`);
      }
      continue;
    }
    const at = typeof a["event.timestamp"] === "string" ? Date.parse(a["event.timestamp"]) : NaN;
    if (Number.isNaN(at) || typeof a.model !== "string" || !a.model) continue;
    if (a["event.name"] === "api_request" && typeof a.request_id === "string" && a.request_id) {
      const c = liveCounters(a.input_tokens, a.cache_read_tokens, a.cache_creation_tokens, a.output_tokens);
      if (c) found.push(`${fingerprint("claude", a.request_id, a.model, c)} ${at}`);
    } else if (a["event.name"] === "codex.sse_event" && a["event.kind"] === "response.completed" &&
        typeof a["conversation.id"] === "string" && a["conversation.id"]) {
      const c = codexCounters(a.input_token_count, a.cached_token_count, a.cache_write_token_count,
        a.output_token_count, a.reasoning_token_count);
      if (c) found.push(`${fingerprint("codex", a["conversation.id"], a.model, c)} ${at}`);
    }
  }
  return found;
}

const liveDir = (configDir: string) => join(configDir, "live-usage");

/** Recorded days whose receipts have not expired, oldest first. Older files are of no use. */
function dayFiles(dir: string, now: Date): { current: string[]; expired: string[] } {
  const names = readdirSync(dir).filter((name) => /^\d{4}-\d\d-\d\d$/.test(name)).sort();
  const cutoff = receiptCutoffDay(now);
  return { current: names.filter((name) => name >= cutoff), expired: names.filter((name) => name < cutoff) };
}

/** One file per UTC day of arrival. False when the day is full and nothing was written. */
export function saveFingerprints(configDir: string, lines: readonly string[], now = new Date(), maxBytes = MAX_DAY_BYTES): boolean {
  if (!lines.length) return true;
  const dir = liveDir(configDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const name of dayFiles(dir, now).expired) rmSync(join(dir, name), { force: true });
  const path = join(dir, now.toISOString().slice(0, 10));
  const text = `${lines.join("\n")}\n`;
  if ((statSync(path, { throwIfNoEntry: false })?.size ?? 0) + text.length > maxBytes) return false;
  appendFileSync(path, text, { mode: 0o600 });
  return true;
}

/** The reports under each hash. An exporter that retries repeats a line, which counts once. */
function readFingerprints(configDir: string, now: Date): Map<string, Report[]> {
  const dir = liveDir(configDir);
  const seen = new Map<string, Report[]>();
  let lines: Set<string>;
  try {
    lines = new Set(dayFiles(dir, now).current.flatMap((name) => readFileSync(join(dir, name), "utf8").split("\n")));
  } catch {
    return seen; // Nothing recorded yet.
  }
  for (const line of lines) {
    const [hash, at, counts, prompt] = line.split(" ");
    if (!hash || !at) continue;
    const report = { at: Number(at), counts: counts?.split(",").map(Number) ?? [], prompt: prompt ?? "" };
    const reports = seen.get(hash);
    if (reports) reports.push(report);
    else seen.set(hash, [report]);
  }
  return seen;
}

/**
 * The recorded Grok prompt whose responses add up to exactly what one transcript
 * turn billed, the closest in time if several do. It is used up.
 */
function takeGrokPrompt(seen: Map<string, Report[]>, call: TranscriptCall): string | undefined {
  const key = grokFingerprint(call.source, call.nativeModel);
  const reports = seen.get(key) ?? [];
  const prompts = new Map<string, Report[]>();
  for (const report of reports) prompts.set(report.prompt, [...(prompts.get(report.prompt) ?? []), report]);
  let found: string | undefined;
  let closest = MATCH_WINDOW_MS;
  for (const [prompt, responses] of prompts) {
    const distance = Math.abs(responses.reduce((last, r) => Math.max(last, r.at), 0) - call.at);
    if (responses.length === call.modelCalls && distance <= closest &&
        COUNTERS.every((name, i) => responses.reduce((sum, r) => sum + r.counts[i]!, 0) === call.counters[name])) {
      found = prompt;
      closest = distance;
    }
  }
  if (found !== undefined) seen.set(key, reports.filter((report) => report.prompt !== found));
  return found;
}

/** Transcript calls that were also reported live, as runtime records per Usage row. */
export function readLiveTurns(configDir: string, calls: readonly TranscriptCall[], now = new Date()): Map<string, RuntimeTurn[]> {
  const seen = readFingerprints(configDir, now);
  const rows = new Map<string, RuntimeTurn[]>();
  const claimed = new Set<string>();
  for (const call of calls) {
    // History was totalled after `now` but before the transcripts were read. A later
    // response may be missing from it, and the server refuses a row that exceeds its history.
    if (call.at > now.getTime()) continue;
    let hash: string;
    if (call.provider === "grok") {
      // The record is named after what was heard live, so a renamed transcript turn is still the same one.
      const prompt = takeGrokPrompt(seen, call);
      if (prompt === undefined) continue;
      hash = sha256(["live-turn-v1", "grok", prompt]);
    } else {
      // Resumed and forked sessions repeat calls across files.
      // The server knows an Antigravity response by the hash T3 Code records send.
      hash = call.provider === "antigravity" ? call.id : sha256(["live-turn-v1", call.provider, call.id]);
      if (claimed.has(hash)) continue;
      // One report vouches for one response, so take the closest and use it up.
      // Codex reports carry no response id, which is why this has to count.
      const reports = seen.get(fingerprint(call.provider, call.source, call.nativeModel, call.counters)) ?? [];
      const distance = (index: number) => Math.abs(reports[index]!.at - call.at);
      const nearest = [...reports.keys()].sort((a, b) => distance(a) - distance(b))[0];
      if (nearest === undefined || distance(nearest) > MATCH_WINDOW_MS) continue;
      reports.splice(nearest, 1);
      claimed.add(hash);
    }
    const key = receiptKey(call.day, call.provider, call.model);
    const turns = rows.get(key);
    if (turns) turns.push({ hash, ...call.counters });
    else rows.set(key, [{ hash, ...call.counters }]);
  }
  for (const turns of rows.values()) turns.sort((a, b) => a.hash.localeCompare(b.hash));
  return rows;
}

const tokens = (t: RuntimeTurn) =>
  t.inputTokens + t.cachedInputTokens + t.cacheWriteTokens + t.outputTokens + t.reasoningTokens;
const total = (turns: readonly RuntimeTurn[]) => turns.reduce((sum, t) => sum + tokens(t), 0);

/** Largest first, so a day over the upload limit loses as little as possible. */
export function largestFirst(turns: readonly RuntimeTurn[]): RuntimeTurn[] {
  return [...turns].sort((a, b) => tokens(b) - tokens(a));
}

/** T3 Code runs the same agents, so its turns can be the same work. Use the fuller source, never both. */
export function fullerTurns(a: RuntimeTurn[] | undefined, b: RuntimeTurn[] | undefined): RuntimeTurn[] | undefined {
  return total(b ?? []) > total(a ?? []) ? b : a;
}

export interface LiveListener {
  /** Agents hold their connections open, so closing has to drop them or the daemon could not restart. */
  close: () => void;
}

/**
 * Listen for OTLP logs on loopback, and keep trying while the port is taken.
 *
 * Web pages are kept out twice. A JSON or protobuf content type makes a browser
 * ask first, and this server never says yes. The Host check stops a page whose own domain
 * was pointed at 127.0.0.1.
 */
export function listenForLiveUsage(
  configDir: string,
  log: (line: string) => void,
  options: { port?: number; retryMs?: number } = {},
): LiveListener {
  const port = options.port ?? LIVE_USAGE_PORT;
  const firstRetry = options.retryMs ?? 1_000;
  let retryMs = firstRetry;
  let timer: NodeJS.Timeout | undefined;
  let closed = false;
  const complained = new Set<string>();
  const complain = (line: string) => {
    if (!complained.has(line)) log(line);
    complained.add(line);
  };

  const server = createServer((request, response) => {
    const reply = (status: number, body: object = {}) =>
      void response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    const { host } = request.headers;
    const bound = (server.address() as AddressInfo | null)?.port;
    if (host !== `127.0.0.1:${bound}` && host !== `localhost:${bound}`) return reply(403);
    if (request.method === "GET" && request.url === "/") return reply(200, { service: SERVICE });
    if (request.method !== "POST" || request.url !== "/v1/logs") return reply(404);
    const type = request.headers["content-type"];
    const proto = type?.startsWith("application/x-protobuf") ?? false;
    const encoding = request.headers["content-encoding"] ?? "identity";
    if (!proto && !type?.startsWith("application/json")) return reply(415);
    if (encoding !== "identity" && encoding !== "gzip") return reply(415);
    // Answer in kind. An empty protobuf body is a complete success.
    const answer = (status: number) => proto
      ? void response.writeHead(status, { "content-type": "application/x-protobuf" }).end()
      : reply(status);
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_BODY_BYTES) chunks.push(chunk);
    });
    request.on("end", () => {
      if (size > MAX_BODY_BYTES) return answer(413);
      let body: unknown;
      try {
        let bytes: Buffer = Buffer.concat(chunks);
        if (encoding === "gzip") bytes = gunzipSync(bytes, { maxOutputLength: MAX_BODY_BYTES });
        body = proto ? decodeLogs(bytes, EVENT_FIELDS) : JSON.parse(bytes.toString("utf8"));
      } catch (error) {
        return answer((error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE" ? 413 : 400);
      }
      try {
        if (saveFingerprints(configDir, liveFingerprints(body))) return answer(200);
        complain("Live usage for the day is full. Later responses will not score.");
        answer(507);
      } catch (error) {
        complain(`Could not record live usage: ${(error as NodeJS.ErrnoException).code ?? "unknown error"}`);
        answer(503);
      }
    });
  });
  const listen = () => server.listen(port, "127.0.0.1");
  server.on("listening", () => {
    if (complained.size) log("Live usage is on.");
    complained.clear();
    retryMs = firstRetry;
  });
  server.on("error", (error) => {
    // A failed connection leaves the server listening, and listening twice throws.
    if (server.listening) return complain(`Live usage missed a connection: ${(error as NodeJS.ErrnoException).code ?? "unknown error"}`);
    complain(`Live usage is off, still trying: ${error.message}`);
    if (closed) return;
    timer = setTimeout(listen, retryMs);
    retryMs = Math.min(retryMs * 2, MAX_RETRY_MS);
  });
  listen();
  return {
    close: () => {
      closed = true;
      clearTimeout(timer);
      server.close();
      server.closeAllConnections();
    },
  };
}

const SERVICE = "tokenburnmarket live usage";

/** What `status` says: who answers on the port, and when a response was last recorded. */
export async function liveUsageStatus(configDir: string, now = new Date(), port = LIVE_USAGE_PORT): Promise<string> {
  let state: string;
  try {
    const response = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(1_000) });
    const body = await response.json().catch(() => null) as { service?: unknown } | null;
    state = body?.service === SERVICE ? "listening" : `off, another program is using port ${port}`;
  } catch {
    state = "off, the daemon is not listening";
  }
  const reports = [...readFingerprints(configDir, now).values()].flat();
  const last = reports.reduce((latest, report) => Math.max(latest, report.at), 0);
  return `${state}, last response ${last ? new Date(last).toISOString() : "never"}`;
}
