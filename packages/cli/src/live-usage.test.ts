import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import { Server as NetServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  fullerTurns, listenForLiveUsage, liveFingerprints, liveUsageStatus, readLiveTurns, saveFingerprints,
  type LiveListener, type TranscriptCall,
} from "./live-usage.js";
import { antigravityCalls, antigravityRuntimeHash, type AntigravityIndex } from "./antigravity.js";
import { decodeLogs } from "./otlp.js";
import { readClaudeStreams, readCodexStreams, readGrokStreams, receiptKey } from "./receipts.js";

const day = "2026-12-21";
const now = new Date(`${day}T12:00:00.000Z`);
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "live-usage-test-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

type Value = string | number;
type Event = Record<string, Value>;
function logs(...records: Event[]) {
  return { resourceLogs: [{ scopeLogs: [{ logRecords: records.map((record) => ({
    attributes: Object.entries(record).map(([key, value]) =>
      ({ key, value: typeof value === "number" ? { intValue: value } : { stringValue: value } })),
  })) }] }] };
}
const record = (...events: Event[]) => saveFingerprints(dir, liveFingerprints(logs(...events)), now);

const claudeEvent = {
  "event.name": "api_request", "event.timestamp": `${day}T10:00:00.020Z`,
  request_id: "req_secret", "user.email": "secret@example.com", model: "claude-haiku-5-5",
  input_tokens: 2, cache_read_tokens: 100, cache_creation_tokens: 30, output_tokens: 7,
};
// Codex sends its counters as strings.
const codexEvent = {
  "event.name": "codex.sse_event", "event.kind": "response.completed", "event.timestamp": `${day}T10:00:00.000Z`,
  "conversation.id": "thread-secret", model: "gpt-6.2-astra",
  input_token_count: "100", cached_token_count: "60", cache_write_token_count: "10",
  output_token_count: "9", reasoning_token_count: "4",
};

type ClaudeLine = { usage?: Record<string, unknown>; requestId?: string | null; model?: string; at?: string };
function claudeTurns(line: ClaudeLine = {}) {
  const root = join(dir, "claude");
  mkdirSync(join(root, "projects/p"), { recursive: true });
  const text = JSON.stringify({
    type: "assistant", requestId: line.requestId === undefined ? "req_secret" : line.requestId,
    timestamp: line.at ?? `${day}T10:00:00.000Z`, message: {
      id: "msg_1", model: line.model ?? "claude-haiku-5-5",
      usage: { input_tokens: 2, cache_read_input_tokens: 100, cache_creation_input_tokens: 30, output_tokens: 7, ...line.usage },
    },
  });
  // A resumed session repeats the message.
  writeFileSync(join(root, "projects/p/a.jsonl"), `${text}\n${text}\n`);
  const calls: TranscriptCall[] = [];
  readClaudeStreams([root], undefined, (call) => calls.push(call));
  return readLiveTurns(dir, calls, now);
}

type CodexLine = { id: string; at?: string; file?: string; output?: number };
function codexTurns(...lines: CodexLine[]) {
  const root = join(dir, "codex");
  mkdirSync(join(root, "sessions"), { recursive: true });
  for (const file of new Set(lines.map((line) => line.file ?? "a"))) {
    writeFileSync(join(root, `sessions/${file}.jsonl`), [
      { timestamp: `${day}T09:00:00.000Z`, type: "session_meta", payload: { id: file } },
      ...lines.filter((line) => (line.file ?? "a") === file).map((line) => ({
        timestamp: line.at ?? `${day}T10:00:00.000Z`, type: "token_usage_record", payload: {
          thread_id: "thread-secret", response_id: line.id, model: "gpt-6.2-astra",
          usage: { input_tokens: 100, cached_input_tokens: 60, cache_write_input_tokens: 10,
            output_tokens: line.output ?? 9, reasoning_output_tokens: line.output === 0 ? 0 : 4 },
        },
      })),
    ].map((line) => JSON.stringify(line)).join("\n"));
  }
  const calls: TranscriptCall[] = [];
  readCodexStreams([root], undefined, { onCall: (call) => calls.push(call) });
  return readLiveTurns(dir, calls, now).get(receiptKey(day, "codex", "gpt-6.2-astra")) ?? [];
}

