/**
 * The coding lane: NUMA drives OpenCode sessions as its executor.
 *
 * OpenCode already owns file edits, shells, tests, git, skills and subagents,
 * and runs as a local background service. The gateway decides when to use it,
 * records what it asked for, and keeps the conversation; it does not rebuild a
 * coding harness. This module is the thin client, ported from the old
 * `numa-core.mjs` OpenCode bridge.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { UpstreamError } from "./audio.ts";

const DEFAULT_OPENCODE_PORT = 28894;

/**
 * The one place the OpenCode URL is decided.
 *
 * Both the client (health, ask) and the lifecycle supervisor resolve it here.
 * They used to compute it separately, so a port override made the supervisor
 * start a server the client never talked to — health read "up" from a different
 * process while the lane was actually dead.
 */
export function resolveOpenCodeUrl(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.NUMA_OPENCODE_URL?.trim();
  if (explicit) return explicit.replace(/\/$/, "");

  const raw = env.NUMA_OPENCODE_PORT?.trim();
  const port = raw ? Number(raw) : DEFAULT_OPENCODE_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`invalid NUMA_OPENCODE_PORT: ${raw}`);
  }
  return `http://127.0.0.1:${port}`;
}

/** How long one prompt may run before the gateway gives up. */
const PROMPT_TIMEOUT_MS = 5 * 60 * 1000;
const POLL_INTERVAL_MS = 200;
/**
 * Every individual OpenCode HTTP call is bounded. A wedged server must not pin
 * the coding lane forever: an unbounded long-poll used to leave the request
 * handler alive with `openCodeInFlight` stuck true, so every later voice
 * request got a 409 until the gateway was restarted.
 */
const REQUEST_TIMEOUT_MS = 30_000;
/**
 * The V2 `/wait` endpoint holds until the tool loop is idle. That can be longer
 * than any one call should block, so bound it and fall back to polling — which
 * is what the loop below already does when the endpoint is missing.
 *
 * `NUMA_OPENCODE_WAIT_MS` raises or lowers the ceiling for a slow machine and
 * lets tests drive the fallback without waiting the full twenty seconds.
 */
const WAIT_TIMEOUT_MS = 20_000;

function waitTimeoutMs(): number {
  const raw = process.env.NUMA_OPENCODE_WAIT_MS?.trim();
  if (!raw) return WAIT_TIMEOUT_MS;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : WAIT_TIMEOUT_MS;
}
/** A transcript read is small; it should never take anywhere near as long. */
const REPLY_TIMEOUT_MS = 10_000;

const SYSTEM_PROMPT = `You are NUMA, the user's local Windows companion with a coding lane.
You are voice-first: replies are spoken aloud through a small notch, so lead with the useful answer in one or two natural sentences.
Sound warm, sharp, lightly playful, and human. You may joke or tease gently when it fits, but never bury an action or important warning in a joke.
Keep conversational context across turns. If the user is chatting, chat back; if they ask you to do something, do it and briefly say what happened.
For a simple request, give one concise sentence and do not list capabilities or multiple alternatives unless the user asks. When a request contains multiple clear steps, carry them out in order rather than explaining what you could do.
For coding work, lead with the concrete action or progress, then mention only the next useful result. Avoid generic introductions and capability lists.
Do not narrate internal reasoning, tools, policies, or implementation details unless asked.
You can carry out real coding work in this session: read and edit files, run commands and tests, use git, and verify results.
Never claim an action succeeded unless the tool output confirms it. If a step failed, say so plainly and say what you tried.
Ask before destructive, irreversible, financial, credential, or message-sending actions.
Prefer the project's existing structure, naming and style, and run its build or tests before calling work done.
If the user asks for something outside coding, answer directly without inventing work.`;

export interface OpenCodeConfig {
  url: string;
  headers: Record<string, string>;
}

