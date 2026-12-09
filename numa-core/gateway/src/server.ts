import websocket from "@fastify/websocket";
import Fastify, { type FastifyError, type FastifyInstance } from "fastify";
import { z } from "zod";
import { appIndex } from "./apps.ts";
import { MAX_SPEECH_BYTES, UpstreamError, deepgramKey, synthesize, transcribe } from "./audio.ts";
import type { ExecutionRow, JobRow, Store } from "./db.ts";
import type { EventBus } from "./events.ts";
import { ExecutionError, type ExecutionEngine } from "./execution.ts";
import type { JobRunner } from "./jobs.ts";
import { JobError } from "./jobs.ts";
import { askFast } from "./fast-chat.ts";
import {
  activeModel,
  closeOpenCodeSession,
  interruptOpenCode,
  modelChainSnapshot,
  OpenCodeCancelledError,
  openCodeHealth,
  resolveModel,
  spokenUpstreamError,
} from "./opencode.ts";
import type { ToolRegistry } from "./registry.ts";
import { type RouteMatch, approvalIntent, jobGoal, routeText } from "./router.ts";
import { ScreenFrameStore, ScreenFrameStaleError, ScreenTargetNotFoundError, ScreenVisionUnavailableError } from "./screen.ts";
import { ModelUnavailableError, chatModel, openRouterKey, visionModel } from "./openrouter.ts";

const executionRequestSchema = z.object({
  toolId: z.string().min(1),
  input: z.unknown().optional(),
  sessionId: z.string().min(1).max(200).default("local"),
  requestedBy: z.enum(["voice", "text", "telegram", "routine"]).optional(),
  idempotencyKey: z.string().min(1).max(200).optional(),
});

const jobRequestSchema = z.object({
  goal: z.string().min(3).max(2000),
  sessionId: z.string().min(1).max(200).default("local"),
  requestedBy: z.enum(["voice", "text", "telegram", "routine"]).optional(),
  maxSteps: z.number().int().min(1).max(200).optional(),
});

const jobAnswerSchema = z.object({
  text: z.string().min(1).max(2000),
});

const commandSchema = z.object({
  text: z.string().min(1).max(500),
  sessionId: z.string().min(1).max(200).default("local"),
  requestedBy: z.enum(["voice", "text", "telegram", "routine"]).optional(),
});

const askSchema = z.object({
  text: z.string().min(1).max(8000),
});

const speechSchema = z.object({
  input: z.string().min(1).max(8000),
});

const screenFrameSchema = z.object({
  imageBase64: z.string().min(1).max(17_000_000),
  width: z.number().int().min(1).max(16_384),
  height: z.number().int().min(1).max(16_384),
  monitor: z.string().trim().min(1).max(200),
  cursorX: z.number().finite().optional(),
  cursorY: z.number().finite().optional(),
});

const screenAnalysisSchema = z.object({
  question: z.string().trim().min(1).max(500).optional(),
});

const screenPointSchema = z.object({
  query: z.string().trim().min(1).max(300),
});

// OpenCode now serves only the job planner, so voice turns no longer contend
// for its single session. The confirmation flag below belongs to the explicit
// "close that task" exchange, which is still reachable by voice.
let closeConfirmationPending = false;

function serialize(row: ExecutionRow) {  return {
    id: row.id,
    sessionId: row.session_id,
    toolId: row.tool_id,
    requestedBy: row.requested_by,
    input: JSON.parse(row.input_json) as unknown,
    status: row.status,
    risk: row.risk,
    permissionLevel: row.permission_level,
    approvedAt: row.approved_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    result: row.result_json ? (JSON.parse(row.result_json) as unknown) : null,
    verification: row.verification_json
      ? (JSON.parse(row.verification_json) as unknown)
      : null,
    error: row.error,
    createdAt: row.created_at,
  };
}

function parseOrNull(raw: string | null): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

function serializeJob(row: JobRow) {
  const pending = parseOrNull(row.answer_json) as { question?: string } | null;
  return {
    id: row.id,
    sessionId: row.session_id,
    goal: row.goal,
    status: row.status,
    stepCount: row.step_count,
    maxSteps: row.max_steps,
    question: pending?.question ?? null,
    result: parseOrNull(row.result_json),
    error: row.error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    finishedAt: row.finished_at,
  };
}