describe("live usage", () => {
  it("scores a Claude Code response seen live and in the transcript, once", () => {
    record(claudeEvent);
    expect(claudeTurns().get(receiptKey(day, "claude", "claude-haiku-5-5"))).toEqual([{
      hash: expect.stringMatching(/^[0-9a-f]{64}$/),
      inputTokens: 2, cachedInputTokens: 100, cacheWriteTokens: 30, outputTokens: 7, reasoningTokens: 0,
    }]);
  });

  it("scores a Codex response with cache and reasoning split out", () => {
    record(codexEvent);
    expect(codexTurns({ id: "resp_1" })).toEqual([{
      hash: expect.stringMatching(/^[0-9a-f]{64}$/),
      inputTokens: 30, cachedInputTokens: 60, cacheWriteTokens: 10, outputTokens: 5, reasoningTokens: 4,
    }]);
  });

  it("lets one Codex report vouch for one response, however many copies the transcript has", () => {
    record(codexEvent);
    expect(codexTurns({ id: "resp_1" }, { id: "resp_forged" }, { id: "resp_2" })).toHaveLength(1);
  });

  it("counts two real Codex responses with identical counters twice", () => {
    record(codexEvent, { ...codexEvent, "event.timestamp": `${day}T10:00:05.000Z` });
    expect(codexTurns({ id: "resp_1" }, { id: "resp_2", at: `${day}T10:00:05.000Z` })).toHaveLength(2);
  });

  it("counts a report the exporter sent twice once", () => {
    record(codexEvent);
    record(codexEvent);
    expect(codexTurns({ id: "resp_1" }, { id: "resp_2" })).toHaveLength(1);
  });

  it("counts a response copied into a forked Codex rollout once and leaves other reports alone", () => {
    record(codexEvent, { ...codexEvent, "event.timestamp": `${day}T10:00:05.000Z` });
    expect(codexTurns({ id: "resp_1" }, { id: "resp_1", file: "fork" },
      { id: "resp_2", file: "fork", at: `${day}T10:00:05.000Z` })).toHaveLength(2);
  });

  it("leaves a response written after the sync began for the next one", () => {
    // ccusage totals are read before the transcripts, so they cannot include it yet.
    const at = `${day}T12:00:00.500Z`;
    record({ ...claudeEvent, "event.timestamp": at });
    expect(claudeTurns({ at }).size).toBe(0);
    expect(codexTurns({ id: "resp_1", at })).toEqual([]);
  });

  it("ignores transcript usage that was never reported live or was changed since", () => {
    expect(claudeTurns().size).toBe(0);
    record(claudeEvent);
    expect(claudeTurns({ usage: { output_tokens: 7_000 } }).size).toBe(0);
    expect(claudeTurns({ requestId: null }).size).toBe(0);
    expect(claudeTurns({ requestId: "req_other" }).size).toBe(0);
  });

  it("does not let the transcript name a dearer model", () => {
    record(claudeEvent);
    expect(claudeTurns({ model: "claude-opus-5-5" }).size).toBe(0);
  });

  it("does not let the transcript move a response to another day", () => {
    record(claudeEvent);
    expect(claudeTurns({ at: "2026-12-20T10:00:00.000Z" }).size).toBe(0);
    expect(claudeTurns({ at: `${day}T10:01:01.000Z` }).size).toBe(0);
  });

  it("matches across midnight and files the response under the transcript's day", () => {
    record({ ...claudeEvent, "event.timestamp": `${day}T00:00:00.010Z` });
    expect([...claudeTurns({ at: "2026-12-20T23:59:59.990Z" }).keys()]).toEqual([receiptKey("2026-12-20", "claude", "claude-haiku-5-5")]);
  });

  it("skips other events, empty responses and malformed fields", () => {
    const { request_id: _id, ...noRequest } = claudeEvent;
    const { model: _model, ...noModel } = claudeEvent;
    expect(liveFingerprints(logs(
      noRequest,
      noModel,
      { ...claudeEvent, "event.name": "user_prompt" },
      { ...claudeEvent, "event.timestamp": "soon" },
      { ...claudeEvent, output_tokens: 0 },
      { ...claudeEvent, input_tokens: -1 },
      { ...claudeEvent, input_tokens: "many" },
      { ...codexEvent, "event.kind": "response.created" },
      { ...codexEvent, output_token_count: "0", reasoning_token_count: "0" },
      { ...codexEvent, cached_token_count: "101" },
    ))).toEqual([]);
    for (const body of [null, 1, [], {}, { resourceLogs: [null] }]) expect(liveFingerprints(body)).toEqual([]);
    expect(codexTurns({ id: "resp_empty", output: 0 })).toEqual([]);
  });

  it("drops recorded days once their receipts expire and never reads them", () => {
    saveFingerprints(dir, liveFingerprints(logs(claudeEvent)), new Date("2026-12-01T12:00:00.000Z"));
    expect(claudeTurns().size).toBe(0);
    record(codexEvent);
    expect(readdirSync(join(dir, "live-usage"))).toEqual([day]);
  });

  it("stops writing when a day is full", () => {
    expect(saveFingerprints(dir, ["a 1"], now, 6)).toBe(true);
    expect(saveFingerprints(dir, ["b 2"], now, 6)).toBe(false);
    expect(readFileSync(join(dir, "live-usage", day), "utf8")).toBe("a 1\n");
  });

  it("uses the fuller of two sources without adding them", () => {
    const turn = { hash: "a", inputTokens: 1, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 1, reasoningTokens: 0 };
    const more = [{ ...turn, hash: "b", outputTokens: 5 }];
    expect(fullerTurns([turn], more)).toBe(more);
    expect(fullerTurns(more, [turn])).toBe(more);
    expect(fullerTurns(undefined, undefined)).toBeUndefined();
  });
});