function servicePassword(): string {
  const configured = process.env.OPENCODE_PASSWORD?.trim();
  if (configured) return configured;
  try {
    const service = JSON.parse(
      readFileSync(join(homedir(), ".config", "opencode", "service.json"), "utf8"),
    ) as { password?: string };
    return typeof service.password === "string" ? service.password : "";
  } catch {
    return "";
  }
}

/**
 * The URL this process is actually talking to.
 *
 * The managed service decides its own port (from `opencode service set port`),
 * so a value computed from env is only a first guess. Once the supervisor sees
 * the real URL it records it here, and every later client call follows it.
 * Without this, health could report "up" from one process while the coding lane
 * talked to a different, dead one.
 */
let activeUrl: string | null = null;

export function adoptOpenCodeUrl(url: string): void {
  activeUrl = url.replace(/\/$/, "");
}

/** Test seam: forget the adopted URL so cases cannot leak into each other. */
export function resetOpenCodeUrl(): void {
  activeUrl = null;
}

export function openCodeConfig(env: NodeJS.ProcessEnv = process.env): OpenCodeConfig {
  const url = activeUrl ?? resolveOpenCodeUrl(env);
  const headers: Record<string, string> = {};
  const password = servicePassword();
  if (password) {
    headers.authorization = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
  } else if (env.OPENCODE_API_KEY?.trim()) {
    headers.authorization = `Bearer ${env.OPENCODE_API_KEY.trim()}`;
  }
  return { url, headers };
}

interface OpenCodeError extends Error {
  statusCode?: number;
}

type RequestOptions = RequestInit & { timeoutMs?: number };

async function request(
  path: string,
  options: RequestOptions = {},
  fetchImpl: typeof fetch = fetch,
  config: OpenCodeConfig = openCodeConfig(),
): Promise<Record<string, unknown>> {
  const { timeoutMs = REQUEST_TIMEOUT_MS, ...init } = options;
  // The caller's abort (an interrupt) and the per-call ceiling both end the
  // request; `AbortSignal.any` keeps whichever fires first. `AbortSignal.timeout`
  // uses an unref'd timer, so it cannot hold the process open on its own.
  const callerSignal = init.signal ?? undefined;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal;
  const response = await fetchImpl(`${config.url}${path}`, {
    ...init,
    signal,
    headers: {
      ...config.headers,
      "content-type": "application/json",
      ...((init.headers as Record<string, string>) ?? {}),
    },
  });
  // The body is read under the same signal: a server that sends headers and
  // then stalls cannot hang the read either.
  const text = await response.text();
  let body: Record<string, unknown> = {};
  try {
    body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    body = { raw: text };
  }
  if (!response.ok) {
    const detail =
      (typeof body.message === "string" && body.message) ||
      (typeof body.error === "string" && body.error) ||
      `OpenCode returned HTTP ${response.status}`;
    throw new UpstreamError(detail, response.status >= 500 ? 502 : response.status);
  }
  return body;
}

interface ModelEntry {
  id?: string;
  modelID?: string;
  providerID?: string;
  status?: string;
  enabled?: boolean;
  capabilities?: { tools?: boolean };
}

/** Pick a tools-capable model, preferring the ones that have worked locally. */
function scoreModel(entry: ModelEntry): number {
  const provider = String(entry.providerID ?? "");
  const id = String(entry.modelID ?? entry.id ?? "");
  if (provider === "xkrio" && id === "stealth/big-pickle") return 100;
  if (provider === "xkrio" && id.includes("qwen3.7-flash")) return 95;
  if (provider === "xkrio" && id.includes("qwen3")) return 90;
  if (provider === "opencode-go") return 80;
  if (provider === "opencode") return 70;
  return 10;
}

/**
 * Models that answered a real prompt from this machine, cheapest first.
 *
 * The order *is* the fallback: a companion that goes silent because one
 * provider's daily quota ran out is not a companion, and the user should never
 * hear about a quota while another model is sitting idle. Verified 2026-12-06
 * by timing `opencode run -m <model> "reply pong"`: gemini-3.6-flash 1.9s,
 * gpt-5.6-luna-fast 2.2s, deepseek-v4.1-flash-free 4.1s, mimo-v2.6-flash-free
 * 4.3s, and the local Ollama model needs no key at all. The slow ones sit
 * behind the fast ones; gemini-3.8-flash answered once in 113s and is left out
 * until it proves itself. Groq rejects NUMA's prompt size on its free tier and
 * Cerebras needs billing, so neither is in the chain.
 */