/**
 * What NUMA says after a fast-lane action. The status is the truth: a run that
 * never verified must not be spoken as "opening it".
 */
function spokenAppReply(row: ExecutionRow, route: RouteMatch): string {
  const result = row.result_json
    ? (JSON.parse(row.result_json) as { data?: { label?: string } })
    : null;
  const verification = row.verification_json
    ? (JSON.parse(row.verification_json) as { detail?: string })
    : null;
  const label =
    result?.data?.label ??
    (typeof route.input["app"] === "string" ? (route.input["app"] as string) : "it");
  if (row.status === "succeeded") {
    // Saying "opening" for something that was already on screen is a small lie
    // the user can see through.
    if (verification?.detail?.includes("already")) return `${label} is already open.`;
    return `Opening ${label}.`;
  }
  if (row.status === "awaiting_approval") return "That needs your approval first.";
  if (row.status === "cancelled") return "Cancelled.";
  // A launch that Windows accepted but the 12-second check missed is not a
  // failure: slow Store apps and web wrappers open without a matching title.
  // Say what is true instead of telling the user nothing happened.
  if (verification?.detail && /is starting|confirm/.test(verification.detail)) {
    return `I sent ${label} to open, but I couldn't confirm it came up.`;
  }
  return `I couldn't open ${label}.`;
}

/**
 * "point at the search bar" / "where is the send button" as a pointing turn.
 *
 * A `where is X` question only means the screen when a capture is recent, so a
 * knowledge question ("where is Lisbon") still reaches the model. The verbs
 * that can only be about the screen are explicit and get a guidance answer when
 * there is no fresh frame.
 */