// The smallest protobuf writer that can say what Grok and Antigravity send.
function varint(value: number) {
  const bytes: number[] = [];
  for (; value > 127; value = Math.floor(value / 128)) bytes.push((value % 128) | 128);
  return Buffer.from([...bytes, value]);
}
const bytesField = (id: number, ...parts: (Buffer | string)[]) => {
  const body = Buffer.concat(parts.map((part) => Buffer.from(part)));
  return Buffer.concat([varint(id * 8 + 2), varint(body.length), body]);
};
const keyValue = (key: string, value: Value) => bytesField(6, bytesField(1, key),
  bytesField(2, typeof value === "number" ? Buffer.concat([varint(3 * 8), varint(value)]) : bytesField(1, value)));
function protobuf(...records: (Event & { time?: string })[]) {
  return bytesField(1, bytesField(2, ...records.map(({ time = `${day}T10:00:00.000Z`, ...attributes }) => {
    // Grok puts the event name on the record itself, Antigravity in an attribute.
    const eventName = String(attributes["event.name"]);
    if (eventName.startsWith("grok_code.")) delete (attributes as Event)["event.name"];
    const nanos = Buffer.alloc(8);
    nanos.writeBigUInt64LE(BigInt(Date.parse(time)) * 1_000_000n);
    return bytesField(2, Buffer.from([1 * 8 + 1]), nanos, bytesField(12, eventName),
      ...Object.entries(attributes).map(([key, value]) => keyValue(key, value)));
  })));
}
const EVERY_FIELD = { has: () => true } as unknown as ReadonlySet<string>;
const recordProto = (...events: (Event & { time?: string })[]) =>
  saveFingerprints(dir, liveFingerprints(decodeLogs(protobuf(...events), EVERY_FIELD)), now);