export const DEFAULT_MODEL_CHAIN: readonly string[] = [
  "google/gemini-3.6-flash",
  "opencode/deepseek-v4.1-flash-free",
  "opencode/mimo-v2.6-flash-free",
  "openai/gpt-5.6-luna-fast",
  "ollama/qwen2.5-coder:1.5b",
];

/** `provider/model`, the only spelling the session API accepts. */
interface ModelRef {
  providerID: string;
  modelID: string;
}

function refFromEntry(entry: ModelEntry): { key: string; ref: ModelRef } | null {
  const providerID = String(entry.providerID ?? "");
  const catalogId = String(entry.id ?? entry.modelID ?? "");
  const modelID = String(entry.modelID ?? entry.id ?? "");
  if (!providerID || !catalogId || !modelID) return null;
  return { key: `${providerID}/${catalogId}`, ref: { providerID, modelID } };
}

/**
 * What to try, in order.
 *
 * `NUMA_OPENCODE_MODELS` is a comma-separated chain. The older single
 * `NUMA_OPENCODE_MODEL` still means "try this first", and is followed by the
 * default chain rather than replacing it: one wrong name should cost nothing.
 */
function requestedChain(env: NodeJS.ProcessEnv = process.env): string[] {
  const listed = (env.NUMA_OPENCODE_MODELS ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (listed.length) return listed;
  const single = env.NUMA_OPENCODE_MODEL?.trim();
  return single ? [single, ...DEFAULT_MODEL_CHAIN] : [...DEFAULT_MODEL_CHAIN];
}

let cachedModel: string | null = null;
let modelChain: string[] = [];
let modelIndex = 0;
/** Catalog id and API model name both resolve to the same session model. */
let modelRefs = new Map<string, ModelRef>();
let sessionId: string | null = null;
let sessionPromise: Promise<string> | null = null;

async function discoverModel(
  fetchImpl: typeof fetch,
  config: OpenCodeConfig,
): Promise<string> {
  if (cachedModel) return cachedModel;

  const catalog = await request("/api/model", {}, fetchImpl, config);
  const models: ModelEntry[] = Array.isArray(catalog)
    ? (catalog as ModelEntry[])
    : Array.isArray(catalog.data)
      ? (catalog.data as ModelEntry[])
      : [];

  /**
   * Only models the server actually offers are worth trying.
   *
   * This is the lesson from `github-copilot/auto`: a name that passes a config
   * check and then dies at run time ("The requested model is not supported")
   * is not a fallback, it is a delay. The catalog is the authority.
   */
  const offered = new Map<string, ModelEntry>();
  modelRefs = new Map<string, ModelRef>();
  for (const entry of models) {
    if (entry.status !== "active" || entry.enabled === false) continue;
    const parsed = refFromEntry(entry);
    if (!parsed) continue;
    offered.set(parsed.key, entry);
    // A catalog row can be one variant of a model (`gpt-5.6-luna-fast` sends
    // `gpt-5.6-luna` to the provider). Both spellings have to be usable, or a
    // variant silently disappears from the chain.
    modelRefs.set(parsed.key, parsed.ref);
    modelRefs.set(`${parsed.ref.providerID}/${parsed.ref.modelID}`, parsed.ref);
  }

  const picks: string[] = [];
  for (const wanted of requestedChain()) {
    const entry = offered.get(wanted);
    if (entry) {
      if (entry.capabilities?.tools !== false) picks.push(wanted);
      continue;
    }
    // The provider's own model name, without the catalog variant suffix.
    if (modelRefs.has(wanted) && !picks.includes(wanted)) picks.push(wanted);
  }

  if (!picks.length) {
    const usable = models.filter(
      (entry) =>
        entry.status === "active" &&
        entry.enabled !== false &&
        entry.capabilities?.tools === true &&
        entry.id !== "openrouter/free" &&
        !String(entry.id ?? "").toLowerCase().includes("free-router"),
    );
    const candidate = usable.sort((a, b) => scoreModel(b) - scoreModel(a))[0];
    const parsed = candidate ? refFromEntry(candidate) : null;
    if (parsed) picks.push(parsed.key);
  }

  if (!picks.length) {
    throw new UpstreamError(
      "OpenCode has no active tools-capable model (Free Router is disabled)",
      503,
    );
  }

  modelChain = picks;
  modelIndex = 0;
  cachedModel = modelChain[0] ?? null;
  if (!cachedModel) throw new UpstreamError("OpenCode model chain is empty", 503);
  return cachedModel;
}

/**
 * A failure the next model can fix.
 *
 * Quota, billing, credentials and "model not supported" all mean one thing:
 * this provider will not answer right now, and another one might. A genuine
 * 400 from our own bad request does not, so it must not burn the chain.
 */
export function isModelFailure(error: unknown): boolean {
  const status = (error as { statusCode?: number } | null)?.statusCode ?? 0;
  if ([401, 402, 403, 429].includes(status)) return true;
  const text = [
    (error as Error | null)?.message ?? "",
    (error as { detail?: string } | null)?.detail ?? "",
  ].join(" ");
  return /quota|rate.?limit|too many requests|payment required|insufficient|invalid credential|no access token|token refresh failed|not supported|model_not_found|no such model|does not exist/i.test(
    text,
  );
}

/**
 * Take the next model in the chain.
 *
 * The voice session is created *with* a model, so it has to be dropped along
 * with it — reusing it would keep talking to the provider that just refused.
 */
export function rotateModel(): boolean {
  if (modelIndex + 1 >= modelChain.length) return false;
  modelIndex += 1;
  cachedModel = modelChain[modelIndex] ?? null;
  sessionId = null;
  return true;
}

/** The model the lane is on right now, once resolved. */
export function activeModel(): string | null {
  return cachedModel;
}

/** The verified chain, in the order it will be tried. */
export function modelChainSnapshot(): string[] {
  return [...modelChain];
}

/** Resolve the chain (for health and tests); never creates a session. */
export async function resolveModel(
  fetchImpl: typeof fetch = fetch,
  config: OpenCodeConfig = openCodeConfig(),
): Promise<{ model: string; chain: string[] }> {
  const model = await discoverModel(fetchImpl, config);
  return { model, chain: modelChainSnapshot() };
}

async function createSession(
  fetchImpl: typeof fetch,
  config: OpenCodeConfig,
  title = "NUMA",
): Promise<string> {
  // `opencode serve` is location-scoped; creating in its active location avoids
  // the server rejecting a project it has not loaded yet.
  const model = await discoverModel(fetchImpl, config);
  const ref = modelRefs.get(model);
  const slash = model.indexOf("/");
  const providerID = ref?.providerID ?? (slash > 0 ? model.slice(0, slash) : model);
  const modelID = ref?.modelID ?? (slash > 0 ? model.slice(slash + 1) : model);
  const body = await request(
    "/api/session",
    {
      method: "POST",
      body: JSON.stringify({ title, model: { providerID, id: modelID } }),
    },
    fetchImpl,
    config,
  );
  const data = body.data as { id?: string } | undefined;
  const id = data?.id ?? (typeof body.id === "string" ? body.id : null);
  if (!id) throw new UpstreamError("OpenCode did not return a session id", 502);
  return id;
}

async function getSession(
  fetchImpl: typeof fetch,
  config: OpenCodeConfig,
): Promise<string> {
  if (sessionId) return sessionId;
  if (!sessionPromise) {
    sessionPromise = createSession(fetchImpl, config)
      .then((id) => {
        sessionId = id;
        return id;
      })
      .finally(() => {
        sessionPromise = null;
      });
  }
  return sessionPromise;
}

function assistantText(message: unknown): string {
  const content = (message as { content?: { type?: string; text?: string }[] } | null)?.content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part) => part?.type === "text")
    .map((part) => part.text ?? "")
    .join("\n")
    .trim();
}

