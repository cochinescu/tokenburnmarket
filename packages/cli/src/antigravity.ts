/*
  ccusage prices agy, resolves model aliases and deduplicates retries. Its daily
  report omits per-model reasoning and response IDs. Recover just those fields
  from local metadata when the two independent snapshots agree for the whole day.
  Storage layout and wire fields follow ccusage 20.1.4:
  https://github.com/ccusage/ccusage/tree/v20.1.4/rust/adapters/antigravity/src
*/
import { createHash } from "node:crypto";
import { readdir, realpath, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { RuntimeTurn } from "@tokenburnmarket/core";
import type { UsageAggregate } from "./ccusage.js";
import type { TranscriptCall } from "./live-usage.js";
import { receiptKey, type ReceiptIndex } from "./receipts.js";
import { openTurnDatabase, readRows } from "./turn-database.js";
import { usageRoots } from "./usage-environment.js";

interface SourceOptions {
  env: NodeJS.ProcessEnv;
  home: string;
  signal?: AbortSignal;
  warn?: (message: string) => void;
}

async function children(root: string) {
  try {
    return await readdir(root, { withFileTypes: true });
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return [];
    throw error;
  }
}

/** An explicit override replaces discovery, including T3 profiles. */
async function conversationDirs({ env, home }: SourceOptions): Promise<string[]> {
  const configured = usageRoots(env.ANTIGRAVITY_DATA_DIR, home, []);
  if (configured.length > 0) {
    return Promise.all(configured.map(async (root) => {
      const nested = join(root, "conversations");
      return (await stat(nested).catch(() => undefined))?.isDirectory() ? nested : root;
    }));
  }

  const roots = ["antigravity", "antigravity-cli", "antigravity-ide", "antigravity-backup", "antigravity-acp"]
    .map((name) => join(home, ".gemini", name));
  roots.push(join(home, ".config", "antigravity"));
  if (env.XDG_CONFIG_HOME) roots.push(join(env.XDG_CONFIG_HOME, "antigravity"));

  async function profiles(parent: string, suffix = "") {
    for (const entry of await children(parent)) {
      if (entry.isDirectory() || entry.isSymbolicLink()) roots.push(join(parent, entry.name, suffix));
    }
  }

  const t3Homes = new Set([join(home, ".t3"), env.T3CODE_HOME]);
  for (const t3 of t3Homes) {
    if (!t3) continue;
    for (const mode of ["userdata", "dev"]) {
      await profiles(join(t3, mode, "providers", "antigravity"), "antigravity-acp");
    }
  }
  const config = process.platform === "darwin" ? join(home, "Library", "Application Support")
    : process.platform === "win32" ? env.APPDATA ?? join(home, "AppData", "Roaming")
    : env.XDG_CONFIG_HOME ?? join(home, ".config");
  await profiles(join(config, "orca", "agy-sessions"));
  if (env.ORCA_USER_DATA_PATH) await profiles(join(env.ORCA_USER_DATA_PATH, "agy-sessions"));
  await profiles(join(home, ".gemini", "sessions"));
  return roots.map((root) => join(root, "conversations"));
}

// Read a few protobuf fields without deserializing prompts or tool payloads.
// Unknown fields are skipped by wire length. Unsupported records stay Reported.
const MAX_METADATA_BYTES = 8 * 1024 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true });
type Message = Partial<Record<number, number | Uint8Array>>;
function fields(blob: Uint8Array, wanted: number[]): Message {
  let offset = 0;
  function integer() {
    let value = 0;
    for (let shift = 0; shift <= 63 && offset < blob.length; shift += 7) {
      const byte = blob[offset++]!;
      if (shift === 63 && byte > 1) break;
      value += (byte & 127) * 2 ** shift;
      if (byte < 128) return value;
    }
    throw new Error("Invalid agy metadata integer");
  }

  const result: Message = {};
  while (offset < blob.length) {
    const tag = integer();
    const id = Math.floor(tag / 8);
    if (!id || id > 0x1fffffff) throw new Error("Invalid agy metadata tag");
    switch (tag % 8) {
      case 0: {
        const value = integer();
        if (wanted.includes(id)) {
          if (!Number.isSafeInteger(value)) throw new Error("Invalid agy metadata counter");
          result[id] = value;
        }
        break;
      }
      case 1: offset += 8; break;
      case 2: {
        const size = integer();
        if (wanted.includes(id)) result[id] = blob.subarray(offset, offset + size);
        offset += size;
        break;
      }
      case 5: offset += 4; break;
      default: throw new Error("Unsupported agy metadata field");
    }
    if (offset > blob.length) throw new Error("Truncated agy metadata");
  }
  return result;
}