const grokEvent = {
  "event.name": "grok_code.api_request", "session.id": "session-secret", "prompt.id": "prompt-secret", model: "grok-4.7",
  input_tokens: 1000, cache_read_tokens: 600, cache_creation_tokens: 0, output_tokens: 90, reasoning_tokens: 40,
};
// Grok's events number a prompt differently from its transcript.
const otherPrompt = { ...grokEvent, "prompt.id": "prompt-other" };
const billedOnce = { inputTokens: 1000, cachedReadTokens: 600, cacheCreationTokens: 0, outputTokens: 90, reasoningTokens: 40, modelCalls: 1 };
const billedTwice = { inputTokens: 2000, cachedReadTokens: 1200, cacheCreationTokens: 0, outputTokens: 180, reasoningTokens: 80, modelCalls: 2 };

type GrokLine = { prompt?: string; model?: string; billed?: object; at?: string; file?: string; also?: string };
function grokTurns(...lines: GrokLine[]) {
  const root = join(dir, "grok");
  rmSync(root, { recursive: true, force: true });
  for (const file of new Set(lines.map((line) => line.file ?? "a"))) {
    mkdirSync(join(root, "sessions/p", file), { recursive: true });
    writeFileSync(join(root, "sessions/p", file, "updates.jsonl"), lines.filter((line) => (line.file ?? "a") === file).map((line) => {
      const at = Date.parse(line.at ?? `${day}T10:00:00.300Z`);
      const billed = line.billed ?? billedOnce;
      return JSON.stringify({ timestamp: Math.floor(at / 1000), params: {
        sessionId: "session-secret", _meta: { agentTimestampMs: at }, update: {
          sessionUpdate: "turn_completed", prompt_id: line.prompt ?? "transcript-prompt",
          usage: { modelUsage: { [line.model ?? "grok-4.7-build"]: billed, ...(line.also ? { [line.also]: billed } : {}) } },
        },
      } });
    }).join("\n"));
  }
  const calls: TranscriptCall[] = [];
  readGrokStreams([root], undefined, (call) => calls.push(call));
  return [...readLiveTurns(dir, calls, now).values()].flat();
}

describe("Grok live usage", () => {
  const once = { hash: expect.stringMatching(/^[0-9a-f]{64}$/),
    inputTokens: 400, cachedInputTokens: 600, cacheWriteTokens: 0, outputTokens: 50, reasoningTokens: 40 };

  it("confirms a turn of one response under its billed model", () => {
    recordProto(grokEvent);
    expect(grokTurns({})).toEqual([once]);
  });

  it("confirms a turn only when every one of its responses adds up", () => {
    recordProto(grokEvent);
    expect(grokTurns({ billed: billedTwice })).toEqual([]);
    recordProto({ ...grokEvent, time: `${day}T10:00:00.200Z` });
    expect(grokTurns({ billed: billedTwice })).toEqual([{ ...once,
      inputTokens: 800, cachedInputTokens: 1200, outputTokens: 100, reasoningTokens: 80 }]);
    expect(grokTurns({ billed: { ...billedTwice, outputTokens: 181 } })).toEqual([]);
    expect(grokTurns({ billed: { ...billedTwice, modelCalls: 1 } })).toEqual([]);
    // One report more than the transcript billed is not a match either.
    expect(grokTurns({ billed: billedOnce })).toEqual([]);
  });

  it("does not add up responses of different prompts", () => {
    recordProto(grokEvent, otherPrompt);
    expect(grokTurns({ billed: billedTwice })).toEqual([]);
    expect(grokTurns({}, { prompt: "second" }, { prompt: "third" })).toHaveLength(2);
  });

  it("leaves a turn that ended after the sync began for the next one", () => {
    const at = `${day}T12:00:00.500Z`;
    recordProto({ ...grokEvent, time: at });
    expect(grokTurns({ at })).toEqual([]);
  });

  it("counts a resent report once", () => {
    recordProto(grokEvent);
    recordProto(grokEvent);
    expect(grokTurns({})).toHaveLength(1);
  });

  it("adds nothing for copies, relabels, split turns or other times", () => {
    recordProto(grokEvent);
    const original = grokTurns({});
    expect(grokTurns({}, { prompt: "prompt-forged" }, { file: "fork" })).toEqual(original);
    // The record is named after the live report, so renaming a turn does not make a new one.
    expect(grokTurns({ prompt: "prompt-forged" })).toEqual(original);
    expect(grokTurns({ model: "grok-4.6-build" })).toEqual([]);
    expect(grokTurns({ model: "grok-4.7-mega" })).toEqual([]);
    expect(grokTurns({ also: "grok-4.6-build" })).toEqual([]);
    expect(grokTurns({ at: `${day}T10:01:01.000Z` })).toEqual([]);
  });

  it("keeps the counters beside a hash, on a line older readers skip", () => {
    recordProto(grokEvent);
    expect(readFileSync(join(dir, "live-usage", day), "utf8")).toMatch(/^[0-9a-f]{64} \d{13} 400,600,0,50,40 [0-9a-f]{64}\n$/);
  });
});