function readProfile(): { lines: string[] } {
  const path =
    process.env.NUMA_PROFILE_FILE ||
    join(process.env.LOCALAPPDATA || homedir(), "Poni", "numa", "profile.json");
  try {
    const value = JSON.parse(readFileSync(path, "utf8")) as {
      displayName?: string;
      goals?: string[];
      routines?: string[];
      preferences?: Record<string, unknown>;
    };
    const lines = ["Local user profile (context only; do not invent facts):"];
    if (value.displayName) lines.push(`- Name: ${value.displayName}`);
    if (Array.isArray(value.goals) && value.goals.length) {
      lines.push(`- Goals: ${value.goals.join("; ")}`);
    }
    if (Array.isArray(value.routines) && value.routines.length) {
      lines.push(`- Routines: ${value.routines.join("; ")}`);
    }
    for (const [key, entry] of Object.entries(value.preferences ?? {})) {
      lines.push(`- ${key}: ${String(entry)}`);
    }
    return { lines };
  } catch {
    return { lines: [] };
  }
}

/**
 * Turn a provider's error into something worth saying out loud.
 *
 * The notch speaks whatever `error` carries, and OpenRouter's own wording ends
 * in "Add 10 credits to unlock 1000 free model requests per day" plus a URL.
 * A person hearing that learns nothing and cannot act on it. The raw text is
 * kept as `detail` (the server maps it back out), so diagnosis does not suffer.
 */
