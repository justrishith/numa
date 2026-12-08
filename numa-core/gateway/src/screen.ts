/**
 * The gateway-side screen frame seam.
 *
 * Poni captures frames here. Vision is a separate, explicitly configured local
 * adapter so image bytes never leave the machine by accident and pointer
 * control cannot be smuggled into the interpretation step.
 */

import { z } from "zod";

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

function visionTimeoutMs(): number {
  const raw = process.env.NUMA_VISION_TIMEOUT_MS?.trim();
  if (!raw) return DEFAULT_VISION_TIMEOUT_MS;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_VISION_TIMEOUT_MS;
}

function localVisionUrl(): string {
  const raw = process.env.NUMA_VISION_URL?.trim();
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
  if (!local && process.env.NUMA_ALLOW_REMOTE_VISION !== "1") {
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
   * Ask the configured local vision adapter to describe the latest frame.
   * The adapter receives an image and may return descriptions and bounding
   * boxes, but it has no action interface. Pointer control is deliberately a
   * later phase.
   */
  async analyze(question?: string): Promise<ScreenAnalysis> {
    const frame = this.#frame;
    if (!frame) throw new ScreenVisionUnavailableError("No screen frame has been captured yet");

    const url = localVisionUrl();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), visionTimeoutMs());
    try {
      const response = await fetch(url, {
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
        throw new Error(`screen vision provider returned HTTP ${response.status}`);
      }
      const parsed = analysisSchema.safeParse(body);
      if (!parsed.success) {
        throw new Error("screen vision provider returned an invalid analysis");
      }
      const analysis: ScreenAnalysis = {
        status: "ready",
        ...parsed.data,
        ...(question?.trim() ? { question: question.trim() } : {}),
        provider: url,
        analyzedAt: new Date().toISOString(),
        frame: this.metadata()!,
      };
      this.#analysis = analysis;
      return analysis;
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
}
