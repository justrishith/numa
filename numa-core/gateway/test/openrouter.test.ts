import assert from "node:assert/strict";
import test from "node:test";
import { Conversation, ModelUnavailableError, complete, jsonFromReply } from "../src/openrouter.ts";

function reply(text: string): Response {
  return new Response(JSON.stringify({ choices: [{ message: { content: text } }] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

const env = { ...process.env, OPENROUTER_API_KEY: "test-key" } as NodeJS.ProcessEnv;

test("a spoken answer is one bounded model call, with no tool loop", async () => {
  const seen: string[] = [];
  const result = await complete(
    { model: "google/gemini-3.6-flash", messages: [{ role: "user", content: "hello" }] },
    {
      env,
      fetchImpl: (async (_input: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as { model: string };
        seen.push(body.model);
        return reply("Hi.");
      }) as typeof fetch,
    },
  );

  assert.deepEqual(seen, ["google/gemini-3.6-flash"]);
  assert.equal(result.text, "Hi.");
  assert.equal(result.model, "google/gemini-3.6-flash");
});

test("a provider fault falls through to the next model instead of going mute", async () => {
  const seen: string[] = [];
  const result = await complete(
    { model: "google/gemini-3.6-flash", messages: [{ role: "user", content: "hello" }] },
    {
      env,
      fetchImpl: (async (_input: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as { model: string };
        seen.push(body.model);
        if (seen.length === 1) {
          return new Response(JSON.stringify({ error: { message: "upstream hiccup" } }), {
            status: 503,
          });
        }
        return reply("Second time worked.");
      }) as typeof fetch,
    },
  );

  assert.equal(seen.length, 2);
  assert.equal(result.model, "google/gemini-2.5-flash-lite");
  assert.equal(result.text, "Second time worked.");
});

test("a bad request is reported instead of retried on every model", async () => {
  let calls = 0;
  await assert.rejects(
    complete(
      { model: "google/gemini-3.6-flash", messages: [{ role: "user", content: "hello" }] },
      {
        env,
        fetchImpl: (async () => {
          calls += 1;
          return new Response(JSON.stringify({ error: { message: "bad image" } }), { status: 400 });
        }) as typeof fetch,
      },
    ),
    (error: Error) => error instanceof ModelUnavailableError && /bad image/.test(error.message),
  );
  assert.equal(calls, 1);
});

test("no key is a configuration message, not a crash", async () => {
  const bare: NodeJS.ProcessEnv = { ...process.env };
  delete bare.OPENROUTER_API_KEY;
  await assert.rejects(
    complete(
      { model: "google/gemini-3.6-flash", messages: [{ role: "user", content: "hello" }] },
      { env: bare },
    ),
    /OPENROUTER_API_KEY/,
  );
});

test("the conversation keeps recent turns and drops the oldest", () => {
  const conversation = new Conversation(4, 1000);
  for (let index = 0; index < 6; index += 1) conversation.add("user", `turn ${index}`);
  assert.equal(conversation.size, 4);
  assert.equal(conversation.history()[0]?.content, "turn 2");
  conversation.reset();
  assert.equal(conversation.size, 0);
});

test("a fenced or chatty JSON reply is still read", () => {
  assert.deepEqual(jsonFromReply('```json\n{"ok":true}\n```'), { ok: true });
  assert.deepEqual(jsonFromReply('Here you go: {"ok":true} — done'), { ok: true });
  assert.equal(jsonFromReply("no object here"), null);
});
