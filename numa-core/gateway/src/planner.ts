/**
 * The step planner for long-running jobs.
 *
 * A job is a goal, not a command. Something has to decide what to do next, look
 * at what actually happened, and decide again. This module owns that decision
 * and nothing else: it never executes a tool, so every action still goes
 * through policy, approval and verification in the execution engine.
 *
 * The contract is deliberately strict. The model returns one JSON object per
 * turn; anything else is a failure, not something to guess at. A planner that
 * cannot say what it wants to do next is a planner NUMA must not act on.
 */

import { z } from "zod";

export interface PlannerTool {
  id: string;
  description: string;
  risk: string;
  permissionLevel: number;
  /** A compact render of the tool's input shape, so the planner stops guessing. */
  schema?: string;
}

/** One line of what has already happened, in the planner's own words plus facts. */
export interface PlannerHistoryEntry {
  n: number;
  kind: "tool" | "ask" | "answer" | "note";
  text: string;
}

export interface PlannerInput {
  goal: string;
  tools: PlannerTool[];
  history: PlannerHistoryEntry[];
  remaining: number;
  /** The user's reply to the planner's last question, when there is one. */
  answer?: string;
  /** Why the previous attempt was rejected, so the retry can fix itself. */
  correction?: string;
  /** A hard warning from the loop, e.g. this exact step already failed twice. */
  warning?: string;
}

const toolAction = z.object({
  kind: z.literal("tool"),
  toolId: z.string().min(1),
  input: z.record(z.unknown()).default({}),
});

const askAction = z.object({
  kind: z.literal("ask"),
  question: z.string().min(1).max(400),
});

const doneAction = z.object({
  kind: z.literal("done"),
  summary: z.string().min(1).max(1200),
});

const failAction = z.object({
  kind: z.literal("fail"),
  reason: z.string().min(1).max(1200),
});

export const planStepSchema = z.object({
  thought: z.string().max(1200).default(""),
  action: z.discriminatedUnion("kind", [toolAction, askAction, doneAction, failAction]),
});

export type PlanStep = z.infer<typeof planStepSchema>;
export type PlanAction = PlanStep["action"];

export type PlannerCall = (prompt: string, signal?: AbortSignal) => Promise<string>;

export class PlannerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PlannerError";
  }
}

function toolLine(tool: PlannerTool): string {
  const risk = `risk ${tool.risk}, permission ${tool.permissionLevel}`;
  const input = tool.schema ? ` input ${tool.schema}` : "";
  return `- ${tool.id} (${risk}): ${tool.description}${input}`;
}

type ZodDef = {
  typeName?: string;
  type?: z.ZodTypeAny;
  innerType?: z.ZodTypeAny;
  values?: string[];
  shape?: () => Record<string, z.ZodTypeAny>;
};

function defOf(schema: z.ZodTypeAny): ZodDef {
  return ((schema as unknown as { _def?: ZodDef })._def ?? {}) as ZodDef;
}

/**
 * A compact render of a tool's input, for the planner prompt.
 *
 * The planner used to get only a tool's name and prose, so it guessed the input
 * and repeated the same rejected call. Showing required fields is the difference
 * between "it knows what to pass" and "it retries until the step budget runs out".
 */
export function describeSchema(schema: z.ZodTypeAny, depth = 0): string {
  const def = defOf(schema);
  switch (def.typeName) {
    case "ZodOptional":
    case "ZodDefault":
    case "ZodNullable":
    case "ZodEffects":
      return def.innerType ? describeSchema(def.innerType, depth) : "any";
    case "ZodObject": {
      if (depth >= 2) return "object";
      const shape = typeof def.shape === "function" ? def.shape() : {};
      const parts = Object.entries(shape).map(([key, value]) => {
        const inner = defOf(value);
        const optional =
          inner.typeName === "ZodOptional" ||
          inner.typeName === "ZodDefault" ||
          inner.typeName === "ZodNullable";
        return `"${key}": ${describeSchema(value, depth + 1)}${optional ? " (optional)" : " (required)"}`;
      });
      return parts.length ? `{ ${parts.join(", ")} }` : "{}";
    }
    case "ZodArray":
      return def.type ? `array of ${describeSchema(def.type, depth + 1)}` : "array";
    case "ZodEnum":
      return `one of ${(def.values ?? []).map((value) => `"${value}"`).join(" | ")}`;
    case "ZodString":
      return "string";
    case "ZodNumber":
      return "number";
    case "ZodBoolean":
      return "boolean";
    case "ZodRecord":
      return "object";
    default:
      return "any";
  }
}

