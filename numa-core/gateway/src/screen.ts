/**
 * The gateway-side screen frame seam.
 *
 * Poni captures frames here. Vision is a separate, explicitly configured local
 * adapter so image bytes never leave the machine by accident and pointer
 * control cannot be smuggled into the interpretation step.
 */

import { z } from "zod";
import { complete, jsonFromReply, visionModel } from "./openrouter.ts";

export const MAX_SCREEN_BYTES = 12 * 1024 * 1024;
const DEFAULT_VISION_TIMEOUT_MS = 20_000;

export interface ScreenFrame {
  bytes: Buffer;
  contentType: "image/png" | "image/jpeg";
  width: number;
  height: number;
  monitor: string;
  cursorX?: number;
  cursorY?: number;
  capturedAt: string;
}

export interface ScreenFrameMetadata {
  contentType: ScreenFrame["contentType"];
  bytes: number;
  width: number;
  height: number;
  monitor: string;
  cursorX?: number;
  cursorY?: number;
  capturedAt: string;
}

export interface ScreenElement {
  label: string;
  kind: string;
  x: number;
  y: number;
  width: number;
  height: number;
  confidence: number;
}

export interface ScreenAnalysis {
  status: "ready" | "unavailable";
  summary: string;
  text: string[];
  elements: ScreenElement[];
  confidence: number;
  question?: string;
  provider: string;
  analyzedAt: string;
  frame: ScreenFrameMetadata;
}

/** One located element, in screenshot pixels with a ready-to-draw ring. */
export interface ScreenTarget {
  label: string;
  x: number;
  y: number;
  width: number;
  height: number;
  /** Centre of the box: where the overlay ring goes. */
  pointX: number;
  pointY: number;
  confidence: number;
}

export interface ScreenPoint {
  status: "ready";
  query: string;
  summary: string;
  target: ScreenTarget;
  provider: string;
  analyzedAt: string;
  frame: ScreenFrameMetadata;
}

export class ScreenVisionUnavailableError extends Error {
  readonly statusCode = 503;

  constructor(message = "No local screen-vision provider is configured") {
    super(message);
    this.name = "ScreenVisionUnavailableError";
  }
}

/** The capture is too old to point at honestly; ask for a fresh one. */
export class ScreenFrameStaleError extends Error {
  readonly statusCode = 409;

  constructor(message: string) {
    super(message);
    this.name = "ScreenFrameStaleError";
  }
}

/** The frame is fresh, but the element asked for is not visible in it. */
export class ScreenTargetNotFoundError extends Error {
  readonly statusCode = 422;

  constructor(message: string) {
    super(message);
    this.name = "ScreenTargetNotFoundError";
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

/** "1200px", "1,200" and 1200 all mean the same pixel to a ring. */
function numberish(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string") {
    const cleaned = value.replace(/[^0-9.-]/g, "");
    if (!cleaned.trim()) return undefined;
    const parsed = Number(cleaned);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

/** A box written as `[x, y, w, h]` or `"1200, 800, 120, 48"` rather than named keys. */
function boxTuple(value: unknown): [number, number, number, number] | undefined {
  const numbers = Array.isArray(value)
    ? value.slice(0, 4).map(numberish)
    : typeof value === "string"
      ? value
          .split(/[^0-9.-]+/)
          .filter(Boolean)
          .slice(0, 4)
          .map((part) => numberish(part))
      : [];
  if (numbers.length !== 4) return undefined;
  if (numbers.some((entry) => entry === undefined)) return undefined;
  return numbers as [number, number, number, number];
}

/**
 * When a reply is cut off mid-object, `JSON.parse` gives up but the numbers are
 * still on the page in order. Reading them beats asking the model again.
 */
function salvagedFields(raw: string): Record<string, unknown> | undefined {
  const scalars: Record<string, unknown> = {};
  for (const match of raw.matchAll(/"([A-Za-z_]+)"\s*:\s*(-?[0-9]+(?:\.[0-9]+)?)\s*[,}\s]/g)) {
    const key = match[1];
    if (key) scalars[key] = Number(match[2]);
  }
  for (const match of raw.matchAll(/"([A-Za-z_]+)"\s*:\s*"((?:[^"\\]|\\.)*)"/g)) {
    const key = match[1];
    if (key && scalars[key] === undefined) scalars[key] = match[2];
  }
  return Object.keys(scalars).length ? scalars : undefined;
}