describe("Antigravity live usage", () => {
  const receipt = createHash("sha256").update("antigravity:response-secret").digest("hex");
  const turn = { hash: antigravityRuntimeHash(receipt),
    inputTokens: 2442, cachedInputTokens: 19014, cacheWriteTokens: 0, outputTokens: 2, reasoningTokens: 26 };
  const agyEvent = {
    "event.name": "antigravity.gen_ai.usage", "gen_ai.response.id": "response-secret", "gen_ai.response.model": "gemini-4-helium",
    "gen_ai.usage.input_tokens": 2442, "gen_ai.usage.output_tokens": 28, "gen_ai.usage.cache_read.input_tokens": 19014,
    "gen_ai.usage.cache_creation.input_tokens": 0, "antigravity.usage.thinking_output_tokens": 26,
  };
  const match = (model = "gemini-4-helium", over: Partial<typeof turn> = {}, at = `${day}T10:00:00.003Z`) => {
    const index: AntigravityIndex = new Map([["thread", [{ at: Date.parse(at), model, modelId: 1, turn: { ...turn, ...over } }]]]);
    return [...readLiveTurns(dir, antigravityCalls(index), now)];
  };

  it("confirms a response as the record T3 Code would send", () => {
    recordProto(agyEvent);
    expect(match()).toEqual([[receiptKey(day, "antigravity", "gemini-4-helium"), [turn]]]);
  });

  it("refuses another response, model, count or time", () => {
    recordProto(agyEvent);
    expect(match("gemini-4-neon")).toEqual([]);
    expect(match(undefined, { hash: antigravityRuntimeHash("0".repeat(64)) })).toEqual([]);
    expect(match(undefined, { inputTokens: 2443 })).toEqual([]);
    expect(match(undefined, { reasoningTokens: 27 })).toEqual([]);
    expect(match(undefined, {}, `${day}T10:01:01.000Z`)).toEqual([]);
  });
});

