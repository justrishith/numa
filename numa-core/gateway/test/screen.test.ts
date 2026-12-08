import assert from "node:assert/strict";
import test from "node:test";
import { ScreenFrameStore, ScreenVisionUnavailableError } from "../src/screen.ts";
import { ModelUnavailableError } from "../src/openrouter.ts";

const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0]);

test("screen frame store accepts a PNG and exposes metadata without pixels", () => {
  const store = new ScreenFrameStore();
  const metadata = store.put({
    imageBase64: png.toString("base64"),
    width: 1920,
    height: 1080,
    monitor: "DISPLAY1",
    cursorX: 400,
    cursorY: 250,
  });

  assert.equal(metadata.contentType, "image/png");
  assert.equal(metadata.bytes, png.length);
  assert.equal(metadata.monitor, "DISPLAY1");
  assert.equal(store.get()?.bytes.equals(png), true);
});

test("screen frame store rejects unsupported images and invalid dimensions", () => {
  const store = new ScreenFrameStore();
  assert.throws(
    () =>
      store.put({
        imageBase64: Buffer.from("not an image").toString("base64"),
        width: 1,
        height: 1,
        monitor: "DISPLAY1",
      }),
    /PNG or JPEG/,
  );
  assert.throws(
    () =>
      store.put({
        imageBase64: png.toString("base64"),
        width: 0,
        height: 1,
        monitor: "DISPLAY1",
      }),
    /width is invalid/,
  );
});

test("screen analysis sends the latest frame to a local vision adapter", async () => {
  const store = new ScreenFrameStore();
  store.put({
    imageBase64: png.toString("base64"),
    width: 1920,
    height: 1080,
    monitor: "DISPLAY1",
    cursorX: 400,
    cursorY: 250,
  });

  const previousUrl = process.env.NUMA_VISION_URL;
  const previousFetch = globalThis.fetch;
  process.env.NUMA_VISION_URL = "http://127.0.0.1:9999/analyze";
  const received: { value: Record<string, unknown> | null } = { value: null };
  globalThis.fetch = (async (_input, init) => {
    received.value = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return new Response(
      JSON.stringify({
        summary: "A browser window is open on the desktop.",
        text: ["NUMA"],
        elements: [
          { label: "Browser window", kind: "window", x: 0, y: 0, width: 900, height: 700, confidence: 0.94 },
        ],
        confidence: 0.91,
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;

  try {
    const analysis = await store.analyze("What is on screen?");
    assert.equal(analysis.status, "ready");
    assert.equal(analysis.summary, "A browser window is open on the desktop.");
    assert.equal(analysis.elements[0]?.label, "Browser window");
    assert.equal(received.value?.width, 1920);
    assert.equal(received.value?.question, "What is on screen?");
  } finally {
    globalThis.fetch = previousFetch;
    if (previousUrl === undefined) delete process.env.NUMA_VISION_URL;
    else process.env.NUMA_VISION_URL = previousUrl;
  }
});

test("screen analysis uses the model when no local adapter is set", async () => {
  const store = new ScreenFrameStore();
  store.put({
    imageBase64: png.toString("base64"),
    width: 800,
    height: 600,
    monitor: "DISPLAY1",
  });

  const env: NodeJS.ProcessEnv = { ...process.env, OPENROUTER_API_KEY: "test-key" };
  delete env.NUMA_VISION_URL;
  const sent: { value: Record<string, unknown> | null } = { value: null };
  const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
    sent.value = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({
                summary: "A code editor is open with one file.",
                text: ["main.rs"],
                elements: [],
                confidence: 0.8,
              }),
            },
          },
        ],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;

  const analysis = await store.analyze("What is on screen?", { env, fetchImpl });

  assert.equal(analysis.status, "ready");
  assert.equal(analysis.summary, "A code editor is open with one file.");
  assert.equal(analysis.provider, "google/gemini-3.6-flash");

  const messages = sent.value?.messages as Array<{ role: string; content: unknown }>;
  const parts = messages.at(-1)?.content as Array<{ type: string; image_url?: { url: string } }>;
  assert.equal(parts[1]?.type, "image_url");
  assert.match(parts[1]?.image_url?.url ?? "", /^data:image\/png;base64,/);
});

test("screen analysis names a missing model key instead of failing silently", async () => {
  const store = new ScreenFrameStore();
  store.put({
    imageBase64: png.toString("base64"),
    width: 1,
    height: 1,
    monitor: "DISPLAY1",
  });
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.NUMA_VISION_URL;
  delete env.OPENROUTER_API_KEY;

  await assert.rejects(
    store.analyze(undefined, { env }),
    (error: Error) => error instanceof ModelUnavailableError && /OPENROUTER_API_KEY/.test(error.message),
  );
});
