import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { Store, type JobRow } from "../src/db.ts";
import { EventBus, type NumaEvent } from "../src/events.ts";
import { ExecutionEngine } from "../src/execution.ts";
import { JobRunner, type PlannerFactory } from "../src/jobs.ts";
import { defineTool, ToolRegistry } from "../src/registry.ts";

/** A tool step, in the planner's exact wire format. */
function step(toolId: string, input: Record<string, unknown> = {}): string {
  return JSON.stringify({ thought: `run ${toolId}`, action: { kind: "tool", toolId, input } });
}

const DONE = JSON.stringify({
  thought: "the observation proves it",
  action: { kind: "done", summary: "Wrote the note." },
});

function harness(
  replies: string[],
  options: { toolPermission?: 1 | 2; onPrompt?: (prompt: string) => void } = {},
) {
  const store = new Store(":memory:");
  const bus = new EventBus();
  const registry = new ToolRegistry();
  const events: NumaEvent[] = [];
  bus.subscribe((event) => events.push(event));

  let calls = 0;

  const planner: PlannerFactory = async () => {
    let index = 0;
    return {
      call: async (prompt: string) => {
        options.onPrompt?.(prompt);
        const reply = replies[Math.min(index, replies.length - 1)] ?? "";
        index += 1;
        return reply;
      },
      close: async () => {},
    };
  };
  registry.register(
    defineTool<{ value: string }>({
      id: "test.write",
      description: "writes a value",
      risk: "low",
      permissionLevel: options.toolPermission ?? 1,
      inputSchema: z.object({ value: z.string().min(1) }),
      async execute(input) {
        calls += 1;
        return { ok: true, summary: `wrote ${input.value}`, data: { value: input.value } };
      },
      async verify(_result, context) {
        return { verified: true, detail: `note ${context.executionId.slice(0, 4)} is on disk` };
      },
    }),
  );

  const engine = new ExecutionEngine(store, registry, bus);
  const jobs = new JobRunner(store, engine, registry, bus, planner);
  return { store, bus, registry, engine, jobs, events, calls: () => calls };
}

