/**
 * The gateway-side screen frame seam.
 *
 * Poni will eventually capture each monitor and POST a frame here. Keeping
 * ingestion separate from vision means malformed or oversized images never
 * reach a model, and the capture client can be built and tested independently.
 */

export const MAX_SCREEN_BYTES = 12 * 1024 * 1024;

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
}
