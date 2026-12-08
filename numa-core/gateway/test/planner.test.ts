import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import {
  PlannerError,
  describeSchema,
  extractJsonObject,
  parsePlanStep,
  planNextStep,
} from "../src/planner.ts";

const TOOL_STEP =
  '{"thought":"check the inbox","action":{"kind":"tool","toolId":"composio.gmail.fetch.emails","input":{}}}';

test("a JSON step is found inside a code fence or a chatty reply", () => {
  assert.deepEqual(extractJsonObject(`\`\`\`json\n${TOOL_STEP}\n\`\`\``), JSON.parse(TOOL_STEP));
  assert.deepEqual(extractJsonObject(`Sure, here you go:\n${TOOL_STEP}\nHope that helps!`), JSON.parse(TOOL_STEP));
});

test("braces inside strings do not end the object early", () => {
  const tricky = '{"thought":"say {hi}","action":{"kind":"done","summary":"wrote {x}"}}';
  assert.deepEqual(extractJsonObject(tricky), JSON.parse(tricky));
});

test("an unclosed or absent object is an error, not a guess", () => {
  assert.throws(() => extractJsonObject("no json here"), PlannerError);
  assert.throws(() => extractJsonObject('{"thought":"cut off"'), PlannerError);
  assert.throws(() => extractJsonObject('{"thought": }'), /not valid JSON/);
});

test("a step must name a known action kind", () => {
  assert.throws(
    () => parsePlanStep('{"thought":"hmm","action":{"kind":"click","x":1}}'),
    /did not match the contract/,
  );
  // A tool step without an input is still a tool step; the tool's own schema
  // decides whether the input is usable.
  assert.deepEqual(parsePlanStep('{"thought":"t","action":{"kind":"tool","toolId":"app.launch"}}'), {
    thought: "t",
    action: { kind: "tool", toolId: "app.launch", input: {} },
  });
});

test("one formatting slip is repaired, not fatal", async () => {
  const replies = ["I'll check the inbox now.", TOOL_STEP];
  let prompts: string[] = [];
  const step = await planNextStep(async (prompt) => {
    prompts.push(prompt);
    return replies.shift() ?? "";
  }, { goal: "check mail", tools: [], history: [], remaining: 5 });

  assert.equal(step.action.kind, "tool");
  assert.equal(prompts.length, 2);
  assert.match(prompts[1] ?? "", /previous reply was rejected/);
});

test("two bad replies fail the job instead of acting on a guess", async () => {
  await assert.rejects(
    () =>
      planNextStep(async () => "I am not going to follow the contract.", {
        goal: "do the thing",
        tools: [],
        history: [],
        remaining: 5,
      }),
    /could not produce a valid step/,
  );
});

test("the input schema is rendered with required and optional fields", () => {
  assert.equal(
    describeSchema(
      z.object({
        query: z.string(),
        limit: z.number().optional(),
        mode: z.enum(["any", "all"]),
        tags: z.array(z.string()),
      }),
    ),
    '{ "query": string (required), "limit": number (optional), "mode": one of "any" | "all" (required), "tags": array of string (required) }',
  );

  // Defaults are optional in practice, so they must not read as required.
  assert.equal(describeSchema(z.object({ value: z.string().default("x") })), '{ "value": string (optional) }');
  // An empty input is shown as empty, not as a missing schema.
  assert.equal(describeSchema(z.object({})), "{}");
});

test("the prompt carries the goal, the tools, the history and the answer", async () => {
  let seen = "";
  await planNextStep(
    async (prompt) => {
      seen = prompt;
      return JSON.stringify({ thought: "ok", action: { kind: "done", summary: "done" } });
    },
    {
      goal: "email every sponsor",
      tools: [{ id: "composio.gmail.send", description: "sends mail", risk: "high", permissionLevel: 3 }],
      history: [{ n: 1, kind: "tool", text: "succeeded: read 12 emails" }],
      remaining: 7,
      answer: "use the work account",
    },
  );

  assert.match(seen, /email every sponsor/);
  assert.match(seen, /composio\.gmail\.send \(risk high, permission 3\): sends mail/);
  assert.match(seen, /succeeded: read 12 emails/);
  assert.match(seen, /The user answered your last question: "use the work account"/);
  assert.match(seen, /7 step\(s\) remain/);
});