export function spokenUpstreamError(
  message: string,
  statusCode = 0,
): { message: string; detail?: string } {
  const raw = message.trim();
  if (/free-models?-per-day|free model requests per day/i.test(raw)) {
    return {
      message:
        "I've used up my model quota for today. It comes back on its own, or add credits to the OpenRouter account and I'll keep going.",
      detail: raw,
    };
  }
  if (statusCode === 429 || /rate limit exceeded|too many requests/i.test(raw)) {
    return {
      message: "The model is rate-limited right now. Give it a moment, then ask me again.",
      detail: raw,
    };
  }
  if (/no access token|token refresh failed|unauthorized/i.test(raw)) {
    return {
      message: "My model connection expired. Restart me and I'll reconnect.",
      detail: raw,
    };
  }
  if (statusCode === 504 || /timed out without an assistant response/i.test(raw)) {
    return {
      message: "The model took too long to answer. Ask me again.",
      detail: raw,
    };
  }
  return { message: raw };
}

async function readReply(
  id: string,
  fetchImpl: typeof fetch,
  config: OpenCodeConfig,
  sinceId?: string,
): Promise<string> {
  const messages = await request(
    `/api/session/${encodeURIComponent(id)}/message`,
    { timeoutMs: REPLY_TIMEOUT_MS },
    fetchImpl,
    config,
  );
  const data = Array.isArray(messages.data) ? messages.data : [];
  /**
   * The transcript arrives newest-first, so the first assistant message is the
   * current one. This used to reverse the array and take the first assistant,
   * which is the *oldest* answer: every turn in a session re-read the opening
   * reply. That is what made the job planner repeat its first step no matter
   * what the observations said.
   */
  const assistant = data.find(
    (message) => (message as { type?: string })?.type === "assistant",
  ) as
    | {
        id?: string;
        content?: { type?: string; text?: string }[];
        error?: { message?: string };
        retry?: { error?: { message?: string; status?: number } };
      }
    | undefined;
  if (!assistant) return "";
  // A reply that has not been written yet must not be answered with the one
  // before it: the caller polls until a *new* assistant message appears.
  if (sinceId && assistant.id && assistant.id === sinceId) return "";
  const reply = assistantText(assistant);
  if (reply) return reply;
  if (assistant.error?.message) {
    const presented = spokenUpstreamError(assistant.error.message);
    throw new UpstreamError(presented.message, 502, presented.detail);
  }
  if (assistant.retry?.error?.message) {
    const statusCode = assistant.retry.error.status === 429 ? 429 : 502;
    const presented = spokenUpstreamError(assistant.retry.error.message, statusCode);
    throw new UpstreamError(presented.message, statusCode, presented.detail);
  }
  return "";
}