/**
 * Read a box out of whatever a vision model actually returned: `width`/`w`,
 * a nested `box`/`target`, `left`/`top`, a bare centre point, a quad array, a
 * "1200, 800, 120, 48" string, or an object that got cut off mid-write. Models
 * drift, and a location is unambiguous enough to normalise rather than reject.
 */
function parsePointReply(raw: unknown): { summary: string; box: z.infer<typeof pointSchema> } {
  const text = typeof raw === "string" ? raw : undefined;
  const root = text === undefined ? raw : (jsonFromReply(text) ?? salvagedFields(text));
  const outer = asRecord(Array.isArray(root) ? root[0] : root);
  const inner =
    asRecord(outer?.box) ?? asRecord(outer?.element) ?? asRecord(outer?.target) ?? asRecord(outer?.location);
  const tuple =
    boxTuple(outer?.box) ?? boxTuple(outer?.bounds) ?? boxTuple(outer?.rect) ?? boxTuple(outer?.bbox);

  const pick = (...keys: string[]): number | undefined => {
    for (const key of keys) {
      for (const source of [inner, outer]) {
        const value = numberish(source?.[key]);
        if (value !== undefined) return value;
      }
    }
    return undefined;
  };
  const label = (...keys: string[]): string | undefined => {
    for (const key of keys) {
      for (const source of [outer, inner]) {
        const value = source?.[key];
        if (typeof value === "string" && value.trim()) return value.trim();
      }
    }
    return undefined;
  };

  const centreX = pick("centerX", "center_x", "cx", "pointX", "point_x");
  const centreY = pick("centerY", "center_y", "cy", "pointY", "point_y");
  let width = pick("width", "w");
  let height = pick("height", "h");
  let x = pick("x", "left");
  let y = pick("y", "top");
  if (tuple) {
    [x, y, width, height] = tuple;
  }
  if (x === undefined && centreX !== undefined) {
    width ??= 2;
    x = centreX - width / 2;
  }
  if (y === undefined && centreY !== undefined) {
    height ??= 2;
    y = centreY - height / 2;
  }
  if (x !== undefined) width ??= 2;
  if (y !== undefined) height ??= 2;

  let confidence = pick("confidence", "score", "probability") ?? 0.5;
  if (confidence > 1 && confidence <= 100) confidence /= 100;

  const parsed = pointSchema.safeParse({
    summary: label("summary", "description", "answer") ?? "Here it is.",
    label: label("label", "name", "element", "text") ?? "there",
    x,
    y,
    width,
    height,
    confidence,
  });
  if (!parsed.success) {
    const excerpt = typeof raw === "string" ? raw : JSON.stringify(raw);
    console.warn(`screen point: unreadable reply: ${excerpt.slice(0, 1200)}`);
    throw new ScreenTargetNotFoundError("I couldn't read a location from the screen.");
  }
  return { summary: parsed.data.summary, box: parsed.data };
}

const analysisSchema = z.object({
  summary: z.string().trim().min(1).max(2000),
  text: z.array(z.string().trim().min(1).max(500)).max(200).default([]),
  elements: z
    .array(
      z.object({
        label: z.string().trim().min(1).max(300),
        kind: z.string().trim().min(1).max(80),
        x: z.number().finite().min(0),
        y: z.number().finite().min(0),
        width: z.number().finite().min(0),
        height: z.number().finite().min(0),
        confidence: z.number().finite().min(0).max(1),
      }),
    )
    .max(200)
    .default([]),
  confidence: z.number().finite().min(0).max(1).default(0),
});

const pointSchema = z.object({
  summary: z.string().trim().min(1).max(600),
  label: z.string().trim().min(1).max(120),
  x: z.number().finite(),
  y: z.number().finite(),
  width: z.number().finite(),
  height: z.number().finite(),
  confidence: z.number().finite().min(0).max(1).default(0.5),
});