async function waitFor<T>(check: () => T | null | undefined, label: string): Promise<T> {
  const deadline = Date.now() + 4000;
  for (;;) {
    const value = check();
    if (value !== null && value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function awaitStatus(jobs: JobRunner, id: string, status: JobRow["status"]): Promise<JobRow> {
  return waitFor(() => {
    const job = jobs.get(id);
    return job.status === status ? job : null;
  }, `job ${id} to be ${status}`);
}

test("a job plans a step, observes the real result, and finishes on evidence", async () => {
  const { jobs, events, calls } = harness([step("test.write", { value: "hello" }), DONE]);

  const started = await jobs.start({ goal: "write the note", sessionId: "voice" });
  assert.equal(started.status, "queued");

  const finished = await awaitStatus(jobs, started.id, "succeeded");
  assert.equal(calls(), 1);

  const result = JSON.parse(finished.result_json ?? "{}") as {
    summary?: string;
    evidence?: Array<{ toolId: string }>;
  };
  assert.equal(result.summary, "Wrote the note.");
  assert.deepEqual(
    result.evidence?.map((entry) => entry.toolId),
    ["test.write"],
  );

  const types = events.map((event) => event.type);
  for (const type of ["job.created", "job.step", "job.observed", "job.succeeded"]) {
    assert.ok(types.includes(type), `${type} should be published`);
  }
});

test("a job cannot claim a result with no verified action behind it", async () => {
  const { jobs } = harness([DONE]);

  const started = await jobs.start({ goal: "pretend to work", sessionId: "voice" });
  const finished = await awaitStatus(jobs, started.id, "failed");
  assert.match(finished.error ?? "", /without a single verified action/);
});

test("a rejected step is reported to the planner, and the job can still recover", async () => {
  // The first write is rejected before running (empty value); the second works.
  const { jobs, calls } = harness([
    step("test.write", { value: "" }),
    step("test.write", { value: "second try" }),
    DONE,
  ]);

  const started = await jobs.start({ goal: "write it twice", sessionId: "voice" });
  const finished = await awaitStatus(jobs, started.id, "succeeded");
  assert.equal(calls(), 1);

  const observations = jobs
    .steps(started.id)
    .map((entry) => (entry.data as { observation?: string } | null)?.observation ?? "")
    .join(" | ");
  assert.match(observations, /rejected before running/);
  assert.match(finished.result_json ?? "", /Wrote the note/);
});

test("the loop names the stuck call when the planner repeats a rejected step", async () => {
  // This is the live failure: the planner guessed `{}` for a tool that needs a
  // field, got "query: Required", and sent the identical call again.
  const prompts: string[] = [];
  const { jobs } = harness(
    [
      step("test.write", { value: "" }),
      step("test.write", { value: "" }),
      step("test.write", { value: "fixed" }),
      DONE,
    ],
    { onPrompt: (prompt) => prompts.push(prompt) },
  );

  const started = await jobs.start({ goal: "write the note", sessionId: "voice" });
  await awaitStatus(jobs, started.id, "succeeded");

  // The third planning turn already knows two identical calls were refused.
  const third = prompts[2] ?? "";
  assert.match(third, /WARNING: You have already sent "test\.write"/);
  assert.match(third, /2 times and it was rejected every time/);
  assert.match(third, /Do not send that call again/);

  // Before the repeat, there is nothing to warn about.
  assert.doesNotMatch(prompts[1] ?? "", /WARNING:/);
});

test("the prompt shows a tool's input shape so the planner stops guessing", async () => {
  let seen = "";
  const { jobs } = harness(
    [step("test.write", { value: "ok" }), DONE],
    { onPrompt: (prompt) => (seen = prompt) },
  );

  const started = await jobs.start({ goal: "write the note", sessionId: "voice" });
  await awaitStatus(jobs, started.id, "succeeded");

  assert.match(seen, /test\.write \(risk low, permission 1\)/);
  assert.match(seen, /"value": string \(required\)/);
});

test("a job pauses on a question and resumes from the user's answer", async () => {
  const { jobs, events } = harness([
    JSON.stringify({ thought: "blocked", action: { kind: "ask", question: "Which note?" } }),
    step("test.write", { value: "from the answer" }),
    DONE,
  ]);

  const started = await jobs.start({ goal: "write a note", sessionId: "voice" });
  const waiting = await awaitStatus(jobs, started.id, "awaiting_input");
  assert.equal(JSON.parse(waiting.answer_json ?? "{}").question, "Which note?");
  assert.deepEqual(jobs.pendingQuestion("voice")?.question, "Which note?");

  jobs.answer(started.id, "the shopping one");
  const finished = await awaitStatus(jobs, started.id, "succeeded");
  assert.match(finished.result_json ?? "", /Wrote the note/);
  assert.ok(events.some((event) => event.type === "job.answered"));
  assert.equal(jobs.pendingQuestion("voice"), null);
});

test("answering a job that is not waiting is a conflict, not a silent no-op", async () => {
  const { jobs } = harness([step("test.write", { value: "x" }), DONE]);
  const started = await jobs.start({ goal: "write", sessionId: "voice" });
  await awaitStatus(jobs, started.id, "succeeded");
  assert.throws(() => jobs.answer(started.id, "too late"), /not waiting for an answer/);
});

test("a job waits for approval, then records the approved action as evidence", async () => {
  const { jobs, events, calls } = harness(
    [step("test.write", { value: "needs a yes" }), DONE],
    { toolPermission: 2 },
  );

  const started = await jobs.start({ goal: "write a guarded note", sessionId: "voice" });
  await awaitStatus(jobs, started.id, "awaiting_approval");
  assert.equal(calls(), 0);
  assert.ok(events.some((event) => event.type === "job.approval_required"));

  await jobs.approve(started.id);
  const finished = await awaitStatus(jobs, started.id, "succeeded");
  assert.equal(calls(), 1);
  assert.match(finished.result_json ?? "", /Wrote the note/);
});

test("cancelling a job stops it mid-step and says so", async () => {
  const store = new Store(":memory:");
  const bus = new EventBus();
  const registry = new ToolRegistry();
  const events: NumaEvent[] = [];
  bus.subscribe((event) => events.push(event));
  const engine = new ExecutionEngine(store, registry, bus);

  // A planner that never answers until it is aborted, like a slow model turn.
  const planner: PlannerFactory = async () => ({
    call: (_prompt, signal) =>
      new Promise<string>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }),
    close: async () => {},
  });
  const jobs = new JobRunner(store, engine, registry, bus, planner);

  const started = await jobs.start({ goal: "take forever", sessionId: "voice" });
  await awaitStatus(jobs, started.id, "running");
  const cancelled = jobs.cancel(started.id);

  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.error, "cancelled by user");
  await waitFor(
    () => (events.some((event) => event.type === "job.cancelled") ? true : null),
    "the cancellation event",
  );
});

test("a planner that will not follow the contract fails the job instead of acting", async () => {
  const { jobs, calls } = harness(["Sure! I'll get right on that."]);

  const started = await jobs.start({ goal: "do something vague", sessionId: "voice" });
  const finished = await awaitStatus(jobs, started.id, "failed");
  assert.match(finished.error ?? "", /could not produce a valid step/);
  assert.equal(calls(), 0);
});

test("a job that repeats a completed call stops instead of burning its budget", async () => {
  const { jobs, calls } = harness([step("test.write", { value: "again" })]);

  const started = await jobs.start({ goal: "loop forever", sessionId: "voice", maxSteps: 6 });
  const finished = await awaitStatus(jobs, started.id, "failed");
  assert.match(finished.error ?? "", /stuck repeating/);
  // The call that already worked is not sent a second time.
  assert.equal(calls(), 1);
});

test("a job that never finishes stops at its step budget", async () => {
  const { jobs, calls } = harness([
    step("test.write", { value: "one" }),
    step("test.write", { value: "two" }),
  ]);

  const started = await jobs.start({ goal: "loop forever", sessionId: "voice", maxSteps: 2 });
  const finished = await awaitStatus(jobs, started.id, "failed");
  assert.match(finished.error ?? "", /used all 2 steps/);
  assert.equal(calls(), 2);
});

test("a restart marks unfinished jobs failed instead of leaving them alive", async () => {
  const { store, jobs } = harness([DONE]);
  store.createJob({
    id: "job-stale",
    sessionId: "voice",
    goal: "half done",
    maxSteps: 10,
    createdAt: new Date().toISOString(),
  });
  store.updateJob("job-stale", {
    status: "running",
    updatedAt: new Date().toISOString(),
  });

  assert.equal(jobs.recoverInterrupted(), 1);
  const row = jobs.get("job-stale");
  assert.equal(row.status, "failed");
  assert.match(row.error ?? "", /interrupted by a gateway restart/);
});