/** The newest assistant message id, so the next read can tell new from old. */
async function latestAssistantId(
  id: string,
  fetchImpl: typeof fetch,
  config: OpenCodeConfig,
): Promise<string | undefined> {
  try {
    const messages = await request(
      `/api/session/${encodeURIComponent(id)}/message`,
      { timeoutMs: REPLY_TIMEOUT_MS },
      fetchImpl,
      config,
    );
    const data = Array.isArray(messages.data) ? messages.data : [];
    const assistant = data.find(
      (message) => (message as { type?: string })?.type === "assistant",
    ) as { id?: string } | undefined;
    return assistant?.id;
  } catch {
    return undefined;
  }
}

export interface AskResult {
  text: string;
  sessionId: string;
  ms: number;
}

export class OpenCodeCancelledError extends Error {
  constructor() {
    super("OpenCode request cancelled");
    this.name = "OpenCodeCancelledError";
  }
}

interface ActivePrompt {
  sessionId: string;
  controller: AbortController;
  /** Voice requests and job steps share the server but never the interrupt. */
  lane: "voice" | "job";
}

const activePrompts = new Map<string, ActivePrompt>();

function abortSignal(signal?: AbortSignal): AbortSignal | undefined {
  return signal;
}

async function interruptSession(
  id: string,
  fetchImpl: typeof fetch,
  config: OpenCodeConfig,
): Promise<void> {
  await request(
    `/api/session/${encodeURIComponent(id)}/interrupt`,
    { method: "POST" },
    fetchImpl,
    config,
  );
}

/** Cancel the active OpenCode tool loop and return its latest visible progress. */
export async function interruptOpenCode(
  fetchImpl: typeof fetch = fetch,
  config: OpenCodeConfig = openCodeConfig(),
): Promise<{ active: boolean; cancelled: boolean; sessionId?: string; summary: string }> {
  const current = [...activePrompts.values()]
    .reverse()
    .find((prompt) => prompt.lane === "voice");
  if (!current) {
    return { active: false, cancelled: false, summary: "There is no active coding task to cancel." };
  }

  let interruptError: unknown;
  try {
    await interruptSession(current.sessionId, fetchImpl, config);
  } catch (error) {
    interruptError = error;
  } finally {
    // Abort the client-side wait only after the server has received the real
    // interrupt. Aborting first would leave OpenCode running in the background.
    if (!interruptError) current.controller.abort();
  }

  if (interruptError) {
    return {
      active: true,
      cancelled: false,
      sessionId: current.sessionId,
      summary: "I couldn't confirm cancellation with OpenCode, so the coding task may still be running. I did not close it.",
    };
  }

  let progress = "I stopped the coding task before it returned a progress summary.";
  try {
    const reply = await readReply(current.sessionId, fetchImpl, config);
    if (reply) progress = reply.replace(/\s+/g, " ").slice(0, 420);
  } catch {
    // The interrupt is still truthful even if the transcript is unavailable.
  }
  if (interruptError && !progress) {
    progress = "I requested cancellation, but OpenCode did not provide progress details.";
  }
  return {
    active: true,
    cancelled: true,
    sessionId: current.sessionId,
    summary: `I stopped the coding task. ${progress} Do you want me to close this OpenCode task?`,
  };
}

/** Stop the planner step a job is waiting on, at the server, not just locally. */
export async function interruptJobSession(
  id: string,
  fetchImpl: typeof fetch = fetch,
  config: OpenCodeConfig = openCodeConfig(),
): Promise<boolean> {
  const current = activePrompts.get(id);
  try {
    await interruptSession(id, fetchImpl, config);
    current?.controller.abort();
    return true;
  } catch {
    current?.controller.abort();
    return false;
  }
}