/** How old a frame may be before pointing at it would be a lie. */
function pointMaxAgeMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.NUMA_POINT_MAX_AGE_MS?.trim();
  if (!raw) return 120_000;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : 120_000;
}

function frameAgeMs(frame: ScreenFrame): number {
  const captured = Date.parse(frame.capturedAt);
  if (!Number.isFinite(captured)) return Number.POSITIVE_INFINITY;
  return Math.max(0, Date.now() - captured);
}

function visionTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.NUMA_VISION_TIMEOUT_MS?.trim();
  if (!raw) return DEFAULT_VISION_TIMEOUT_MS;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_VISION_TIMEOUT_MS;
}

function localVisionUrl(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.NUMA_VISION_URL?.trim();
  if (!raw) throw new ScreenVisionUnavailableError();
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ScreenVisionUnavailableError("NUMA_VISION_URL is not a valid URL");
  }
  const local =
    url.hostname === "localhost" ||
    url.hostname === "127.0.0.1" ||
    url.hostname === "::1";
  if (!local && env.NUMA_ALLOW_REMOTE_VISION !== "1") {
    throw new ScreenVisionUnavailableError(
      "Remote screen vision is disabled; use a localhost provider or explicitly set NUMA_ALLOW_REMOTE_VISION=1",
    );
  }
  return url.toString();
}

function imageType(bytes: Buffer): ScreenFrame["contentType"] | null {
  if (
    bytes.length >= 8 &&
    bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  ) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) {
    return "image/jpeg";
  }
  return null;
}

export class ScreenFrameStore {
  #frame: ScreenFrame | null = null;
  #analysis: ScreenAnalysis | null = null;