describe("the listener", () => {
  let holder: Server;
  let port: number;
  let live: LiveListener | undefined;
  beforeEach(async () => {
    // Holds the port first, so every test also covers a listener that has to retry.
    holder = createServer((_request, response) => void response.end("{}")).listen(0, "127.0.0.1");
    await new Promise((resolve) => holder.once("listening", resolve));
    port = (holder.address() as AddressInfo).port;
  });
  afterEach(() => {
    live?.close();
    live = undefined;
    holder.close();
    holder.closeAllConnections();
  });

  async function start(log: (line: string) => void = () => {}) {
    live = listenForLiveUsage(dir, log, { port, retryMs: 5 });
    await vi.waitFor(async () => expect(await liveUsageStatus(dir, now, port)).toContain("another program is using port"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    holder.close();
    holder.closeAllConnections();
    await vi.waitFor(async () => expect(await liveUsageStatus(dir, now, port)).toMatch(/^listening/));
  }

  const PROTO = { "content-type": "application/x-protobuf" };

  function send(body: string | Buffer, headers: Record<string, string> = {}, method = "POST") {
    return new Promise<number | undefined>((resolve, reject) => {
      request({ host: "127.0.0.1", port, path: "/v1/logs", method, headers: { "content-type": "application/json", ...headers } },
        (response) => { response.resume().on("end", () => resolve(response.statusCode)); }).on("error", reject).end(body);
    });
  }

  it("takes over a busy port once it is free, and says so once", async () => {
    const lines: string[] = [];
    await start((line) => lines.push(line));
    expect(lines).toEqual([expect.stringContaining("Live usage is off, still trying"), "Live usage is on."]);
  });

  it("keeps listening when a single connection fails", async () => {
    const listen = vi.spyOn(NetServer.prototype, "listen");
    const lines: string[] = [];
    try {
      await start((line) => lines.push(line));
      const server = listen.mock.contexts.at(-1) as NetServer;
      const attempts = listen.mock.calls.length;
      server.emit("error", Object.assign(new Error("accept EMFILE"), { code: "EMFILE" }));
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(listen).toHaveBeenCalledTimes(attempts);
      expect(lines.at(-1)).toBe("Live usage missed a connection: EMFILE");
      expect(await send(JSON.stringify(logs(claudeEvent)))).toBe(200);
    } finally {
      listen.mockRestore();
    }
  });

  it("keeps a hash and a time only, and reports the last one", async () => {
    await start();
    expect(await liveUsageStatus(dir, now, port)).toBe("listening, last response never");
    expect(await send(JSON.stringify(logs(claudeEvent, codexEvent)))).toBe(200);
    const [name] = readdirSync(join(dir, "live-usage"));
    expect(readFileSync(join(dir, "live-usage", name!), "utf8")).toMatch(/^([0-9a-f]{64} \d{13}\n){2}$/);
    expect(await liveUsageStatus(dir, now, port)).toBe(`listening, last response ${day}T10:00:00.020Z`);
    live?.close();
    expect(await liveUsageStatus(dir, now, port)).toContain("off, the daemon is not listening");
  });

  it("leaves no trace of the account or the work on disk or in the log", async () => {
    const lines: string[] = [];
    await start((line) => lines.push(line));
    const secrets = {
      "user.email": "secret-email@example.com", "user.id": "secret-user", "user.account_id": "secret-account",
      "user.account_uuid": "secret-uuid", "organization.id": "secret-org", "session.id": "secret-session",
      prompt: "secret-prompt", output: "secret-output", arguments: "secret-command",
    };
    const body = JSON.stringify({ ...logs(
      { ...claudeEvent, ...secrets }, { ...codexEvent, ...secrets },
      { ...secrets, "event.name": "codex.tool_result" }, { ...secrets, "event.name": "secret-event" },
    ), extra: "secret-extra" });
    expect(await send(body)).toBe(200);
    // Every way to fail, too: broken JSON, a refused sender and a disk that cannot be written.
    expect(await send(body.slice(0, -1))).toBe(400);
    expect(await send(body, { host: "secret-host" })).toBe(403);
    const stored = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
      .map((entry) => entry.name + readFileSync(join(entry.parentPath, entry.name), "utf8")).join("\n");
    rmSync(join(dir, "live-usage"), { recursive: true });
    writeFileSync(join(dir, "live-usage"), "");
    expect(await send(body)).toBe(503);

    expect(stored).toMatch(/^\d{4}-\d\d-\d\d([0-9a-f]{64} \d{13}\n){2}$/);
    expect(lines.at(-1)).toMatch(/^Could not record live usage: E[A-Z]+$/);
    expect(stored + lines.join("\n")).not.toMatch(/secret/i);
  });

  it("records protobuf and answers in kind", async () => {
    await start();
    expect(await send(protobuf(grokEvent), PROTO)).toBe(200);
    expect(await send(gzipSync(protobuf({ ...grokEvent, "prompt.id": "p2" })), { ...PROTO, "content-encoding": "gzip" })).toBe(200);
    const [name] = readdirSync(join(dir, "live-usage"));
    expect(readFileSync(join(dir, "live-usage", name!), "utf8").trim().split("\n")).toHaveLength(2);
    const response = await fetch(`http://127.0.0.1:${port}/v1/logs`, { method: "POST", headers: PROTO, body: protobuf(grokEvent) });
    expect(response.headers.get("content-type")).toBe("application/x-protobuf");
    expect((await response.arrayBuffer()).byteLength).toBe(0);
  });

  it("refuses malformed, oversized and oddly encoded protobuf", async () => {
    await start();
    const body = protobuf(grokEvent);
    for (const bad of [body.subarray(0, body.length - 1), Buffer.from([0x0b]), Buffer.from([0x00]),
      Buffer.alloc(11, 0xff), bytesField(1, Buffer.from([0x12, 0x7f]))]) {
      expect(await send(bad, PROTO)).toBe(400);
    }
    expect(await send(body, { ...PROTO, "content-encoding": "gzip" })).toBe(400);
    expect(await send(body, { ...PROTO, "content-encoding": "zstd" })).toBe(415);
    const large = Buffer.alloc(16 * 1024 * 1024 + 1);
    expect(await send(large, PROTO)).toBe(413);
    expect(await send(gzipSync(large), { ...PROTO, "content-encoding": "gzip" })).toBe(413);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("leaves no trace of the account or the work from protobuf either", async () => {
    const lines: string[] = [];
    await start((line) => lines.push(line));
    const secrets = {
      "user.email": "secret-email@example.com", "user.id": "secret-user", "team.id": "secret-team",
      "organization.id": "secret-org", prompt: "secret-prompt", response: "secret-output",
      "gen_ai.conversation.id": "secret-conversation", "workspace.path": "secret-path",
    };
    const body = protobuf(
      { ...grokEvent, ...secrets },
      { ...secrets, "event.name": "antigravity.gen_ai.usage", "gen_ai.response.id": "secret-response",
        "gen_ai.response.model": "gemini-4-helium", "gen_ai.usage.output_tokens": 3 },
      { ...secrets, "event.name": "grok_code.user_prompt", "session.id": "secret-session" },
      { ...secrets, "event.name": "secret-event" },
    );
    expect(await send(body, PROTO)).toBe(200);
    expect(await send(body.subarray(0, body.length - 1), PROTO)).toBe(400);
    expect(await send(body, { ...PROTO, host: "secret-host" })).toBe(403);
    expect(await send(body, { ...PROTO, "content-encoding": "gzip" })).toBe(400);
    const stored = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
      .map((entry) => entry.name + readFileSync(join(entry.parentPath, entry.name), "utf8")).join("\n");
    rmSync(join(dir, "live-usage"), { recursive: true });
    writeFileSync(join(dir, "live-usage"), "");
    expect(await send(body, PROTO)).toBe(503);

    expect(stored.trim().split("\n")).toHaveLength(2);
    expect(stored).not.toContain("prompt");
    expect(stored + lines.join("\n")).not.toMatch(/secret/i);
  });

  it("refuses what a web page could send", async () => {
    await start();
    const body = JSON.stringify(logs(claudeEvent));
    expect(await send(body, { "content-type": "text/plain" })).toBe(415);
    expect(await send(body, { host: `evil.example:${port}` })).toBe(403);
    expect(await send(body, { host: "127.0.0.1:1" })).toBe(403);
    expect(await send("", {}, "OPTIONS")).toBe(404);
    expect(await send("{")).toBe(400);
    expect(readdirSync(dir)).toEqual([]);
    expect(await send(body, { host: `localhost:${port}` })).toBe(200);
  });
});