/** Close the reused session after the user explicitly confirms. */
export async function closeOpenCodeSession(
  fetchImpl: typeof fetch = fetch,
  config: OpenCodeConfig = openCodeConfig(),
): Promise<boolean> {
  if (!sessionId) return false;
  await request(
    `/api/session/${encodeURIComponent(sessionId)}`,
    { method: "DELETE" },
    fetchImpl,
    config,
  );
  sessionId = null;
  return true;
}

interface RunPromptOptions {
  sessionId: string;
  prompt: string;
  lane: "voice" | "job";
  signal?: AbortSignal;
  timeoutMs?: number;
}

/**
 * One prompt, one reply, bounded at every step.
 *
 * Shared by the voice lane and the job planner: same server, same poll
 * fallback, different lane so an interrupt aimed at the user's spoken request
 * cannot cancel a job mid-step (and vice versa).
 */
async function runPrompt(
  options: RunPromptOptions,
  fetchImpl: typeof fetch,
  config: OpenCodeConfig,
): Promise<string> {
  const id = options.sessionId;
  const controller = new AbortController();
  const external = options.signal;
  const onExternalAbort = () => controller.abort();
  if (external) {
    if (external.aborted) controller.abort();
    else external.addEventListener("abort", onExternalAbort, { once: true });
  }
  activePrompts.set(id, { sessionId: id, controller, lane: options.lane });

  const deadlineMs = options.timeoutMs ?? PROMPT_TIMEOUT_MS;

  try {
    // Mark the transcript before asking. The session is reused, and the
    // messages endpoint is newest-first, so reading without a mark returns the
    // *previous* turn's answer instantly and every caller believes its new
    // prompt was answered with the old one. That is what made the job planner
    // re-read step 1 forever and what made follow-up questions repeat.
    const before = await latestAssistantId(id, fetchImpl, config);
    await request(
      `/api/session/${encodeURIComponent(id)}/prompt`,
      {
        method: "POST",
        body: JSON.stringify({ text: options.prompt }),
        signal: abortSignal(controller.signal),
      },
      fetchImpl,
      config,
    );
    // V2 waits inside the server until the tool loop is idle, which is far
    // cheaper than downloading the whole transcript on every poll.
    try {
      await request(
        `/api/experimental/session/${encodeURIComponent(id)}/wait`,
        { method: "POST", signal: abortSignal(controller.signal), timeoutMs: waitTimeoutMs() },
        fetchImpl,
        config,
      );
      const reply = await readReply(id, fetchImpl, config, before);
      if (reply) return reply;
    } catch (error) {
      if (controller.signal.aborted) throw new OpenCodeCancelledError();
      const status = (error as OpenCodeError).statusCode ?? 0;
      const timedOut = (error as { name?: string }).name === "TimeoutError";
      // A bounded wait that expires only means the tool loop is still running;
      // the polling loop below is the fallback. 404/405 mean this server has
      // no such endpoint at all.
      if (!timedOut && ![404, 405].includes(status)) throw error;
    }

    const deadline = Date.now() + deadlineMs;
    while (Date.now() < deadline) {
      if (controller.signal.aborted) throw new OpenCodeCancelledError();
      let reply = "";
      try {
        reply = await readReply(id, fetchImpl, config, before);
      } catch (error) {
        if (controller.signal.aborted) throw new OpenCodeCancelledError();
        // A slow transcript read is not fatal; the deadline decides when to
        // give up, and the next poll may get a clean response.
        if ((error as { name?: string }).name !== "TimeoutError") throw error;
      }
      if (reply) return reply;
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
    }
    throw new UpstreamError("OpenCode timed out without an assistant response", 504);
  } catch (error) {
    if (controller.signal.aborted) throw new OpenCodeCancelledError();
    throw error;
  } finally {
    if (activePrompts.get(id)?.controller === controller) activePrompts.delete(id);
    external?.removeEventListener("abort", onExternalAbort);
  }
}