  put(input: {
    imageBase64: string;
    width: number;
    height: number;
    monitor: string;
    cursorX?: number;
    cursorY?: number;
  }): ScreenFrameMetadata {
    const bytes = Buffer.from(input.imageBase64, "base64");
    if (!bytes.length || bytes.length > MAX_SCREEN_BYTES) {
      throw new RangeError(`screen frame must be between 1 byte and ${MAX_SCREEN_BYTES} bytes`);
    }
    const contentType = imageType(bytes);
    if (!contentType) throw new TypeError("screen frame must be a PNG or JPEG image");
    if (!Number.isInteger(input.width) || input.width < 1 || input.width > 16_384) {
      throw new RangeError("screen width is invalid");
    }
    if (!Number.isInteger(input.height) || input.height < 1 || input.height > 16_384) {
      throw new RangeError("screen height is invalid");
    }
    if (!input.monitor.trim() || input.monitor.length > 200) {
      throw new RangeError("screen monitor is invalid");
    }

    this.#frame = {
      bytes,
      contentType,
      width: input.width,
      height: input.height,
      monitor: input.monitor.trim(),
      ...(input.cursorX === undefined ? {} : { cursorX: input.cursorX }),
      ...(input.cursorY === undefined ? {} : { cursorY: input.cursorY }),
      capturedAt: new Date().toISOString(),
    };
    this.#analysis = null;
    return this.metadata()!;
  }

  get(): ScreenFrame | null {
    return this.#frame;
  }

  metadata(): ScreenFrameMetadata | null {
    if (!this.#frame) return null;
    const { bytes, ...metadata } = this.#frame;
    return { ...metadata, bytes: bytes.length };
  }

  analysis(): ScreenAnalysis | null {
    return this.#analysis;
  }

  /** Whether a capture exists and is recent enough to point at. */
  isFresh(env: NodeJS.ProcessEnv = process.env): boolean {
    const frame = this.#frame;
    return !!frame && frameAgeMs(frame) <= pointMaxAgeMs(env);
  }

  /**
   * Locate one element on the latest frame and return a box to draw a ring
   * around. Read-only like `analyze()`: the caller draws, nothing clicks.
   */
  async point(
    query: string,
    options: { env?: NodeJS.ProcessEnv; fetchImpl?: typeof fetch } = {},
  ): Promise<ScreenPoint> {
    const frame = this.#frame;
    if (!frame) throw new ScreenVisionUnavailableError("No screen frame has been captured yet");
    const env = options.env ?? process.env;
    const age = frameAgeMs(frame);
    if (age > pointMaxAgeMs(env)) {
      throw new ScreenFrameStaleError(
        `That screenshot is ${Math.round(age / 1000)} seconds old. Press Ctrl+Alt, then ask me again.`,
      );
    }

    const found = env.NUMA_VISION_URL?.trim()
      ? await this.#pointWithAdapter(frame, query, env, options.fetchImpl)
      : await this.#pointWithModel(frame, query, env, options.fetchImpl);

    return {
      status: "ready",
      query,
      summary: found.summary,
      target: this.#target(frame, found),
      provider: found.provider,
      analyzedAt: new Date().toISOString(),
      frame: this.metadata()!,
    };
  }

  /** Turn a model box into a clamped, drawable target, or refuse honestly. */
  #target(
    frame: ScreenFrame,
    found: { summary: string; box: z.infer<typeof pointSchema> },
  ): ScreenTarget {
    const box = found.box;
    if (box.confidence <= 0.05) {
      throw new ScreenTargetNotFoundError(`I couldn't find that on the screen.`);
    }
    // Some models answer in 0..1 despite the prompt; accept both, since a
    // normalized box is unambiguous (a real UI element is never 1 px wide).
    const normalized = box.x <= 1 && box.y <= 1 && box.width <= 1.5 && box.height <= 1.5;
    const scaleX = normalized ? frame.width : 1;
    const scaleY = normalized ? frame.height : 1;
    const x = box.x * scaleX;
    const y = box.y * scaleY;
    const width = box.width * scaleX;
    const height = box.height * scaleY;
    if (x >= frame.width || y >= frame.height || width <= 0 || height <= 0) {
      throw new ScreenTargetNotFoundError(`I couldn't find that on the screen.`);
    }
    const left = Math.min(Math.max(0, x), frame.width - 1);
    const top = Math.min(Math.max(0, y), frame.height - 1);
    const right = Math.min(Math.max(left + 1, x + width), frame.width);
    const bottom = Math.min(Math.max(top + 1, y + height), frame.height);
    return {
      label: box.label,
      x: Math.round(left),
      y: Math.round(top),
      width: Math.round(right - left),
      height: Math.round(bottom - top),
      pointX: Math.round((left + right) / 2),
      pointY: Math.round((top + bottom) / 2),
      confidence: box.confidence,
    };
  }

  /** The project-local adapter path for pointing: same contract, `task: point`. */
  async #pointWithAdapter(
    frame: ScreenFrame,
    query: string,
    env: NodeJS.ProcessEnv,
    fetchImpl: typeof fetch = fetch,
  ): Promise<{ summary: string; box: z.infer<typeof pointSchema>; provider: string }> {
    const url = localVisionUrl(env);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), visionTimeoutMs(env));
    try {
      const response = await fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          task: "point",
          imageBase64: frame.bytes.toString("base64"),
          contentType: frame.contentType,
          width: frame.width,
          height: frame.height,
          monitor: frame.monitor,
          cursorX: frame.cursorX,
          cursorY: frame.cursorY,
          question: query,
          output: {
            summary: "string",
            label: "string",
            x: "number, image pixels",
            y: "number, image pixels",
            width: "number, image pixels",
            height: "number, image pixels",
            confidence: "number 0..1",
          },
          constraints: [
            "Locate exactly one element and box the element itself.",
            "Use image pixels with the origin at the top left.",
            "Do not claim that an action was performed.",
            "Do not return clicks, keystrokes, or commands.",
          ],
        }),
      });
      const body = (await response.json().catch(() => null)) as unknown;
      if (!response.ok) {
        throw new ScreenVisionUnavailableError(
          `screen vision provider returned HTTP ${response.status}`,
        );
      }
      return { ...parsePointReply(body), provider: url };
    } catch (error) {
      if (error instanceof ScreenVisionUnavailableError) throw error;
      if ((error as { name?: string }).name === "AbortError") {
        throw new ScreenVisionUnavailableError("Local screen vision timed out");
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  /** The default path: the vision model, asked for one box. */
  async #pointWithModel(
    frame: ScreenFrame,
    query: string,
    env: NodeJS.ProcessEnv,
    fetchImpl: typeof fetch = fetch,
  ): Promise<{ summary: string; box: z.infer<typeof pointSchema>; provider: string }> {
    const image = `data:${frame.contentType};base64,${frame.bytes.toString("base64")}`;
    const imageText = `Find: ${query}\n\nThe screenshot is ${frame.width}x${frame.height} pixels (${frame.monitor}).`;
    const system = `You locate one element in a screenshot for a voice assistant that will place a ring on it.
Return one JSON object and nothing else:
{"x": number, "y": number, "width": number, "height": number, "label": string, "summary": string, "confidence": number}
Put the numbers first: if the reply is ever cut short, the box still arrives.
x, y, width, height box the element itself in image pixels, origin top-left; never the whole window.
label: the element's visible name, at most five words.
summary: one short, natural spoken sentence that names the element and says where it is. No markdown, no lists.
confidence: 0..1, honestly; use 0 if the element is not visible.
Never claim an action was performed and never output clicks or commands.`;

    const result = await complete(
      {
        model: visionModel(env),
        json: true,
        // Generous on purpose: a reasoning model spends part of this budget
        // before it writes the JSON, and a cut-off object is a lost target.
        maxTokens: 2000,
        temperature: 0.1,
        timeoutMs: visionTimeoutMs(env),
        messages: [
          { role: "system", content: system },
          {
            role: "user",
            content: [
              { type: "text", text: imageText },
              { type: "image_url", image_url: { url: image } },
            ],
          },
        ],
      },
      { env, fetchImpl },
    );

    try {
      return { ...parsePointReply(result.text), provider: result.model };
    } catch (error) {
      if (!(error instanceof ScreenTargetNotFoundError)) throw error;
      // A vision model occasionally answers in prose or in its own shape. One
      // correction with the same image is cheaper than a wrong ring.
      const retry = await complete(
        {
          model: visionModel(env),
          json: true,
          maxTokens: 2000,
          temperature: 0,
          timeoutMs: visionTimeoutMs(env),
          messages: [
            { role: "system", content: system },
            {
              role: "user",
              content: [
                { type: "text", text: imageText },
                { type: "image_url", image_url: { url: image } },
              ],
            },
            { role: "assistant", content: result.text },
            {
              role: "user",
              content:
                "That was not the required JSON. Reply with only {\"summary\",\"label\",\"x\",\"y\",\"width\",\"height\",\"confidence\"} and numbers in image pixels.",
            },
          ],
        },
        { env, fetchImpl },
      );
      return { ...parsePointReply(retry.text), provider: retry.model };
    }
  }

  /**
   * Describe the latest frame.
   *
   * The default path is the same model that answers voice, sent the image
   * inline: one credential, one request, nothing extra to install. A
   * `NUMA_VISION_URL` adapter still wins when set, for anyone who wants the
   * frame to stay entirely on the machine.
   *
   * Both paths are read-only: they return descriptions and boxes, never
   * clicks. Pointer control is deliberately a later phase.
   */
  async analyze(
    question?: string,
    options: { env?: NodeJS.ProcessEnv; fetchImpl?: typeof fetch } = {},
  ): Promise<ScreenAnalysis> {
    const frame = this.#frame;
    if (!frame) throw new ScreenVisionUnavailableError("No screen frame has been captured yet");
    const env = options.env ?? process.env;

    const analysis = env.NUMA_VISION_URL?.trim()
      ? await this.#analyzeWithAdapter(frame, question, env, options.fetchImpl)
      : await this.#analyzeWithModel(frame, question, env, options.fetchImpl);

    this.#analysis = analysis;
    return analysis;
  }

  /** The project-local adapter path: an image in, JSON out, no provider key. */
  async #analyzeWithAdapter(
    frame: ScreenFrame,
    question: string | undefined,
    env: NodeJS.ProcessEnv,
    fetchImpl: typeof fetch = fetch,
  ): Promise<ScreenAnalysis> {
    const url = localVisionUrl(env);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), visionTimeoutMs(env));
    try {
      const response = await fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          imageBase64: frame.bytes.toString("base64"),
          contentType: frame.contentType,
          width: frame.width,
          height: frame.height,
          monitor: frame.monitor,
          cursorX: frame.cursorX,
          cursorY: frame.cursorY,
          question: question?.trim() || undefined,
          output: {
            summary: "string",
            text: "string[]",
            elements: "label, kind, x, y, width, height, confidence",
            confidence: "number 0..1",
          },
          constraints: [
            "Describe only what is visible in the supplied image.",
            "Do not claim that an action was performed.",
            "Do not return clicks, keystrokes, or commands.",
          ],
        }),
      });
      const body = (await response.json().catch(() => null)) as unknown;
      if (!response.ok) {
        throw new ScreenVisionUnavailableError(
          `screen vision provider returned HTTP ${response.status}`,
        );
      }
      return this.#build(frame, question, url, body);
    } catch (error) {
      if (error instanceof ScreenVisionUnavailableError) throw error;
      if ((error as { name?: string }).name === "AbortError") {
        throw new ScreenVisionUnavailableError("Local screen vision timed out");
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  /** The default path: the voice model, with the frame as an image part. */
  async #analyzeWithModel(
    frame: ScreenFrame,
    question: string | undefined,
    env: NodeJS.ProcessEnv,
    fetchImpl: typeof fetch = fetch,
  ): Promise<ScreenAnalysis> {
    const image = `data:${frame.contentType};base64,${frame.bytes.toString("base64")}`;
    const ask =
      question?.trim() ||
      "Describe what is on this screen and anything the user would likely care about.";

    const result = await complete(
      {
        model: visionModel(env),
        json: true,
        maxTokens: 1200,
        temperature: 0.2,
        timeoutMs: visionTimeoutMs(env),
        messages: [
          {
            role: "system",
            content: `You read screenshots for a voice assistant. Answer only from what is visible.
Return one JSON object and nothing else:
{"summary": string, "text": string[], "elements": [{"label": string, "kind": string, "x": number, "y": number, "width": number, "height": number, "confidence": number}], "confidence": number}
summary: one or two spoken sentences answering the question. No markdown, no lists, no code fences.
text: the meaningful visible text, most important first, at most 40 entries.
elements: interactive or notable regions in image pixels, origin top-left, at most 40. Omit when unsure.
confidence: 0..1, honestly.
Never claim an action was performed and never output clicks or commands.`,
          },
          {
            role: "user",
            content: [
              {
                type: "text",
                text: `${ask}\n\nThe screenshot is ${frame.width}x${frame.height} pixels (${frame.monitor}).`,
              },
              { type: "image_url", image_url: { url: image } },
            ],
          },
        ],
      },
      { env, fetchImpl },
    );

    return this.#build(frame, question, result.model, result.text);
  }

  /** Accept a structured reply, and still use a plain-prose one honestly. */
  #build(
    frame: ScreenFrame,
    question: string | undefined,
    provider: string,
    raw: unknown,
  ): ScreenAnalysis {
    const parsed = analysisSchema.safeParse(typeof raw === "string" ? jsonFromReply(raw) : raw);
    const base = {
      status: "ready" as const,
      ...(question?.trim() ? { question: question.trim() } : {}),
      provider,
      analyzedAt: new Date().toISOString(),
      frame: this.metadata()!,
    };
    if (parsed.success) return { ...base, ...parsed.data };

    const prose =
      typeof raw === "string" ? raw.replace(/```[a-z]*|```/gi, "").replace(/\s+/g, " ").trim() : "";
    if (!prose) {
      throw new ScreenVisionUnavailableError("The model returned nothing about the screen");
    }
    // Prose instead of JSON still describes the screen truthfully: keep it as
    // the summary and be explicit that no boxes came back.
    return { ...base, summary: prose.slice(0, 2000), text: [], elements: [], confidence: 0 };
  }
}
