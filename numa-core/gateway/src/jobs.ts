/**
 * Jobs: work that outlives one spoken turn.
 *
 * A command is "open chrome" — one tool, one verification, two seconds. A job is
 * "research these sponsors and email them" — many steps, minutes, questions in
 * the middle, and a claim at the end. The difference matters because a job can
 * be interrupted, resumed, and inspected while it runs, and because its final
 * claim has to be backed by the steps that actually happened.
 *
 * The loop here is intentionally small. It plans one step, runs it through the
 * execution engine (so policy, approval and verification all still apply),
 * records the real observation, and plans again. It never trusts the planner's
 * word for what happened: the observation comes from the engine.
 */

import { randomUUID } from "node:crypto";
import type { ExecutionRow, JobRow, JobStatus, RequestedBy, Store } from "./db.ts";
import type { EventBus } from "./events.ts";
import type { ExecutionEngine } from "./execution.ts";
import { PlannerError, type PlannerCall, type PlannerHistoryEntry, planNextStep } from "./planner.ts";
import { describeSchema } from "./planner.ts";
import type { ToolRegistry } from "./registry.ts";

export const DEFAULT_MAX_STEPS = 40;
/** A job that has run this long is stuck, not working. */
export const DEFAULT_JOB_BUDGET_MS = 30 * 60 * 1000;

export interface PlannerSession {
  call: PlannerCall;
  close(): Promise<void>;
}

/** One planner conversation per job, so two jobs never share a context. */
export type PlannerFactory = (job: JobRow) => Promise<PlannerSession>;

export interface JobRequest {
  goal: string;
  sessionId: string;
  requestedBy?: RequestedBy;
  maxSteps?: number;
}

export class JobError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode: number) {
    super(message);
    this.name = "JobError";
    this.statusCode = statusCode;
  }
}

interface Waiter {
  resolve: (text: string) => void;
  reject: (error: Error) => void;
}

class JobCancelledError extends Error {
  constructor() {
    super("job cancelled");
    this.name = "JobCancelledError";
  }
}

/** What a finished step looked like, as the planner and the user both need it. */
interface StepRecord {
  n: number;
  kind: "tool" | "ask" | "answer" | "note";
  text: string;
  ok?: boolean;
}

function parseJson<T>(raw: string | null): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

/** JSON with sorted keys, so `{a,b}` and `{b,a}` count as the same call. */
function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  return `{${entries.map(([key, inner]) => `${JSON.stringify(key)}:${stableJson(inner)}`).join(",")}}`;
}

/** One signature per distinct call, so a repeat is recognizable. */
export function callSignature(toolId: string, input: unknown): string {
  return `${toolId} ${stableJson(input)}`;
}

/** Count a call the executor refused, so a repeat can be called out. */
export function noteRejection(
  rejected: Map<string, { toolId: string; input: unknown; count: number }>,
  toolId: string,
  input: unknown,
): void {
  const key = callSignature(toolId, input);
  const prior = rejected.get(key);
  rejected.set(key, { toolId, input, count: (prior?.count ?? 0) + 1 });
}

/** A tool that finally worked clears its warnings; they are no longer actionable. */
export function clearRejections(
  rejected: Map<string, { toolId: string; input: unknown; count: number }>,
  toolId: string,
): void {
  for (const [key, entry] of rejected) {
    if (entry.toolId === toolId) rejected.delete(key);
  }
}

/**
 * The warning the loop gives the planner when it is stuck on one call.
 *
 * Two identical rejections is not bad luck, it is the planner not reading the
 * observation. Saying so explicitly, with the call spelled out, is what turns a
 * step-budget burnout into a corrected step.
 */
export function repeatWarning(
  rejected: Map<string, { toolId: string; input: unknown; count: number }>,
): string | undefined {
  for (const entry of rejected.values()) {
    if (entry.count < 2) continue;
    return `You have already sent "${entry.toolId}" with input ${JSON.stringify(entry.input)} ${entry.count} times and it was rejected every time. Do not send that call again. Change the input to satisfy the schema shown above, or use a different tool.`;
  }
  return undefined;
}