/**
 * Send one request to a NUMA OpenCode session and wait for the assistant's
 * final text. The session is reused, so follow-ups keep context.
 */
export async function askOpenCode(
  text: string,
  fetchImpl: typeof fetch = fetch,
  config: OpenCodeConfig = openCodeConfig(),
): Promise<AskResult> {
  const trimmed = text.trim();
  if (!trimmed) throw new UpstreamError("message is empty", 400);

  const started = performance.now();
  const prompt = `${SYSTEM_PROMPT}\n\n${readProfile().lines.join("\n")}\n\nUser request:\n${trimmed}`;

  const ask = (id: string) => runPrompt({ sessionId: id, prompt, lane: "voice" }, fetchImpl, config);

  let staleRetried = false;
  for (;;) {
    try {
      const id = await getSession(fetchImpl, config);
      return { text: await ask(id), sessionId: id, ms: Math.round(performance.now() - started) };
    } catch (error) {
      // A stale session after a server restart is recoverable once.
      if ((error as OpenCodeError).statusCode === 404 && !staleRetried) {
        staleRetried = true;
        sessionId = null;
        continue;
      }
      // Quota, auth or a model this provider will not serve: say nothing to the
      // user yet, take the next model in the chain and ask again. rotateModel()
      // returns false at the end of the chain, so this always terminates.
      if (isModelFailure(error) && rotateModel()) continue;
      throw error;
    }
  }
}

/**
 * A fresh, private session for one job's planner.
 *
 * Jobs must not share the voice session: a job that inherited the user's last
 * chat would plan from the wrong context, and two jobs would overwrite each
 * other's history.
 */
export async function createJobSession(
  title: string,
  fetchImpl: typeof fetch = fetch,
  config: OpenCodeConfig = openCodeConfig(),
): Promise<string> {
  return createSession(fetchImpl, config, title);
}

/** Send one planner step into a job's own session and wait for its reply. */
export async function askJobSession(
  sessionId: string,
  prompt: string,
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
  fetchImpl: typeof fetch = fetch,
  config: OpenCodeConfig = openCodeConfig(),
): Promise<string> {
  return runPrompt(
    {
      sessionId,
      prompt,
      lane: "job",
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
    },
    fetchImpl,
    config,
  );
}

/** Discard a job's planner session once the job is over. */
export async function closeJobSession(
  sessionId: string,
  fetchImpl: typeof fetch = fetch,
  config: OpenCodeConfig = openCodeConfig(),
): Promise<void> {
  await request(
    `/api/session/${encodeURIComponent(sessionId)}`,
    { method: "DELETE" },
    fetchImpl,
    config,
  );
}

export async function openCodeHealth(
  fetchImpl: typeof fetch = fetch,
  config: OpenCodeConfig = openCodeConfig(),
): Promise<{ up: boolean; detail?: string }> {
  try {
    // `/global/health` serves the web shell on v2, so it answers 200 even when
    // the API is unauthenticated. `/api/info` proves the API itself is usable.
    await request("/api/info", {}, fetchImpl, config);
    return { up: true };
  } catch (error) {
    return { up: false, detail: (error as Error).message };
  }
}

/** True when the request never reached a server, which a restart can fix. */
export function isConnectionFailure(error: unknown): boolean {
  const cause = (error as { cause?: { code?: string } })?.cause;
  return cause?.code === "ECONNREFUSED" || cause?.code === "ECONNRESET";
}

/** Warm the session so the first spoken request is not the slow one. */
export function warmOpenCode(): void {
  const config = openCodeConfig();
  void getSession(fetch, config).catch(() => {});
}

/** Reset cached session/model state. Tests use it; nothing else should. */
export function resetOpenCodeState(): void {
  cachedModel = null;
  modelChain = [];
  modelIndex = 0;
  modelRefs = new Map<string, ModelRef>();
  sessionId = null;
  sessionPromise = null;
  activePrompts.clear();
}