function counter(field: Message[number]): number {
  return typeof field === "number" ? field : 0;
}

function submessage(field: Message[number], wanted: number[]): Message {
  return field instanceof Uint8Array ? fields(field, wanted) : {};
}

/** The provider response ID survives a copied database and a retry mirror. */
function responseHash(field: Message[number]): string | undefined {
  if (!(field instanceof Uint8Array) || !field.length || field.length > 1024) return;
  if (!utf8.decode(field).trim()) return;
  return createHash("sha256").update("antigravity:").update(field).digest("hex");
}

type Counters = Omit<RuntimeTurn, "hash">;

/** Only for joining agy steps to T3 locally. A database filename is a native thread ID. */
export function antigravityThreadKey(session: string): string {
  return createHash("sha256").update("t3-agy-thread-v1:").update(session).digest("hex");
}

/** The runtime record hash of one response, from its receipt hash. The server derives the same. */
export function antigravityRuntimeHash(receipt: string): string {
  return createHash("sha256").update("t3-agy-v1:").update(receipt).digest("hex");
}

interface ResponseStep {
  at: number;
  model: string;
  modelId: number;
  turn: RuntimeTurn;
}

export type AntigravityIndex = Map<string, ResponseStep[]>;

interface ModelDetails extends Counters {
  receipts: Set<string>;
  responses: Array<ResponseStep & { thread: string }>;
}

type Days = Map<string, Map<string, ModelDetails>>;

function scanDatabase(db: DatabaseSync, days: Days, seen: Set<string>, thread: string, signal?: AbortSignal) {
  db.exec("PRAGMA trusted_schema = OFF; BEGIN");
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='steps'").get()) return;

  // A routine sync needs a small window. Inspect the lean step metadata
  // first so we can skip the much larger generations in older conversations.
  const pending = new Map<string, Counters & { day: string; at: number; modelId: number }>();
  const steps = db.prepare(
    "SELECT CASE WHEN length(metadata) <= ? THEN metadata END AS metadata FROM steps WHERE metadata IS NOT NULL",
  );
  for (const { metadata } of readRows(steps, MAX_METADATA_BYTES)) {
    signal?.throwIfAborted();
    if (!(metadata instanceof Uint8Array)) throw new Error("Unreadable agy step");
    const step = fields(metadata, [1, 8, 9]);
    const usage = submessage(step[9], [1, 2, 3, 4, 5, 9, 10, 11]);
    const hash = responseHash(usage[11]);
    if (!hash || seen.has(hash)) continue;
    const stamp = submessage(step[8] ?? step[1], [1, 2]);
    const time = counter(stamp[1]);
    if (!time || time > 253402300799) continue;
    const day = new Date(time * 1000).toISOString().slice(0, 10);
    if (!days.has(day)) continue;
    const reasoningTokens = counter(usage[9]);
    const outputTokens = Math.max(counter(usage[10]), counter(usage[3]) - reasoningTokens);
    const inputTokens = counter(usage[2]);
    const cacheWriteTokens = counter(usage[4]);
    const cachedInputTokens = counter(usage[5]);
    if (!inputTokens && !cacheWriteTokens && !cachedInputTokens && !outputTokens && !reasoningTokens) continue;
    const nanos = counter(stamp[2]);
    const at = nanos < 1_000_000_000 ? time * 1000 + Math.floor(nanos / 1_000_000) : NaN;
    pending.set(hash, {
      day, at, modelId: counter(usage[1]), inputTokens, cacheWriteTokens, cachedInputTokens, outputTokens, reasoningTokens,
    });
  }
  if (!pending.size) return;

  // Newer agy records the model on the generation, and its UTC time on
  // the step. Match by response ID. An occasional step without a generation
  // can still use a model ID with exactly one observed name in this database.
  const names = new Map<string, string>();
  const aliases = new Map<number, string | null>();
  const generations = db.prepare(
    "SELECT CASE WHEN length(data) <= ? THEN data END AS data FROM gen_metadata WHERE data IS NOT NULL",
  );
  for (const { data } of readRows(generations, MAX_METADATA_BYTES)) {
    signal?.throwIfAborted();
    if (!(data instanceof Uint8Array)) throw new Error("Unreadable agy generation");
    const chat = submessage(fields(data, [1])[1], [4, 19, 21]);
    const usage = submessage(chat[4], [1, 11]);
    const hash = responseHash(usage[11]);
    const raw = chat[19] ?? chat[21];
    if (!hash || !(raw instanceof Uint8Array) || !raw.length || raw.length > 256) continue;
    const model = utf8.decode(raw);
    if (pending.has(hash)) names.set(hash, model);
    const id = counter(usage[1]);
    if (id) aliases.set(id, aliases.has(id) && aliases.get(id) !== model ? null : model);
  }

  for (const [hash, { day, at, modelId, ...step }] of pending) {
    const models = days.get(day)!;
    const model = names.get(hash) ?? aliases.get(modelId);
    if (!model) continue;
    seen.add(hash);
    const totals = models.get(model) ?? {
      inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0,
      receipts: new Set<string>(), responses: [],
    };
    totals.inputTokens += step.inputTokens;
    totals.cachedInputTokens += step.cachedInputTokens;
    totals.cacheWriteTokens += step.cacheWriteTokens;
    totals.outputTokens += step.outputTokens;
    totals.reasoningTokens += step.reasoningTokens;
    totals.receipts.add(hash);
    if (Number.isFinite(at)) {
      totals.responses.push({ thread, at, model, modelId, turn: { hash: antigravityRuntimeHash(hash), ...step } });
    }
    models.set(model, totals);
  }
}