export function buildPlannerPrompt(input: PlannerInput): string {
  const history =
    input.history.length === 0
      ? "Nothing yet. This is the first step."
      : input.history
          .map((entry) => `${entry.n}. ${entry.kind.toUpperCase()}: ${entry.text}`)
          .join("\n");

  const answer = input.answer
    ? `\nThe user answered your last question: "${input.answer}"\n`
    : "";
  const warning = input.warning ? `\nWARNING: ${input.warning}\n` : "";
  const correction = input.correction
    ? `\nYour previous reply was rejected: ${input.correction}\nReply with a single JSON object that follows the contract.\n`
    : "";

  return `You are the planner inside NUMA's job loop, running on the user's Windows machine.
You never perform actions yourself and you never use tools of your own. You choose exactly ONE next step. NUMA executes it and reports what actually happened, then you choose again.

GOAL
${input.goal}

RULES
- One step at a time. Pick the narrowest tool that makes progress.
- You only know what the observations below say. Never assume an action worked.
- If a step failed, try a different approach or ask the user. Do not repeat a failed step unchanged.
- A tool that already succeeded with the same input must not be called again. Its observation above IS the result: read the data and use it.
- When the data already in the observations answers the goal, reply with "done" and summarize that data. Do not fetch it a second time to feel sure.
- Use "ask" only when you are blocked by a decision or a fact no tool can discover. One short question, in the user's words.
- Use "done" only when the observations prove the goal is met. The summary must be true of those observations and must not claim anything they do not show.
- Use "fail" when the goal cannot be met, and say why.
- ${input.remaining} step(s) remain. Work within them.

AVAILABLE TOOLS
${input.tools.map(toolLine).join("\n")}

WHAT HAS HAPPENED SO FAR
${history}
${answer}${warning}${correction}
Reply with exactly one JSON object and no other text. No prose, no code fence. One of:
{"thought":"why this step","action":{"kind":"tool","toolId":"<id>","input":{}}}
{"thought":"why I am blocked","action":{"kind":"ask","question":"..."}}
{"thought":"why the goal is met","action":{"kind":"done","summary":"..."}}
{"thought":"why this cannot be done","action":{"kind":"fail","reason":"..."}}`;
}

/**
 * Pull the first balanced JSON object out of a model reply.
 *
 * Models wrap JSON in prose or fences even when told not to. Extracting the
 * object is fair; inventing one is not, so anything unparseable throws.
 */
export function extractJsonObject(text: string): unknown {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = (fenced?.[1] ?? text) as string;
  const start = body.indexOf("{");
  if (start < 0) throw new PlannerError("the reply contained no JSON object");

  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < body.length; i += 1) {
    const char = body[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        const slice = body.slice(start, i + 1);
        try {
          return JSON.parse(slice) as unknown;
        } catch (error) {
          throw new PlannerError(
            `the reply was not valid JSON: ${(error as Error).message}`,
          );
        }
      }
    }
  }
  throw new PlannerError("the reply's JSON object was never closed");
}

/** Parse one planner reply into a validated step, or say precisely why not. */
export function parsePlanStep(text: string): PlanStep {
  const raw = extractJsonObject(text);
  const parsed = planStepSchema.safeParse(raw);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("; ");
    throw new PlannerError(`the step did not match the contract: ${detail}`);
  }
  return parsed.data;
}

/**
 * Ask for the next step, with exactly one corrective retry.
 *
 * One retry is enough to fix a formatting slip; more than that means the model
 * is not following the contract at all, and a job must not spin on that.
 */
export async function planNextStep(
  call: PlannerCall,
  input: PlannerInput,
  signal?: AbortSignal,
): Promise<PlanStep> {
  let correction = input.correction;
  let lastError: PlannerError | null = null;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const prompt = buildPlannerPrompt(
      correction ? { ...input, correction } : input,
    );
    if (process.env.NUMA_JOB_DEBUG) {
      // Off by default; a stuck job is much cheaper to diagnose from the exact
      // prompt than from guesses about what the model was shown.
      console.error(`[planner] prompt (${prompt.length} chars):\n${prompt}`);
    }
    const reply = await call(prompt, signal);
    try {
      return parsePlanStep(reply);
    } catch (error) {
      if (!(error instanceof PlannerError)) throw error;
      lastError = error;
      correction = error.message;
    }
  }

  throw new PlannerError(
    `the planner could not produce a valid step: ${lastError?.message ?? "unknown error"}`,
  );
}