/** A compact, honest description of what a tool run actually did. */
function observationOf(row: ExecutionRow): string {
  const result = parseJson<{ summary?: string; data?: unknown }>(row.result_json);
  const verification = parseJson<{ detail?: string; verified?: boolean }>(
    row.verification_json,
  );

  if (row.status === "succeeded") {
    const summary = result?.summary?.trim() || "done";
    const detail = verification?.detail?.trim();
    const data =
      result?.data === undefined ? "" : ` data=${compactData(result.data)}`;
    return `succeeded: ${summary}${detail ? ` (verified: ${detail})` : ""}${data}`;
  }
  if (row.status === "cancelled") return "cancelled by the user";
  if (row.status === "awaiting_approval") return "waiting for the user's approval";
  return `failed: ${row.error ?? result?.summary ?? "unknown error"}`;
}

/**
 * A result the planner can read inside one prompt.
 *
 * The old 1200-character cut landed in the middle of a JSON field, so the
 * planner received something that did not parse as JSON and read as a failed
 * call — which is how a job kept re-running a call that had already worked.
 * Trimming the shape (long strings, deep nesting, null fields) keeps the
 * structure and the first few items intact, and the budget is bigger.
 */
function trimForPrompt(value: unknown, depth = 0): unknown {
  if (typeof value === "string") {
    return value.length > 200 ? `${value.slice(0, 197)}...` : value;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 10).map((entry) => trimForPrompt(entry, depth + 1));
  }
  if (value && typeof value === "object") {
    if (depth >= 4) return "[...]";
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      if (inner === null || inner === undefined) continue;
      out[key] = trimForPrompt(inner, depth + 1);
    }
    return out;
  }
  return value;
}

function compactData(data: unknown, budget = 2400): string {
  const text = JSON.stringify(trimForPrompt(data)) ?? "";
  return text.length <= budget ? text : `${text.slice(0, budget)}...`;
}

/** Count a call that already succeeded, so a pointless repeat is visible. */
export function noteSuccessRun(
  runs: Map<string, { toolId: string; input: unknown; count: number }>,
  toolId: string,
  input: unknown,
): void {
  const key = callSignature(toolId, input);
  const prior = runs.get(key);
  runs.set(key, { toolId, input, count: (prior?.count ?? 0) + 1 });
}

/** Did this exact call already succeed in this job? */
export function successRunCount(
  runs: Map<string, { toolId: string; input: unknown; count: number }>,
  toolId: string,
  input: unknown,
): number {
  return runs.get(callSignature(toolId, input))?.count ?? 0;
}

/** The warning for a planner about to re-run a call that already worked. */
export function repeatedSuccessWarning(
  runs: Map<string, { toolId: string; input: unknown; count: number }>,
): string | undefined {
  for (const entry of runs.values()) {
    if (entry.count < 1) continue;
    return `"${entry.toolId}" with input ${JSON.stringify(entry.input)} already succeeded in this job. Its observation is in the history above, with the data it returned. Do not call it again; read that data and take the next step, or say "done" if the goal is met.`;
  }
  return undefined;
}

export class JobRunner {
  readonly #store: Store;
  readonly #engine: ExecutionEngine;
  readonly #registry: ToolRegistry;
  readonly #bus: EventBus;
  readonly #plannerFactory: PlannerFactory;
  readonly #clock: () => Date;
  readonly #budgetMs: number;
  readonly #waiters = new Map<string, Waiter>();
  readonly #controllers = new Map<string, AbortController>();
  readonly #running = new Set<string>();

  constructor(
    store: Store,
    engine: ExecutionEngine,
    registry: ToolRegistry,
    bus: EventBus,
    plannerFactory: PlannerFactory,
    options: { clock?: () => Date; budgetMs?: number } = {},
  ) {
    this.#store = store;
    this.#engine = engine;
    this.#registry = registry;
    this.#bus = bus;
    this.#plannerFactory = plannerFactory;
    this.#clock = options.clock ?? (() => new Date());
    this.#budgetMs = options.budgetMs ?? DEFAULT_JOB_BUDGET_MS;
  }

