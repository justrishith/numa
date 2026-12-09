import assert from "node:assert/strict";
import test from "node:test";
import { ScreenFrameStore, ScreenTargetNotFoundError, ScreenVisionUnavailableError } from "../src/screen.ts";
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

function pointingFetch(box: Record<string, unknown>): typeof fetch {
  return (async () =>
    new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({
                summary: "The send button is at the bottom right.",
                label: "Send",
                confidence: 0.9,
                ...box,
              }),
            },
          },
        ],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )) as typeof fetch;
}

/** A provider reply with the model's own text untouched, so it can be malformed. */
function rawTextFetch(content: string): typeof fetch {
  return (async () =>
    new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as typeof fetch;
}

function pointerStore(): ScreenFrameStore {
  const store = new ScreenFrameStore();
  store.put({
    imageBase64: png.toString("base64"),
    width: 1600,
    height: 900,
    monitor: "virtual-desktop",
  });
  return store;
}

test("pointing returns a clampable box and its centre", async () => {
  const store = pointerStore();
  const env: NodeJS.ProcessEnv = { ...process.env, OPENROUTER_API_KEY: "test-key" };
  delete env.NUMA_VISION_URL;

  const result = await store.point("the send button", {
    env,
    fetchImpl: pointingFetch({ x: 1200, y: 800, width: 120, height: 48 }),
  });

  assert.equal(result.status, "ready");
  assert.equal(result.target.label, "Send");
  assert.equal(result.target.x, 1200);
  assert.equal(result.target.width, 120);
  assert.equal(result.target.pointX, 1260);
  assert.equal(result.target.pointY, 824);
  assert.equal(result.frame.width, 1600);
});

test("a normalized box is scaled to the screenshot", async () => {
  const store = pointerStore();
  const env: NodeJS.ProcessEnv = { ...process.env, OPENROUTER_API_KEY: "test-key" };
  delete env.NUMA_VISION_URL;

  const result = await store.point("the search bar", {
    env,
    fetchImpl: pointingFetch({ x: 0.25, y: 0.1, width: 0.5, height: 0.05 }),
  });

  assert.equal(result.target.x, 400);
  assert.equal(result.target.y, 90);
  assert.equal(result.target.width, 800);
  assert.equal(result.target.height, 45);
  assert.equal(result.target.pointX, 800);
});

test("a stale screenshot is refused instead of pointed at", async () => {
  const store = pointerStore();
  await new Promise((resolve) => setTimeout(resolve, 25));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    OPENROUTER_API_KEY: "test-key",
    NUMA_POINT_MAX_AGE_MS: "10",
  };
  delete env.NUMA_VISION_URL;

  await assert.rejects(
    store.point("the send button", { env, fetchImpl: pointingFetch({ x: 1, y: 1, width: 10, height: 10 }) }),
    /Press Ctrl\+Alt/,
  );
});

test("a zero-confidence answer is not a location", async () => {
  const store = pointerStore();
  const env: NodeJS.ProcessEnv = { ...process.env, OPENROUTER_API_KEY: "test-key" };
  delete env.NUMA_VISION_URL;

  await assert.rejects(
    store.point("a unicorn", {
      env,
      fetchImpl: pointingFetch({ x: 0, y: 0, width: 1, height: 1, confidence: 0 }),
    }),
    ScreenTargetNotFoundError,
  );
});

test("a box in a model's own shape is still read", async () => {
  const store = pointerStore();
  const env: NodeJS.ProcessEnv = { ...process.env, OPENROUTER_API_KEY: "test-key" };
  delete env.NUMA_VISION_URL;

  const oddFetch = (async () =>
    new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({
                summary: "The send button is at the bottom right.",
                label: "Send",
                target: { left: 1200, top: 800, w: 120, h: 48 },
                confidence: 90,
              }),
            },
          },
        ],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )) as typeof fetch;

  const result = await store.point("the send button", { env, fetchImpl: oddFetch });
  assert.equal(result.target.x, 1200);
  assert.equal(result.target.y, 800);
  assert.equal(result.target.width, 120);
  assert.equal(result.target.confidence, 0.9);
});