function pointIntent(text: string): { query: string; explicit: boolean } | null {
  const clean = text.trim().replace(/[?.!]+$/, "");
  const explicit = clean.match(
    /^(?:point (?:at|to)|show me where(?: the| my)?|highlight|circle|underline)\s+(.+)$/i,
  );
  if (explicit?.[1]) return { query: explicit[1].trim(), explicit: true };
  const where = clean.match(/^where(?:'s| is)(?: the| my)?\s+(.+)$/i);
  if (where?.[1]) return { query: where[1].trim(), explicit: false };
  return null;
}

/** Collapse a spoken excerpt so a long task title does not run for a paragraph. */
function shortSpoken(text: unknown, limit = 110): string {
  const clean = typeof text === "string" ? text.replace(/\s+/g, " ").trim() : "";
  if (!clean) return "";
  if (clean.length <= limit) return clean;
  const cut = clean.slice(0, limit);
  // Prefer a natural break ("Sunday OS check - update…") over a hard cut.
  const dash = cut.search(/\s[-–—]\s/);
  if (dash > 8) return cut.slice(0, dash).trim();
  const space = cut.lastIndexOf(" ");
  const head = space > 40 ? cut.slice(0, space) : cut;
  return `${head.replace(/[\s,;:.\-–—]+$/, "")}…`;
}

/** "Sentinels FTC <x@y>" -> "Sentinels FTC". */
function senderName(sender: unknown): string {
  const clean = typeof sender === "string" ? sender.replace(/\s+/g, " ").trim() : "";
  if (!clean) return "";
  const angle = clean.indexOf("<");
  return (angle > 0 ? clean.slice(0, angle) : clean).trim();
}

function spokenRouteReply(row: ExecutionRow, route: RouteMatch): string {
  if (route.toolId === "app.close") {
    const app = String(route.input.app);
    return row.status === "succeeded" ? `Closed ${app}.` : `I couldn't close ${app}.`;
  }
  if (route.toolId === "music.dj") {
    const action = String(route.input.action);
    const result = row.result_json
      ? (JSON.parse(row.result_json) as {
          data?: { title?: string; artist?: string; count?: number; mode?: string };
        })
      : null;
    const data = result?.data;
    if (row.status === "succeeded") {
      // Say the actual song. "That's the current song" tells the user nothing
      // they could not already hear.
      if (action === "now_playing") {
        return data?.title
          ? `It's ${data.title}${data.artist ? ` by ${data.artist}` : ""}.`
          : "Nothing is loaded in YouTube Music.";
      }
      if (action === "play_query") {
        return data?.title
          ? `Playing ${data.title}${data.artist ? ` by ${data.artist}` : ""}.`
          : "Playing that now.";
      }
      if (action === "search") {
        return typeof data?.count === "number"
          ? `I found ${data.count} YouTube Music results.`
          : "I found some YouTube Music results.";
      }
      if (action === "queue") {
        return typeof data?.count === "number"
          ? `The queue has ${data.count} tracks.`
          : "Here's the current queue.";
      }
      if (action === "repeat") {
        if (data?.mode === "ONE") return "Repeating this track.";
        if (data?.mode === "ALL") return "Repeating the whole queue.";
        return "Repeat is off.";
      }
      const spoken: Record<string, string> = {
        shuffle: "Shuffle is on.",
        shuffle_off: "Shuffle is off.",
        like: "Liked that song.",
        dislike: "Disliked that song.",
        queue_clear: "The queue is cleared.",
        volume: "Volume changed.",
        play: "Playing music.",
        pause: "Pausing music.",
        next: "Skipping to the next track.",
        previous: "Going back one track.",
      };
      return spoken[action] ?? "YouTube Music updated.";
    }
    if (row.status === "awaiting_approval") return "That needs your approval first.";
    if (row.status === "cancelled") return "Cancelled.";
    return `I couldn't do that in YouTube Music.`;
  }
  if (route.toolId === "media.control") {
    const action = String(route.input.action);
    if (row.status === "succeeded") {
      const spoken = { play: "Playing music.", pause: "Pausing music.", next: "Skipping to the next track.", previous: "Going back one track." }[action] ?? "Music control sent.";
      return spoken;
    }
    if (row.status === "awaiting_approval") return "That needs your approval first.";
    return `I couldn't ${action} the music.`;
  }
  if (route.toolId === "composio.todoist.filter.tasks") {
    if (row.status === "awaiting_approval") return "That needs your approval first.";
    if (row.status !== "succeeded") return "I couldn't read your Todoist tasks.";
    const result = row.result_json
      ? (JSON.parse(row.result_json) as {
          data?: { results?: Array<{ content?: string; checked?: boolean }> };
        })
      : null;
    const tasks = (result?.data?.results ?? []).filter((task) => task?.checked !== true);
    if (tasks.length === 0) return "Your Todoist is clear.";
    const top = shortSpoken(tasks[0]?.content);
    if (!top) return `You have ${tasks.length} Todoist tasks.`;
    const more = tasks.length > 1 ? ` and ${tasks.length - 1} more` : "";
    return `Your top task is ${top}${more}.`;
  }
  if (route.toolId === "composio.gmail.fetch.emails") {
    if (row.status === "awaiting_approval") return "That needs your approval first.";
    if (row.status !== "succeeded") return "I couldn't read your email.";
    const result = row.result_json
      ? (JSON.parse(row.result_json) as {
          data?: { messages?: Array<{ subject?: string; sender?: string }> };
        })
      : null;
    const messages = result?.data?.messages ?? [];
    if (messages.length === 0) return "Your inbox is empty.";
    const subject = shortSpoken(messages[0]?.subject, 90);
    const from = senderName(messages[0]?.sender);
    if (subject && from) return `Your latest email is ${subject}, from ${from}.`;
    if (subject) return `Your latest email is ${subject}.`;
    return "Your inbox has new mail.";
  }
  return spokenAppReply(row, route);
}

export interface GatewayDeps {  engine: ExecutionEngine;
  registry: ToolRegistry;
  bus: EventBus;
  store: Store;
  jobs: JobRunner;
  logLevel?: string;
  screen?: ScreenFrameStore;
}

export async function buildServer(deps: GatewayDeps): Promise<FastifyInstance> {
  const app = Fastify({
    logger: { level: deps.logLevel ?? "info" },
    // A captured PNG is bounded by MAX_SCREEN_BYTES; base64 adds ~33%.
    bodyLimit: 18 * 1024 * 1024,
  });

  app.setErrorHandler((error: FastifyError, _request, reply) => {
    if (error instanceof OpenCodeCancelledError) {
      return reply.status(499).send({ error: "OpenCode request cancelled" });
    }
    if (error instanceof UpstreamError) {
      // The notch speaks `error` out loud, so a provider's log line cannot go
      // there: "Rate limit exceeded: free-models-per-day…" is unreadable and
      // tells the user nothing they can do. The raw text rides along as
      // `detail` for the log and for anyone debugging.
      const spoken = spokenUpstreamError(error.message, error.statusCode);
      return reply
        .status(error.statusCode)
        .send(
          error.detail || spoken.detail
            ? { error: spoken.message, detail: error.detail ?? spoken.detail }
            : { error: spoken.message },
        );
    }
    if (error instanceof ExecutionError) {
      return reply.status(error.statusCode).send({ error: error.message });
    }
    if (error instanceof ModelUnavailableError) {
      return reply.status(error.statusCode).send({ error: error.message });
    }
    if (error instanceof ScreenVisionUnavailableError) {
      return reply.status(error.statusCode).send({ error: error.message });
    }
    if (error.validation) {
      return reply.status(400).send({ error: error.message });
    }
    // A client mistake (415 for a body-less POST, 404, 405) is not a gateway
    // fault, and reporting it as 500 hides the actual cause.
    if (error.statusCode && error.statusCode < 500) {
      return reply.status(error.statusCode).send({ error: error.message });
    }
    app.log.error(error);
    return reply.status(500).send({ error: "internal gateway error" });
  });

  // Finished WAVs arrive as raw bytes; JSON parsing would corrupt them.
  app.addContentTypeParser(
    ["audio/wav", "audio/wave", "application/octet-stream"],
    { parseAs: "buffer", bodyLimit: MAX_SPEECH_BYTES },
    (_request, body, done) => done(null, body),
  );

  app.get("/v1/health", async () => {
    const opencode = await openCodeHealth();
    // Resolving the chain is one cheap catalog read and it answers the
    // question a switch is really about: which model will speak next.
    const model = opencode.up
      ? await resolveModel().catch(() => null)
      : null;
    return {
      gateway: "up",
      db: "up",
      tools: deps.registry.list().length,
      stt: deepgramKey() ? "configured" : "missing_key",
      // What actually answers a spoken question now: one direct model call.
      chat: openRouterKey() ? chatModel() : "missing_key",
      vision: openRouterKey() ? visionModel() : "missing_key",
      opencode: opencode.up ? "up" : "down",
      model: model?.model ?? activeModel() ?? "unresolved",
      modelChain: model?.chain ?? modelChainSnapshot(),
    };
  });

  app.get("/v1/tools", async () =>
    deps.registry.list().map((tool) => ({
      id: tool.id,
      description: tool.description,
      risk: tool.risk,
      permissionLevel: tool.permissionLevel,
    })),
  );

  const screen = deps.screen ?? new ScreenFrameStore();
  app.post("/v1/screen", async (request, reply) => {
    const parsed = screenFrameSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({
        error: parsed.error.issues
          .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
          .join("; "),
      });
    }
    try {
      return reply.status(202).send(screen.put(parsed.data));
    } catch (error) {
      const status = error instanceof RangeError || error instanceof TypeError ? 400 : 500;
      return reply.status(status).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get("/v1/screen", async () => screen.metadata() ?? { frame: null });

  app.post("/v1/screen/analyze", async (request, reply) => {
    const parsed = screenAnalysisSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({
        error: parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; "),
      });
    }
    return reply.status(200).send(await screen.analyze(parsed.data.question));
  });

  app.post("/v1/screen/point", async (request, reply) => {
    const parsed = screenPointSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({
        error: parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; "),
      });
    }
    try {
      return reply.status(200).send(await screen.point(parsed.data.query));
    } catch (error) {
      if (
        error instanceof ScreenFrameStaleError ||
        error instanceof ScreenTargetNotFoundError ||
        error instanceof ScreenVisionUnavailableError
      ) {
        return reply.status(error.statusCode).send({ error: error.message });
      }
      throw error;
    }
  });

  app.post("/v1/executions", async (request, reply) => {
    const parsed = executionRequestSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({
        error: parsed.error.issues
          .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
          .join("; "),
      });
    }
    const { toolId, input, sessionId, requestedBy, idempotencyKey } = parsed.data;
    const row = await deps.engine.run({
      toolId,
      input: input ?? {},
      sessionId,
      ...(requestedBy ? { requestedBy } : {}),
      ...(idempotencyKey ? { idempotencyKey } : {}),
    });
    return reply.status(202).send(serialize(row));
  });

  app.post("/v1/commands", async (request, reply) => {
    const parsed = commandSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({
        error: parsed.error.issues
          .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
          .join("; "),
      });
    }
    const { text, sessionId, requestedBy } = parsed.data;
    const route = routeText(text, await appIndex());
    if (!route) {
      return reply.status(422).send({ error: `no deterministic route for: ${text}` });
    }
    const row = await deps.engine.run({
      toolId: route.toolId,
      input: route.input,
      sessionId,
      ...(requestedBy ? { requestedBy } : {}),
    });
    return reply.status(202).send({ ...serialize(row), route: route.matched });
  });

  app.post("/v1/audio", async (request, reply) => {
    const audio = request.body;
    if (!Buffer.isBuffer(audio)) {
      return reply.status(400).send({ error: "expected a WAV body" });
    }
    const result = await transcribe(audio);
    return reply.status(200).send(result);
  });

  app.post("/v1/speech", async (request, reply) => {
    const parsed = speechSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({
        error: parsed.error.issues.map((issue) => issue.message).join("; "),
      });
    }
    const audio = await synthesize(parsed.data.input);
    return reply.status(200).type("audio/wav").send(audio);
  });

  app.post("/v1/ask", async (request, reply) => {
    const parsed = askSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({
        error: parsed.error.issues
          .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
          .join("; "),
      });
    }

    const text = parsed.data.text.trim().toLowerCase();

    // A job that asked a question is waiting on the user's next words. Answering
    // it is the most specific thing this turn could mean, so it goes first.
    const pending = deps.jobs.pendingQuestion("voice");
    if (pending) {
      deps.jobs.answer(pending.job.id, parsed.data.text.trim());
      return reply.status(200).send({
        reply: "Got it — carrying on.",
        route: "job.answer",
        status: "succeeded",
        jobId: pending.job.id,
      });
    }

    // An approval is a pending decision, not a new request. The card and a
    // short spoken yes both have to reach the same call; a voice-first
    // companion whose high-risk actions can only be unblocked by a mouse is
    // not voice-first.
    const jobApproval = deps.jobs.pendingApproval("voice");
    const actionApproval = deps.engine.pendingApproval("voice");
    if (jobApproval || actionApproval) {
      const intent = approvalIntent(text);

      if (intent === "approve") {
        if (jobApproval) {
          await deps.jobs.approve(jobApproval.job.id);
          return reply.status(200).send({
            reply: "Approved. Carrying on with the job.",
            route: "approval.approve",
            status: "succeeded",
            jobId: jobApproval.job.id,
          });
        }
        const row = await deps.engine.approve(actionApproval?.id ?? "");
        return reply.status(200).send({
          reply: row.status === "succeeded" ? "Approved, and it worked." : "Approved, but it didn't go through.",
          route: "approval.approve",
          status: row.status,
          executionId: row.id,
        });
      }
      if (intent === "deny") {
        if (jobApproval) {
          const cancelled = deps.jobs.cancel(jobApproval.job.id);
          return reply.status(200).send({
            reply: "Okay. I stopped the job.",
            route: "approval.deny",
            status: cancelled.status,
            jobId: cancelled.id,
          });
        }
        const row = deps.engine.cancel(actionApproval?.id ?? "");
        return reply.status(200).send({
          reply: "Okay. I didn't do it.",
          route: "approval.deny",
          status: row.status,
          executionId: row.id,
        });
      }
    }

    if (closeConfirmationPending && /^(yes|yeah|yep|close|close it|do it|sure|okay|ok)$/.test(text)) {
      closeConfirmationPending = false;
      try {
        const closed = await closeOpenCodeSession();
        return reply.status(200).send({
          reply: closed ? "Closed the OpenCode task." : "There is no OpenCode task to close.",
          route: "opencode.close",
          status: "succeeded",
        });
      } catch (error) {
        closeConfirmationPending = true;
        throw error;
      }
    }
    if (closeConfirmationPending && /^(no|nope|keep it|not now|cancel)$/.test(text)) {
      closeConfirmationPending = false;
      return reply.status(200).send({
        reply: "Okay, I left the OpenCode task available to continue later.",
        route: "opencode.close",
        status: "succeeded",
      });
    }

    // Pointing: locate one element on the latest capture and hand the notch a
    // box to draw. The gateway never moves the mouse; Poni only paints.
    const asked = pointIntent(parsed.data.text);
    if (asked && (asked.explicit || screen.isFresh())) {
      if (!screen.isFresh()) {
        return reply.status(200).send({
          reply: "I need to see the screen first. Press Ctrl+Alt, then ask me to point.",
          route: "screen.point",
          status: "no_frame",
        });
      }
      try {
        const pointed = await screen.point(asked.query);
        return reply.status(200).send({
          reply: pointed.summary,
          route: "screen.point",
          status: "succeeded",
          label: pointed.target.label,
          confidence: pointed.target.confidence,
          point: {
            x: pointed.target.x,
            y: pointed.target.y,
            width: pointed.target.width,
            height: pointed.target.height,
            label: pointed.target.label,
            confidence: pointed.target.confidence,
          },
          frame: { width: pointed.frame.width, height: pointed.frame.height },
        });
      } catch (error) {
        if (
          error instanceof ScreenFrameStaleError ||
          error instanceof ScreenTargetNotFoundError
        ) {
          return reply.status(200).send({
            reply: error.message,
            route: "screen.point",
            status: "not_found",
          });
        }
        throw error;
      }
    }

    // Screen interpretation is deliberately read-only. It runs before the
    // general model lane and never exposes a pointer or keyboard tool.
    if (
      /(?:what(?:'s| is) (?:on|in) (?:my )?screen|describe (?:my )?screen|read (?:this|the) screen|look at (?:this|my) screen)/i.test(
        parsed.data.text,
      )
    ) {
      const analysis = await screen.analyze(parsed.data.text);
      return reply.status(200).send({
        reply: analysis.summary,
        route: "screen.vision",
        status: "succeeded",
        confidence: analysis.confidence,
        elements: analysis.elements,
        text: analysis.text,
        capturedAt: analysis.frame.capturedAt,
      });
    }

    // An explicit job is work that outlives this turn, so it must not be run as
    // a single blocking action or a five-minute coding request.
    const goal = jobGoal(parsed.data.text);
    if (goal) {
      const job = await deps.jobs.start({
        goal,
        sessionId: "voice",
        requestedBy: "voice",
      });
      return reply.status(200).send({
        reply: `On it. I'll tell you when I'm done.`,
        route: "job.start",
        status: "running",
        jobId: job.id,
      });
    }

    // Fast lane first: "open youtube music" is an action, not a question, and
    // must not wait for a model to agree with it.
    const route = routeText(parsed.data.text, await appIndex());
    if (route) {
      const started = performance.now();
      const row = await deps.engine.run({
        toolId: route.toolId,
        input: route.input,
        sessionId: "voice",
        requestedBy: "voice",
      });
      return reply.status(200).send({
         reply: spokenRouteReply(row, route),
        route: route.matched,
        status: row.status,
        executionId: row.id,
        ms: Math.round(performance.now() - started),
      });
    }

    // The conversational lane: one bounded model call, no tool loop and no
    // queue. It used to hand the turn to OpenCode, which could hold the answer
    // for minutes while the user had already moved on to their next command.
    const answer = await askFast(parsed.data.text);
    return reply.status(200).send({
      reply: answer.text,
      route: "chat",
      model: answer.model,
      ms: answer.ms,
    });
  });

  app.post("/v1/interrupt", async (_request, reply) => {
    const job = deps.jobs.cancelActive("voice");
    if (job) {
      return reply.status(200).send({
        active: true,
        cancelled: true,
        kind: "job",
        summary: "I stopped the job.",
        jobId: job.id,
        status: "cancelled",
      });
    }
    const execution = deps.engine.cancelActive("voice");
    if (execution) {
      return reply.status(200).send({
        active: true,
        cancelled: true,
        kind: "action",
        summary: "I stopped that action.",
        executionId: execution.id,
        status: "cancelled",
      });
    }
    const result = await interruptOpenCode();
    if (result.active && result.cancelled) closeConfirmationPending = true;
    return reply.status(200).send({
      ...result,
      status: result.cancelled ? "cancelled" : result.active ? "cancellation_unconfirmed" : "idle",
    });
  });

  app.get("/v1/executions", async (request) => {
    const limit = Number((request.query as { limit?: string }).limit ?? 50);
    return deps.engine.list(Number.isFinite(limit) ? limit : 50).map(serialize);
  });

  app.get("/v1/executions/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      return serialize(deps.engine.get(id));
    } catch (error) {
      if (error instanceof ExecutionError) {
        return reply.status(error.statusCode).send({ error: error.message });
      }
      throw error;
    }
  });

  app.get("/v1/executions/:id/events", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      return deps.engine.events(id).map((event) => ({
        id: event.id,
        type: event.type,
        at: event.at,
        data: event.payload_json ? (JSON.parse(event.payload_json) as unknown) : null,
      }));
    } catch (error) {
      if (error instanceof ExecutionError) {
        return reply.status(error.statusCode).send({ error: error.message });
      }
      throw error;
    }
  });

  app.post("/v1/executions/:id/approve", async (request, reply) => {
    const { id } = request.params as { id: string };
    return reply.status(200).send(serialize(await deps.engine.approve(id)));
  });

  app.post("/v1/executions/:id/cancel", async (request, reply) => {
    const { id } = request.params as { id: string };
    return reply.status(200).send(serialize(deps.engine.cancel(id)));
  });

  // ---- jobs -------------------------------------------------------------

  app.post("/v1/jobs", async (request, reply) => {
    const parsed = jobRequestSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({
        error: parsed.error.issues
          .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
          .join("; "),
      });
    }
    const { goal, sessionId, requestedBy, maxSteps } = parsed.data;
    const job = await deps.jobs.start({
      goal,
      sessionId,
      ...(requestedBy ? { requestedBy } : {}),
      ...(maxSteps ? { maxSteps } : {}),
    });
    return reply.status(202).send(serializeJob(job));
  });

  app.get("/v1/jobs", async (request) => {
    const limit = Number((request.query as { limit?: string }).limit ?? 50);
    return deps.jobs.list(Number.isFinite(limit) ? limit : 50).map(serializeJob);
  });

  app.get("/v1/jobs/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      return serializeJob(deps.jobs.get(id));
    } catch (error) {
      if (error instanceof JobError) {
        return reply.status(error.statusCode).send({ error: error.message });
      }
      throw error;
    }
  });

  app.get("/v1/jobs/:id/steps", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      return deps.jobs.steps(id);
    } catch (error) {
      if (error instanceof JobError) {
        return reply.status(error.statusCode).send({ error: error.message });
      }
      throw error;
    }
  });

  app.post("/v1/jobs/:id/answer", async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = jobAnswerSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: "an answer needs text" });
    }
    try {
      return reply.status(200).send(serializeJob(deps.jobs.answer(id, parsed.data.text)));
    } catch (error) {
      if (error instanceof JobError) {
        return reply.status(error.statusCode).send({ error: error.message });
      }
      throw error;
    }
  });

  app.post("/v1/jobs/:id/approve", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      return reply.status(200).send(serializeJob(await deps.jobs.approve(id)));
    } catch (error) {
      if (error instanceof JobError) {
        return reply.status(error.statusCode).send({ error: error.message });
      }
      throw error;
    }
  });

  app.post("/v1/jobs/:id/cancel", async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      return reply.status(200).send(serializeJob(deps.jobs.cancel(id)));
    } catch (error) {
      if (error instanceof JobError) {
        return reply.status(error.statusCode).send({ error: error.message });
      }
      throw error;
    }
  });

  await app.register(websocket);

  app.get("/v1/events", { websocket: true }, (socket) => {
    const send = (payload: unknown) => {
      if (socket.readyState === 1) socket.send(JSON.stringify(payload));
    };
    send({ type: "gateway.ready", at: new Date().toISOString() });
    const unsubscribe = deps.bus.subscribe(send);
    // Poni intentionally has a bounded socket read timeout. Without a server
    // heartbeat, an otherwise healthy idle stream looked dead every 90s and
    // reconnected while a slow /v1/ask was still running.
    const heartbeat = setInterval(() => {
      if (socket.readyState === 1) socket.ping();
    }, 20_000);
    const cleanup = () => {
      clearInterval(heartbeat);
      unsubscribe();
    };
    socket.on("close", cleanup);
    socket.on("error", cleanup);
  });

  return app;
}
