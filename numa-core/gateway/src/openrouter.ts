/**
 * The direct model lane.
 *
 * Voice answers used to be routed through OpenCode's coding session: a tool
 * loop, a transcript poll, and a five-minute ceiling. A person asking "what's
 * the weather" waited long enough to forget they had asked, and the next
 * command overwrote the turn. This module is the fast lane that replaced it:
 * one bounded HTTP call to the provider, no tools, no session, no queue.
 *
 * Screen frames travel here too, as an image part in the same request shape,
 * so vision needs no second service and no second set of credentials.
 */

export const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";

/** Fast and vision-capable on the same key. Both are overridable. */
const DEFAULT_MODEL = "google/gemini-3.6-flash";

export interface ChatTurn {
  role: "user" | "assistant";
  content: string;
}

export function openRouterKey(env: NodeJS.ProcessEnv = process.env): string | null {
  const key = env.OPENROUTER_API_KEY?.trim();
  return key || null;
}

export function chatModel(env: NodeJS.ProcessEnv = process.env): string {
  return env.NUMA_CHAT_MODEL?.trim() || DEFAULT_MODEL;
}

export function visionModel(env: NodeJS.ProcessEnv = process.env): string {
  return env.NUMA_VISION_MODEL?.trim() || chatModel(env);
}

/**
 * Models to try, best first.
 *
 * A single provider hiccup must not make NUMA mute: the next name gets the same
 * request, and only when every name has refused does the user hear about it.
 */