test("a bare centre point becomes a small box", async () => {
  const store = pointerStore();
  const env: NodeJS.ProcessEnv = { ...process.env, OPENROUTER_API_KEY: "test-key" };
  delete env.NUMA_VISION_URL;

  const result = await store.point("the logo", {
    env,
    fetchImpl: pointingFetch({ centerX: 800, centerY: 100, label: "Logo", width: 40, height: 20 }),
  });

  assert.equal(result.target.x, 780);
  assert.equal(result.target.y, 90);
  assert.equal(result.target.pointX, 800);
  assert.equal(result.target.pointY, 100);
});

test("a reply cut off mid-object still yields its box", async () => {
  const store = pointerStore();
  const env: NodeJS.ProcessEnv = { ...process.env, OPENROUTER_API_KEY: "test-key" };
  delete env.NUMA_VISION_URL;

  // Exactly what a reasoning model leaves behind when its token budget runs out.
  const truncated = (async () =>
    new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content:
                '{"x": 1200, "y": 800, "width": 120, "height": 48, "label": "Build", "summary": "The Build button is at the',
            },
          },
        ],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )) as typeof fetch;

  const result = await store.point("the Build button", { env, fetchImpl: truncated });
  assert.equal(result.target.x, 1200);
  assert.equal(result.target.y, 800);
  assert.equal(result.target.width, 120);
  assert.equal(result.target.label, "Build");
});

test("a box given as four numbers, not named keys, is read", async () => {
  const store = pointerStore();
  const env: NodeJS.ProcessEnv = { ...process.env, OPENROUTER_API_KEY: "test-key" };
  delete env.NUMA_VISION_URL;

  const packed = await store.point("the Build button", {
    env,
    fetchImpl: pointingFetch({ box: "1200, 800, 120, 48" }),
  });
  assert.equal(packed.target.x, 1200);
  assert.equal(packed.target.y, 800);
  assert.equal(packed.target.height, 48);

  const quad = await store.point("the Build button", {
    env,
    fetchImpl: pointingFetch({ box: [1200, 800, 120, 48] }),
  });
  assert.equal(quad.target.x, 1200);
  assert.equal(quad.target.width, 120);
  assert.equal(quad.target.pointX, 1260);
});

test("pixel units around a coordinate are ignored", async () => {
  const store = pointerStore();
  const env: NodeJS.ProcessEnv = { ...process.env, OPENROUTER_API_KEY: "test-key" };
  delete env.NUMA_VISION_URL;

  const result = await store.point("the Build button", {
    env,
    fetchImpl: (async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  label: "Build",
                  summary: "The Build button is at the bottom right.",
                  x: "1200px",
                  y: "800px",
                  width: "120px",
                  height: "48px",
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as typeof fetch,
  });

  assert.equal(result.target.x, 1200);
  assert.equal(result.target.y, 800);
});

test("an unreadable reply is retried once, not guessed at", async () => {
  const store = pointerStore();
  const env: NodeJS.ProcessEnv = { ...process.env, OPENROUTER_API_KEY: "test-key" };
  delete env.NUMA_VISION_URL;

  let calls = 0;
  const flaky = (async () => {
    calls += 1;
    const content =
      calls === 1
        ? JSON.stringify({ summary: "It is up there.", label: "About", coordinates: "top" })
        : JSON.stringify({
            summary: "The About link is in the header.",
            label: "About",
            x: 513,
            y: 104,
            width: 30,
            height: 14,
            confidence: 0.9,
          });
    return new Response(
      JSON.stringify({ choices: [{ message: { content } }] }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;

  const result = await store.point("the About link", { env, fetchImpl: flaky });
  assert.equal(calls, 2);
  assert.equal(result.target.x, 513);
  assert.equal(result.target.label, "About");
});