function matches(rows: UsageAggregate[], models: Map<string, ModelDetails>): boolean {
  if (rows.length !== models.size) return false;
  let total = 0;
  for (const row of rows) {
    const found = models.get(row.model);
    if (!found || row.inputTokens !== found.inputTokens || row.cachedInputTokens !== found.cachedInputTokens ||
      row.cacheWriteTokens !== found.cacheWriteTokens || row.outputTokens !== found.outputTokens) return false;
    total += row.inputTokens + row.cachedInputTokens + row.cacheWriteTokens + row.outputTokens + found.reasoningTokens;
  }
  return total > 0 && rows.every((row) => row.agentTotalTokens === total);
}

/**
 * A changing database, unsupported alias, missing ID or unaccounted retry
 * must never promote partial evidence or displace a complete synced reading.
 */
export async function supplementAntigravity(
  aggregates: UsageAggregate[],
  receipts: ReceiptIndex,
  options: SourceOptions,
): Promise<AntigravityIndex> {
  const { signal, warn } = options;
  const index: AntigravityIndex = new Map();
  const byDay = new Map<string, UsageAggregate[]>();
  for (const row of aggregates) {
    if (row.provider === "antigravity") {
      const daily = byDay.get(row.day) ?? [];
      daily.push(row);
      byDay.set(row.day, daily);
    }
  }
  if (!byDay.size) return index;
  signal?.throwIfAborted();
  const days: Days = new Map([...byDay.keys()].map((day) => [day, new Map()]));
  const files = new Set<string>();
  const seen = new Set<string>();
  try {
    for (const dir of await conversationDirs(options)) {
      signal?.throwIfAborted();
      for (const entry of await children(dir)) {
        if (!entry.isFile() || !entry.name.endsWith(".db")) continue;
        const path = await realpath(join(dir, entry.name));
        if (files.has(path)) continue;
        files.add(path);
        const db = openTurnDatabase(path);
        try {
          scanDatabase(db, days, seen, antigravityThreadKey(basename(path, ".db")), signal);
        } finally {
          db.close();
        }
      }
    }
  } catch {
    signal?.throwIfAborted();
    days.clear();
  }

  let incomplete = 0;
  for (const [day, rows] of byDay) {
    const models = days.get(day);
    const coherent = models && matches(rows, models);
    if (!coherent) incomplete++;
    for (const row of rows) {
      const key = receiptKey(day, "antigravity", row.model);
      const detail = coherent ? models.get(row.model) : undefined;
      delete row.agentTotalTokens;
      if (detail) {
        row.reasoningTokens = detail.reasoningTokens;
        receipts.set(key, detail.receipts);
        for (const { thread, ...step } of detail.responses) {
          const responses = index.get(thread);
          if (responses) responses.push(step);
          else index.set(thread, [step]);
        }
      } else {
        row.onlyIfMissing = true;
        receipts.delete(key);
      }
    }
  }
  if (incomplete) {
    const span = incomplete === 1 ? "one day" : `${incomplete} days`;
    warn?.(`Antigravity receipts could not be matched for ${span}. Existing verified rows are protected. Multi-model reasoning may be incomplete.`);
  }
  for (const responses of index.values()) responses.sort((a, b) => a.at - b.at);
  return index;
}

/** The matched responses, in the form live reports confirm. */
export function antigravityCalls(index: AntigravityIndex): TranscriptCall[] {
  // agy write accounting has not been validated against a nonzero sample.
  return [...index.values()].flat().filter(({ turn }) => turn.cacheWriteTokens === 0)
    .map(({ at, model, turn: { hash, ...counters } }) => ({
      provider: "antigravity", day: new Date(at).toISOString().slice(0, 10), at, model, nativeModel: model,
      source: hash, id: hash, counters,
    }));
}