function fallbackChain(primary: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const listed = (env.NUMA_MODEL_FALLBACKS ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (listed.length) return [primary, ...listed.filter((entry) => entry !== primary)];
  const defaults = ["google/gemini-2.5-flash-lite", "openai/gpt-5-mini"];
  return [primary, ...defaults.filter((entry) => entry !== primary)];
}

export class ModelUnavailableError extends Error {
  readonly statusCode: number;
  /** When the provider refused a reply budget, how many tokens the account can still afford. */
  readonly affordableTokens?: number;

  constructor(message: string, statusCode = 503, affordableTokens?: number) {
    super(message);
    this.name = "ModelUnavailableError";
    this.statusCode = statusCode;
    this.affordableTokens = affordableTokens;
  }
}

/**
 * Read the reply budget a provider says the account can still afford.
 *
 * A nearly-empty account refuses the request outright ("You requested up to
 * 2000 tokens, but can only afford 1171"); asking again inside that budget is
 * the difference between a ring on screen and an error toast.
 */
export function affordableTokens(detail: string): number | undefined {
  const match = /can only afford\s+([\d,]+)/i.exec(detail);
  if (!match?.[1]) return undefined;
  const value = Number(match[1].replace(/,/g, ""));
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

/** Below this a pointing reply is unlikely to survive its own reasoning. */
const MIN_AFFORDABLE_TOKENS = 256;

export interface CompletionRequest {
  /** Plain text content, or content parts when an image rides along. */
  messages: Array<{ role: "system" | "user" | "assistant"; content: unknown }>;
  model: string;
  /** Ask the provider for a JSON object instead of prose where it supports it. */
  json?: boolean;
  maxTokens?: number;
  timeoutMs?: number;
  temperature?: number;
}

export interface CompletionResult {
  text: string;
  model: string;
  ms: number;
}

function defaultTimeoutMs(env: NodeJS.ProcessEnv): number {
  const raw = env.NUMA_MODEL_TIMEOUT_MS?.trim();
  if (!raw) return 20_000;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : 20_000;
}

/** One provider attempt. Throws on anything that is worth retrying elsewhere. */
async function attempt(
  request: CompletionRequest,
  model: string,
  apiKey: string,
  timeoutMs: number,
  fetchImpl: typeof fetch,
): Promise<string> {
  const response = await fetchImpl(OPENROUTER_URL, {
    method: "POST",
    headers: {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
      // OpenRouter attributes traffic with these; they are optional but keep
      // the account's usage readable.
      "http-referer": "https://github.com/justrishith/numa",
      "x-title": "NUMA",
    },
    signal: AbortSignal.timeout(timeoutMs),
    body: JSON.stringify({
      model,
      messages: request.messages,
      ...(request.json ? { response_format: { type: "json_object" } } : {}),
      ...(request.maxTokens ? { max_tokens: request.maxTokens } : {}),
      ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
    }),
  });

  const body = (await response.json().catch(() => null)) as
    | {
        choices?: Array<{ message?: { content?: string } }>;
        error?: { message?: string; code?: number };
      }
    | null;

  if (!response.ok) {
    const detail = body?.error?.message ?? `provider returned HTTP ${response.status}`;
    // 4xx other than rate limiting is a bad request, not a model failure: asking
    // another model the same malformed question only wastes time.
    const retryable =
      response.status === 429 || response.status === 408 || response.status >= 500;
    throw new ModelUnavailableError(
      detail,
      retryable ? 503 : response.status,
      response.status === 402 ? affordableTokens(detail) : undefined,
    );
  }

  const text = body?.choices?.[0]?.message?.content?.trim() ?? "";
  if (!text) throw new ModelUnavailableError(`${model} returned an empty reply`);
  return text;
}

/** Run a request down the fallback chain and return the first real answer. */
export async function complete(
  request: CompletionRequest,
  options: { env?: NodeJS.ProcessEnv; fetchImpl?: typeof fetch } = {},
): Promise<CompletionResult> {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const apiKey = openRouterKey(env);
  if (!apiKey) {
    throw new ModelUnavailableError(
      "I have no model key configured. Set OPENROUTER_API_KEY and restart the gateway.",
      503,
    );
  }
  const timeoutMs = request.timeoutMs ?? defaultTimeoutMs(env);
  const started = performance.now();
  let lastError: unknown;
  let creditFailure: ModelUnavailableError | undefined;

  for (const model of fallbackChain(request.model, env)) {
    let maxTokens = request.maxTokens;
    let clamped = false;
    for (;;) {
      try {
        const text = await attempt({ ...request, maxTokens }, model, apiKey, timeoutMs, fetchImpl);
        return { text, model, ms: Math.round(performance.now() - started) };
      } catch (error) {
        lastError = error;
        const failure = error as ModelUnavailableError;
        const status = failure.statusCode;

        if (status === 402) {
          // A nearly-empty account still has room for a smaller reply. Ask
          // again inside the budget it named before giving up on this model.
          creditFailure ??= failure;
          const affordable = failure.affordableTokens;
          if (
            !clamped &&
            affordable !== undefined &&
            affordable >= MIN_AFFORDABLE_TOKENS &&
            (maxTokens === undefined || affordable < maxTokens)
          ) {
            clamped = true;
            maxTokens = affordable;
            continue;
          }
          // Out of credit here; a free model in the chain may still answer.
          break;
        }

        const name = (error as { name?: string }).name;
        if (name === "TimeoutError" || name === "AbortError") break;
        if (status !== undefined && status !== 503) {
          // A deterministic 4xx will fail identically on every model.
          throw error;
        }
        break;
      }
    }
  }

  if (creditFailure) {
    throw new ModelUnavailableError(
      "My model account is out of credits. Add credits on openrouter.ai and ask me again.",
      402,
    );
  }
  const name = (lastError as { name?: string }).name;
  if (name === "TimeoutError" || name === "AbortError") {
    throw new ModelUnavailableError("The model took too long to answer. Ask me again.", 504);
  }
  throw new ModelUnavailableError(
    (lastError as Error)?.message ?? "Every model refused the request",
    503,
  );
}

/** Strip a code fence and take the outermost JSON object from a model reply. */
export function jsonFromReply(text: string): unknown {
  const withoutFence = text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  const start = withoutFence.indexOf("{");
  const end = withoutFence.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(withoutFence.slice(start, end + 1)) as unknown;
  } catch {
    return null;
  }
}

/**
 * The voice conversation's short memory.
 *
 * Bounded on both turns and characters: a companion that grows its context
 * forever gets slower and more expensive exactly when it is used most.
 */
export class Conversation {
  #turns: ChatTurn[] = [];
  readonly maxTurns: number;
  readonly maxChars: number;

  constructor(maxTurns = 12, maxChars = 12_000) {
    this.maxTurns = maxTurns;
    this.maxChars = maxChars;
  }

  add(role: ChatTurn["role"], content: string): void {
    const clean = content.replace(/\s+/g, " ").trim();
    if (!clean) return;
    this.#turns.push({ role, content: clean });
    this.#trim();
  }

  #trim(): void {
    while (this.#turns.length > this.maxTurns) this.#turns.shift();
    let total = this.#turns.reduce((sum, turn) => sum + turn.content.length, 0);
    while (total > this.maxChars && this.#turns.length > 1) {
      const dropped = this.#turns.shift();
      total -= dropped?.content.length ?? 0;
    }
  }

  history(): ChatTurn[] {
    return [...this.#turns];
  }

  get size(): number {
    return this.#turns.length;
  }

  reset(): void {
    this.#turns = [];
  }
}
