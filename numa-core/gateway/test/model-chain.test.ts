/**
 * The model chain: one provider's quota must never become NUMA's silence.
 *
 * These cases are about behaviour the user can hear. A quota error is only
 * acceptable once every model in the chain has refused; until then the lane
 * takes the next model and the answer still arrives.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_MODEL_CHAIN,
  askOpenCode,
  isModelFailure,
  resetOpenCodeState,
  resolveModel,
  rotateModel,
} from "../src/opencode.ts";
import { UpstreamError } from "../src/audio.ts";

const config = { url: "http://127.0.0.1:9999", headers: {} };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function catalog(entries: { provider: string; model: string; tools?: boolean }[]) {
  return {
    data: entries.map((entry) => ({
      providerID: entry.provider,
      modelID: entry.model,
      status: "active",
      ...(entry.tools === undefined ? {} : { capabilities: { tools: entry.tools } }),
    })),
  };
}

function withEnv<T>(values: Record<string, string | undefined>, run: () => Promise<T>): Promise<T> {
  const previous: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(values)) {
    previous[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetOpenCodeState();
  return run().finally(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    resetOpenCodeState();
  });
}

test("a configured model the server does not offer is skipped, not tried", async () => {
  await withEnv({ NUMA_OPENCODE_MODELS: "github-copilot/auto" }, async () => {
    const fakeFetch = (async (input: string | URL) => {
      if (String(input).endsWith("/api/model")) {
        return json(catalog([{ provider: "google", model: "gemini-3.6-flash", tools: true }]));
      }
      return json({}, 404);
    }) as typeof fetch;

    const resolved = await resolveModel(fakeFetch, config);
    assert.equal(resolved.model, "google/gemini-3.6-flash");
  });
});

test("a single override is tried first but keeps the default chain behind it", async () => {
  await withEnv({ NUMA_OPENCODE_MODEL: "gone/model", NUMA_OPENCODE_MODELS: undefined }, async () => {
    const fakeFetch = (async (input: string | URL) => {
      if (String(input).endsWith("/api/model")) {
        return json(catalog([{ provider: "opencode", model: "deepseek-v4.1-flash-free", tools: true }]));
      }
      return json({}, 404);
    }) as typeof fetch;

    const resolved = await resolveModel(fakeFetch, config);
    assert.equal(resolved.model, "opencode/deepseek-v4.1-flash-free");
    assert.ok(DEFAULT_MODEL_CHAIN.includes(resolved.model));
  });
});

test("a quota failure falls through to the next model and the answer still arrives", async () => {
  await withEnv({ NUMA_OPENCODE_MODELS: "alpha/one,beta/two" }, async () => {
    const sessions: string[] = [];
    const fakeFetch = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/api/model")) {
        return json(catalog([{ provider: "alpha", model: "one" }, { provider: "beta", model: "two" }]));
      }
      if (url.endsWith("/api/session")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          model?: { providerID?: string };
        };
        const id = `ses_${body.model?.providerID ?? "unknown"}`;
        sessions.push(id);
        return json({ data: { id } });
      }
      if (url.endsWith("/prompt")) {
        if (url.includes("ses_alpha")) {
          return json({ message: "Rate limit exceeded: free model requests per day" }, 429);
        }
        return json({});
      }
      if (url.endsWith("/wait")) return json({});
      if (url.endsWith("/message")) {
        return json({
          data: [{ type: "assistant", content: [{ type: "text", text: "answered by the second model" }] }],
        });
      }
      return json({}, 404);
    }) as typeof fetch;

    const result = await askOpenCode("what's the weather", fakeFetch, config);
    assert.equal(result.text, "answered by the second model");
    // One session per model: the failed provider is not asked twice.
    assert.deepEqual(sessions, ["ses_alpha", "ses_beta"]);
  });
});

test("the chain gives up only after every model refuses", async () => {
  await withEnv({ NUMA_OPENCODE_MODELS: "alpha/one,beta/two" }, async () => {
    const sessions: string[] = [];
    const fakeFetch = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/api/model")) {
        return json(catalog([{ provider: "alpha", model: "one" }, { provider: "beta", model: "two" }]));
      }
      if (url.endsWith("/api/session")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          model?: { providerID?: string };
        };
        const id = `ses_${body.model?.providerID ?? "unknown"}`;
        sessions.push(id);
        return json({ data: { id } });
      }
      if (url.endsWith("/prompt")) return json({ message: "Payment required to access this resource" }, 402);
      return json({}, 404);
    }) as typeof fetch;

    await assert.rejects(
      askOpenCode("anything", fakeFetch, config),
      (error: unknown) => (error as { statusCode?: number }).statusCode === 402,
    );
    assert.deepEqual(sessions, ["ses_alpha", "ses_beta"]);
  });
});

test("rotation stops at the end of the chain instead of looping", async () => {
  await withEnv({ NUMA_OPENCODE_MODELS: "alpha/one" }, async () => {
    const fakeFetch = (async (input: string | URL) => {
      if (String(input).endsWith("/api/model")) {
        return json(catalog([{ provider: "alpha", model: "one" }]));
      }
      return json({}, 404);
    }) as typeof fetch;

    await resolveModel(fakeFetch, config);
    assert.equal(rotateModel(), false);
  });
});

test("a catalog variant is kept and sends the provider's own model name", async () => {
  await withEnv({ NUMA_OPENCODE_MODELS: "openai/gpt-5.6-luna-fast" }, async () => {
    let sent: { providerID?: string; id?: string } | null = null;
    const fakeFetch = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/api/model")) {
        return json({
          data: [
            {
              id: "gpt-5.6-luna-fast",
              modelID: "gpt-5.6-luna",
              providerID: "openai",
              status: "active",
              enabled: true,
              capabilities: { tools: true },
            },
          ],
        });
      }
      if (url.endsWith("/api/session")) {
        sent = (JSON.parse(String(init?.body ?? "{}")) as { model?: { providerID?: string; id?: string } })
          .model ?? null;
        return json({ data: { id: "ses_luna" } });
      }
      if (url.endsWith("/prompt") || url.endsWith("/wait")) return json({});
      if (url.endsWith("/message")) {
        return json({ data: [{ type: "assistant", content: [{ type: "text", text: "pong" }] }] });
      }
      return json({}, 404);
    }) as typeof fetch;

    const resolved = await resolveModel(fakeFetch, config);
    assert.equal(resolved.model, "openai/gpt-5.6-luna-fast");

    const result = await askOpenCode("ping", fakeFetch, config);
    assert.equal(result.text, "pong");
    assert.deepEqual(sent, { providerID: "openai", id: "gpt-5.6-luna" });
  });
});

test("a bad request is not treated as a model failure", () => {
  assert.equal(isModelFailure(new UpstreamError("message is empty", 400)), false);
  assert.equal(isModelFailure(new UpstreamError("bad tool input", 422)), false);
  assert.equal(isModelFailure(new UpstreamError("quota exhausted", 503)), true);
  assert.equal(isModelFailure(new UpstreamError("Invalid credential", 400)), true);
  assert.equal(
    isModelFailure(new UpstreamError("The requested model is not supported.", 400)),
    true,
  );
});
