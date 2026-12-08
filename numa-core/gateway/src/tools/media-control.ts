import { z } from "zod";
import { defineTool } from "../registry.ts";
import {
  type MusicData,
  verifyYoutubeMusicTransport,
  youtubeMusicState,
  youtubeMusicTransport,
} from "./youtube-music.ts";

const PONI_MEDIA = "http://127.0.0.1:8901/v1/media/control";

const inputSchema = z.object({
  action: z.enum(["play", "pause", "next", "previous"]),
});

type Action = z.infer<typeof inputSchema>["action"];

type MediaData = {
  action: Action;
  owner: "Poni GSMTC" | "YouTube Music";
  queued?: boolean;
  fromVideoId?: string | null;
  /** GSMTC track before a skip, so verification can see that it moved. */
  fromTitle?: string;
};

interface GsmState {
  ready: boolean;
  playing: boolean;
  title: string;
}

/** How long to wait for Poni's worker to settle before calling it a failure. */
const SETTLE_TIMEOUT_MS = 3_000;
const SETTLE_POLL_MS = 250;

async function request(method: "POST" | "GET", body?: unknown): Promise<Response> {
  return fetch(PONI_MEDIA, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(3_000),
  });
}

async function gsmState(): Promise<GsmState | null> {
  try {
    const response = await request("GET");
    if (!response.ok) return null;
    const state = (await response.json().catch(() => null)) as {
      ready?: boolean;
      playing?: boolean;
      title?: string;
    } | null;
    return {
      ready: state?.ready === true,
      playing: state?.playing === true,
      title: state?.title ?? "",
    };
  } catch {
    return null;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Poni queues a command to its GSMTC worker, so the state it reports right
 * after the POST is still the old one. Reading once made every pause and play
 * look like a failure even though the player had already changed. Poll until
 * the expected state appears or the budget runs out.
 */
async function waitForGsm(
  action: Action,
  data: MediaData,
  signal: AbortSignal,
): Promise<{ state: GsmState | null; matched: boolean }> {
  const deadline = Date.now() + SETTLE_TIMEOUT_MS;
  let state = await gsmState();
  for (;;) {
    if (signal.aborted) return { state, matched: false };
    const settled =
      state !== null &&
      state.ready &&
      (action === "play"
        ? state.playing
        : action === "pause"
          ? !state.playing
          : data.fromTitle === undefined
            ? true
            : state.title !== data.fromTitle);
    if (settled || Date.now() >= deadline) return { state, matched: settled };
    await sleep(SETTLE_POLL_MS);
    state = await gsmState();
  }
}

/**
 * Which player a transport command should target.
 *
 * Windows exposes whichever session it considers current, which is not always
 * the one the user means: a browser tab can hold the GSMTC slot while YouTube
 * Music plays. So the rule is "what is actually playing", with YouTube Music
 * winning a tie because it is the player NUMA is set up to control. "Play"
 * prefers a loaded-but-paused player, since resuming is the least surprising.
 */
function chooseOwner(
  action: Action,
  ytm: { playing: boolean } | null,
  gsm: GsmState | null,
): MediaData["owner"] | null {
  const ytmReady = ytm !== null;
  const gsmReady = gsm?.ready === true;
  if (action === "play") {
    if (ytmReady && !ytm.playing) return "YouTube Music";
    if (gsmReady && !gsm.playing) return "Poni GSMTC";
    if (ytmReady) return "YouTube Music";
    if (gsmReady) return "Poni GSMTC";
    return null;
  }
  if (ytmReady && ytm.playing) return "YouTube Music";
  if (gsmReady && gsm.playing) return "Poni GSMTC";
  if (ytmReady) return "YouTube Music";
  if (gsmReady) return "Poni GSMTC";
  return null;
}

/**
 * Transport prefers the player that is actually playing, so "pause" never
 * lands on a silent session while music keeps going. The YouTube Music
 * desktop app does not publish a GSMTC session on every machine, so it is
 * addressed through its own API when Windows has nothing useful to drive.
 *
 * The old code posted to Poni unconditionally; Poni answered "queued" even with
 * no session, so "pause" looked accepted and then failed verification.
 */
export const mediaControlTool = defineTool<z.infer<typeof inputSchema>>({
  id: "media.control",
  description: "Control the active Windows media session: play, pause, next, or previous.",
  risk: "low",
  permissionLevel: 1,
  timeoutMs: 20_000,
  inputSchema,
  async execute(input, context) {
    if (context.signal.aborted) return { ok: false, summary: "cancelled before media control" };

    const [ytm, gsm] = await Promise.all([youtubeMusicState(), gsmState()]);
    const owner = chooseOwner(input.action, ytm, gsm);
    if (!owner) {
      return { ok: false, summary: "There is no media player open to control" };
    }

    if (owner === "YouTube Music") {
      const ytmResult = await youtubeMusicTransport(input.action);
      if (!ytmResult.ok) return { ok: false, summary: ytmResult.summary };
      const music = ytmResult.data as MusicData | undefined;
      return {
        ok: true,
        summary: ytmResult.summary,
        data: {
          action: input.action,
          owner: "YouTube Music",
          ...(music?.fromVideoId !== undefined ? { fromVideoId: music.fromVideoId } : {}),
        } satisfies MediaData,
      };
    }

    try {
      const response = await request("POST", { action: input.action });
      const data = (await response.json().catch(() => ({}))) as {
        owner?: string;
        queued?: boolean;
        error?: string;
      };
      if (!response.ok || data.queued !== true) {
        return { ok: false, summary: data.error ?? `Poni could not queue ${input.action}` };
      }
      return {
        ok: true,
        summary: `${input.action} sent to Poni`,
        data: {
          action: input.action,
          owner: "Poni GSMTC",
          queued: true,
          fromTitle: gsm?.title ?? "",
        } satisfies MediaData,
      };
    } catch (error) {
      return {
        ok: false,
        summary: `Poni media bridge unavailable: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  },
  async verify(result, context) {
    if (!result.ok) return { verified: false, detail: result.summary };
    if (context.signal.aborted) {
      return { verified: false, detail: "cancelled during media verification" };
    }
    const data = result.data as MediaData;

    if (data.owner === "YouTube Music") {
      return verifyYoutubeMusicTransport(
        data.action,
        { action: data.action, provider: "YouTube Music", fromVideoId: data.fromVideoId ?? null },
        context.signal,
      );
    }

    const { state, matched } = await waitForGsm(data.action, data, context.signal);
    if (!state) {
      return { verified: false, detail: "Poni media bridge did not report a session" };
    }
    if (state.ready !== true) {
      return { verified: false, detail: "Poni media owner has no active GSMTC session" };
    }
    if (!matched) {
      if (data.action === "play") {
        return { verified: false, detail: "Poni accepted play, but playback is not active" };
      }
      if (data.action === "pause") {
        return { verified: false, detail: "Poni accepted pause, but playback is still active" };
      }
      return {
        verified: false,
        detail: `the track did not change; still on ${state.title || "the same track"}`,
      };
    }
    const now = state.title ? ` (${state.title})` : "";
    return {
      verified: true,
      detail:
        data.action === "play"
          ? `playing verified by ${"Poni GSMTC"}${now}`
          : data.action === "pause"
            ? `paused verified by ${"Poni GSMTC"}${now}`
            : `now on ${state.title || "the next track"}`,
      data: state,
    };
  },
});