  #now(): string {
    return this.#clock().toISOString();
  }

  #emit(jobId: string, type: string, data: Record<string, unknown> = {}): void {
    this.#bus.publish({
      type,
      executionId: jobId,
      jobId,
      at: this.#now(),
      data: { jobId, ...data },
    });
  }

  #load(id: string): JobRow {
    const row = this.#store.getJob(id);
    if (!row) throw new JobError(`job not found: ${id}`, 404);
    return row;
  }

  #setStatus(id: string, status: JobStatus, extra: { error?: string | null } = {}): void {
    this.#store.updateJob(id, {
      status,
      updatedAt: this.#now(),
      ...(status === "succeeded" || status === "failed" || status === "cancelled"
        ? { finishedAt: this.#now() }
        : {}),
      ...(extra.error !== undefined ? { error: extra.error } : {}),
    });
  }

  #record(jobId: string, n: number, kind: string, payload: unknown): void {
    this.#store.appendJobStep(jobId, n, kind, payload, this.#now());
  }

  #history(jobId: string): PlannerHistoryEntry[] {
    return this.#store.listJobSteps(jobId).flatMap((step) => {
      const payload = parseJson<Record<string, unknown>>(step.payload_json) ?? {};
      const text = typeof payload["observation"] === "string"
        ? (payload["observation"] as string)
        : typeof payload["text"] === "string"
          ? (payload["text"] as string)
          : "";
      if (!text) return [];
      const kind = step.kind === "tool" || step.kind === "ask" || step.kind === "answer"
        ? step.kind
        : "note";
      return [{ n: step.n, kind, text } satisfies PlannerHistoryEntry];
    });
  }

  // ---- public surface ---------------------------------------------------

  async start(request: JobRequest): Promise<JobRow> {
    const goal = request.goal.trim();
    if (!goal) throw new JobError("a job needs a goal", 400);

    const maxSteps = Math.min(
      Math.max(Math.trunc(request.maxSteps ?? DEFAULT_MAX_STEPS), 1),
      200,
    );
    const id = randomUUID();
    const job = this.#store.createJob({
      id,
      sessionId: request.sessionId,
      goal,
      maxSteps,
      createdAt: this.#now(),
    });
    this.#emit(id, "job.created", { goal, maxSteps, status: job.status });

    // The loop runs in the background: a job is not a request that returns when
    // the work is done. The caller gets an id and watches the events.
    void this.#drive(id, request.requestedBy ?? "text").catch((error: unknown) => {
      this.#finish(id, "failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    });
    // Return the row as accepted, not as it happens to look a millisecond later:
    // the caller is being told the job was queued, which is the truth.
    return job;
  }

  get(id: string): JobRow {
    return this.#load(id);
  }

  list(limit?: number): JobRow[] {
    return this.#store.listJobs(limit);
  }

  steps(id: string) {
    this.#load(id);
    return this.#store.listJobSteps(id).map((step) => ({
      n: step.n,
      kind: step.kind,
      at: step.at,
      data: parseJson<unknown>(step.payload_json),
    }));
  }

  /** The job waiting on this session, if the user's next words are its answer. */
  pendingQuestion(sessionId: string): { job: JobRow; question: string } | null {
    const job = this.#store
      .listJobs(20)
      .find((row) => row.session_id === sessionId && row.status === "awaiting_input");
    if (!job) return null;
    const pending = parseJson<{ question?: string }>(job.answer_json);
    if (!pending?.question) return null;
    return { job, question: pending.question };
  }

  /**
   * The job waiting on the user's approval for this session, if any.
   *
   * A job's tool step is a normal execution, so the engine also knows about it;
   * but only `approve` here resolves the loop's waiter. A spoken "yes" that
   * called the engine directly would run the tool and leave the job asleep.
   */
  pendingApproval(sessionId: string): { job: JobRow; executionId: string } | null {
    const job = this.#store
      .listJobs(20)
      .find((row) => row.session_id === sessionId && row.status === "awaiting_approval");
    if (!job) return null;
    const executionId = this.#pendingExecutionId(job.id);
    return executionId ? { job, executionId } : null;
  }

  answer(id: string, text: string): JobRow {
    const job = this.#load(id);
    if (job.status !== "awaiting_input") {
      throw new JobError(`job is ${job.status}, not waiting for an answer`, 409);
    }
    const waiter = this.#waiters.get(id);
    if (!waiter) {
      throw new JobError("job is no longer waiting for an answer", 409);
    }
    this.#waiters.delete(id);
    this.#store.updateJob(id, { answerJson: null, updatedAt: this.#now() });
    this.#setStatus(id, "running");
    this.#record(id, job.step_count, "answer", { text });
    this.#emit(id, "job.answered", { answer: text });
    waiter.resolve(text);
    return this.#load(id);
  }

  /**
   * Approve the tool run a job is waiting on. The execution engine runs and
   * verifies it before this returns, so the job resumes with a real result.
   */
  async approve(id: string): Promise<JobRow> {
    const job = this.#load(id);
    if (job.status !== "awaiting_approval") {
      throw new JobError(`job is ${job.status}, not waiting for approval`, 409);
    }
    const waiter = this.#waiters.get(id);
    if (!waiter) throw new JobError("job is no longer waiting for approval", 409);
    const pending = this.#pendingExecutionId(id);
    if (!pending) throw new JobError("the pending action is gone", 409);

    this.#waiters.delete(id);
    const row = await this.#engine.approve(pending);
    this.#setStatus(id, "running");
    this.#emit(id, "job.approved", { executionId: pending, status: row.status });
    waiter.resolve(observationOf(row));
    return this.#load(id);
  }

  cancel(id: string): JobRow {
    const job = this.#load(id);
    if (job.status === "succeeded" || job.status === "failed" || job.status === "cancelled") {
      return job;
    }
    const pending = this.#pendingExecutionId(id);
    if (pending) {
      try {
        this.#engine.cancel(pending);
      } catch {
        // The execution may already be terminal; the job still has to stop.
      }
    }
    this.#waiters.get(id)?.reject(new JobCancelledError());
    this.#waiters.delete(id);
    this.#controllers.get(id)?.abort();
    this.#finish(id, "cancelled", { error: "cancelled by user" });
    return this.#load(id);
  }

  /** Stop the newest unfinished job for a session. */
  cancelActive(sessionId: string): JobRow | null {
    const job = this.#store
      .listJobs(20)
      .find(
        (row) =>
          row.session_id === sessionId &&
          ["queued", "running", "awaiting_input", "awaiting_approval"].includes(row.status),
      );
    return job ? this.cancel(job.id) : null;
  }

  /**
   * A gateway restart cannot resume a promise that was waiting on the user, and
   * pretending otherwise would leave a job that looks alive and does nothing.
   * Mark them failed and say why.
   */
  recoverInterrupted(): number {
    let count = 0;
    for (const job of this.#store.listJobs(200)) {
      if (["queued", "running", "awaiting_input", "awaiting_approval"].includes(job.status)) {
        this.#finish(job.id, "failed", {
          error: "interrupted by a gateway restart before it finished",
        });
        count += 1;
      }
    }
    return count;
  }

  // ---- the loop ---------------------------------------------------------

  #pendingExecutionId(jobId: string): string | null {
    const steps = this.#store.listJobSteps(jobId);
    for (let i = steps.length - 1; i >= 0; i -= 1) {
      const payload = parseJson<Record<string, unknown>>(steps[i]?.payload_json ?? null);
      const executionId = payload?.["executionId"];
      if (typeof executionId === "string" && payload?.["awaitingApproval"] === true) {
        return executionId;
      }
    }
    return null;
  }

  #awaitResume(jobId: string, signal: AbortSignal): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const onAbort = () => {
        this.#waiters.delete(jobId);
        reject(new JobCancelledError());
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      this.#waiters.set(jobId, {
        resolve: (text) => {
          signal.removeEventListener("abort", onAbort);
          resolve(text);
        },
        reject: (error) => {
          signal.removeEventListener("abort", onAbort);
          reject(error);
        },
      });
    });
  }

  async #drive(jobId: string, requestedBy: RequestedBy): Promise<void> {
    if (this.#running.has(jobId)) return;
    this.#running.add(jobId);

    const controller = new AbortController();
    this.#controllers.set(jobId, controller);
    const deadline = Date.now() + this.#budgetMs;
    let session: PlannerSession | null = null;
    /**
     * Identical calls that were rejected before running, by signature.
     *
     * Repeating the same rejected call is how the planner burned the step budget
     * in the first live run: it guessed an input, got "query: Required", and sent
     * the same guess again. The prompt rule says not to repeat a failed step, but
     * a rule the model can ignore is not a mechanism, so the loop counts and says so.
     */
    const rejected = new Map<string, { toolId: string; input: unknown; count: number }>();
    /** Calls that already worked. Re-running one cannot teach the planner anything. */
    const succeeded = new Map<string, { toolId: string; input: unknown; count: number }>();

    try {
      const job = this.#load(jobId);
      this.#setStatus(jobId, "running");
      this.#emit(jobId, "job.started", { goal: job.goal });

      const tools = this.#registry.list().map((tool) => ({
        id: tool.id,
        description: tool.description,
        risk: tool.risk,
        permissionLevel: tool.permissionLevel,
        schema: describeSchema(tool.inputSchema),
      }));

      for (let step = job.step_count; step < job.max_steps; step += 1) {
        if (controller.signal.aborted) return;
        if (Date.now() > deadline) {
          this.#finish(jobId, "failed", {
            error: `ran out of time after ${step} step(s)`,
          });
          return;
        }

        const remaining = job.max_steps - step;
        const current = this.#load(jobId);
        this.#emit(jobId, "job.thinking", { step: step + 1, remaining });

        session ??= await this.#plannerFactory(current);
        const warning = repeatWarning(rejected) ?? repeatedSuccessWarning(succeeded);
        const plan = await planNextStep(
          session.call,
          {
            goal: current.goal,
            tools,
            history: this.#history(jobId),
            remaining,
            ...(warning ? { warning } : {}),
          },
          controller.signal,
        );

        this.#store.updateJob(jobId, {
          stepCount: step + 1,
          updatedAt: this.#now(),
        });
        this.#record(jobId, step + 1, "plan", {
          thought: plan.thought,
          action: plan.action,
          text: `plan: ${plan.action.kind}${"toolId" in plan.action ? ` ${plan.action.toolId}` : ""} — ${plan.thought}`,
        });
        this.#emit(jobId, "job.step", {
          step: step + 1,
          kind: plan.action.kind,
          thought: plan.thought,
        });

        if (plan.action.kind === "done") {
          this.#finishDone(jobId, plan.action.summary);
          return;
        }
        if (plan.action.kind === "fail") {
          this.#finish(jobId, "failed", { error: plan.action.reason });
          return;
        }
        if (plan.action.kind === "ask") {
          this.#store.updateJob(jobId, {
            answerJson: JSON.stringify({ question: plan.action.question }),
            updatedAt: this.#now(),
          });
          this.#setStatus(jobId, "awaiting_input");
          this.#record(jobId, step + 1, "ask", {
            question: plan.action.question,
            text: `asked the user: ${plan.action.question}`,
          });
          this.#emit(jobId, "job.question", { question: plan.action.question });
          await this.#awaitResume(jobId, controller.signal);
          continue;
        }

        // A tool step. Everything below is observed, never assumed.
        const toolId = plan.action.toolId;
        const input = plan.action.input;
        this.#emit(jobId, "job.acting", { step: step + 1, toolId });

        // An identical call that already succeeded has nothing new to return.
        // Running it again is how a job spends forty steps going nowhere, so
        // the loop answers with the observation it already has instead.
        const priorSuccesses = successRunCount(succeeded, toolId, input);
        if (priorSuccesses >= 1) {
          const existing = [...this.#history(jobId)]
            .reverse()
            .find((entry) => entry.kind === "tool" && entry.text.startsWith("succeeded:"));
          this.#record(jobId, step + 1, "tool", {
            toolId,
            input,
            observation: `not run again: this exact call already succeeded ${priorSuccesses} time(s) in this job. Earlier observation: ${
              existing?.text.slice(0, 800) ?? "see the history above"
            }`,
          });
          this.#emit(jobId, "job.observed", {
            step: step + 1,
            toolId,
            status: "repeated",
          });
          if (priorSuccesses >= 2) {
            this.#finish(jobId, "failed", {
              error: `stuck repeating ${toolId} with the same input after it already succeeded`,
            });
            return;
          }
          // Count the refusal itself, so ignoring the warning once is allowed
          // and ignoring it twice is not.
          noteSuccessRun(succeeded, toolId, input);
          continue;
        }

        let row: ExecutionRow;
        try {
          row = await this.#engine.run({
            toolId,
            input,
            sessionId: current.session_id,
            requestedBy,
          });
        } catch (error) {
          // An unknown tool or bad input is the planner's mistake, not a crash:
          // tell it what went wrong so the next step can correct it.
          const detail = error instanceof Error ? error.message : String(error);
          this.#record(jobId, step + 1, "tool", {
            toolId,
            input,
            observation: `rejected before running: ${detail}`,
          });
          noteRejection(rejected, toolId, input);
          this.#emit(jobId, "job.observed", { step: step + 1, toolId, status: "rejected" });
          continue;
        }

        if (row.status === "awaiting_approval") {
          this.#record(jobId, step + 1, "tool", {
            toolId,
            input,
            executionId: row.id,
            awaitingApproval: true,
            observation: `needs approval: ${row.tool_id}`,
          });
          this.#setStatus(jobId, "awaiting_approval");
          this.#emit(jobId, "job.approval_required", {
            step: step + 1,
            toolId,
            executionId: row.id,
            permissionLevel: row.permission_level,
            risk: row.risk,
          });
          const observed = await this.#awaitResume(jobId, controller.signal);
          const finished = this.#store.getExecution(row.id);
          this.#record(jobId, step + 1, "tool", {
            toolId,
            executionId: row.id,
            ...(finished ? { status: finished.status } : {}),
            observation: finished ? observationOf(finished) : observed,
          });
          this.#emit(jobId, "job.observed", {
            step: step + 1,
            toolId,
            status: finished?.status ?? "approved",
          });
          continue;
        }

        const observed = observationOf(row);
        clearRejections(rejected, toolId);
        if (row.status === "succeeded") noteSuccessRun(succeeded, toolId, input);
        this.#record(jobId, step + 1, "tool", {
          toolId,
          input,
          executionId: row.id,
          status: row.status,
          observation: observed,
        });
        this.#emit(jobId, "job.observed", {
          step: step + 1,
          toolId,
          status: row.status,
          observation: observed,
        });
      }

      this.#finish(jobId, "failed", {
        error: `used all ${job.max_steps} steps without finishing`,
      });
    } catch (error) {
      if (error instanceof JobCancelledError) {
        this.#finish(jobId, "cancelled", { error: "cancelled by user" });
        return;
      }
      if (error instanceof PlannerError) {
        this.#finish(jobId, "failed", { error: error.message });
        return;
      }
      if (controller.signal.aborted) {
        this.#finish(jobId, "cancelled", { error: "cancelled by user" });
        return;
      }
      throw error;
    } finally {
      this.#running.delete(jobId);
      this.#controllers.delete(jobId);
      this.#waiters.delete(jobId);
      if (session) await session.close().catch(() => {});
    }
  }

  #finishDone(jobId: string, summary: string): void {
    const steps = this.#store.listJobSteps(jobId).flatMap((step) => {
      const payload = parseJson<Record<string, unknown>>(step.payload_json) ?? {};
      return payload["status"] === "succeeded" && typeof payload["toolId"] === "string"
        ? [{ toolId: payload["toolId"] as string, observation: payload["observation"] as string }]
        : [];
    });

    // The lie detector. A job that claims a result with no successful, verified
    // action behind it is exactly the failure this whole design exists to stop.
    if (steps.length === 0) {
      this.#finish(jobId, "failed", {
        error: "finished without a single verified action to show for it",
      });
      return;
    }

    this.#store.updateJob(jobId, {
      resultJson: JSON.stringify({ summary, evidence: steps }),
      updatedAt: this.#now(),
    });
    this.#finish(jobId, "succeeded", { summary, evidence: steps.length });
  }

  #finish(
    id: string,
    status: "succeeded" | "failed" | "cancelled",
    extra: { error?: string; summary?: string; evidence?: number } = {},
  ): void {
    const job = this.#store.getJob(id);
    if (!job) return;
    if (job.status === "succeeded" || job.status === "failed" || job.status === "cancelled") {
      return;
    }
    this.#setStatus(id, status, extra.error ? { error: extra.error } : {});
    if (status === "succeeded") {
      this.#emit(id, "job.succeeded", {
        summary: extra.summary ?? "",
        evidence: extra.evidence ?? 0,
      });
    } else if (status === "cancelled") {
      this.#emit(id, "job.cancelled", {});
    } else {
      this.#emit(id, "job.failed", { error: extra.error ?? "unknown error" });
    }
  }
}
