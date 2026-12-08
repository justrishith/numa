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

export class ScreenVisionUnavailableError extends Error {
  readonly statusCode = 503;

  constructor(message = "No local screen-vision provider is configured") {
    super(message);
    this.name = "ScreenVisionUnavailableError";
  }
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
