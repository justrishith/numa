import { z } from "zod";
import { defineTool } from "../registry.ts";
import type { ToolResult, VerificationResult } from "../registry.ts";

/**
 * `music.dj` owns everything specific to the YouTube Music desktop player:
 * search, queue, likes, repeat, shuffle, volume.
 *
 * Transport that any player understands (play, pause, next, previous) is
 * deliberately *not* exclusive to this tool — `media.control` drives the active
 * Windows media session, which works for Chrome, Spotify and VLC too. Keeping
 * the two apart is what stops "pause" from failing because one particular
 * player is closed.
 *
 * Every mutation here is checked against the player's own state. The previous
 * implementation fetched `/api/v1/song` after a command and called a successful
 * GET "verification", which reported success for actions that never happened.
 */

const API_ORIGIN = "http://127.0.0.1:26538";
const CLIENT_ID = "numa-core";
const REQUEST_TIMEOUT_MS = 5_000;
/** Search returns YouTube Music's raw InnerTube payload; it is large and slow. */
const SEARCH_TIMEOUT_MS = 15_000;
/** How long a command may take to appear in the player's reported state. */
const SETTLE_TIMEOUT_MS = 3_000;
const SETTLE_POLL_MS = 200;
/**
 * How long to wait for the player to report a volume change before deciding
 * it did not apply. The player acknowledges the POST immediately but updates
 * its reported level a moment later, so the first read after a POST can still
 * show the old number.
 */
const VOLUME_SETTLE_TIMEOUT_MS = 2_000;
/** How many times to nudge the player toward the requested level. */
const VOLUME_MAX_PROBES = 6;
/**
 * The player reports a whole number, and the requested level may not be
 * reachable exactly through its own curve. Two points is close enough to call
 * the command done and is what the user hears as the level they asked for.
 */
const VOLUME_TOLERANCE = 2;

const ACTIONS = [
  "shuffle",
  "shuffle_off",
  "like",
  "dislike",
  "now_playing",
  "queue",
  "queue_clear",
  "search",
  "play_query",
  "repeat",
  "volume",
  "play",
  "pause",
  "next",
  "previous",
] as const;

type Action = (typeof ACTIONS)[number];
type RepeatMode = "NONE" | "ALL" | "ONE";

/**
 * `iteration` on `/api/v1/switch-repeat` is the number of times to *click* the
 * repeat button, not the mode to select. Confirmed against the running player:
 * NONE → ALL → ONE → NONE. So the click count has to be computed from wherever
 * the player currently is; sending a fixed number picks a mode by luck.
 */
const REPEAT_CYCLE: readonly RepeatMode[] = ["NONE", "ALL", "ONE"];

/** The player is closed, or its API Server plugin is switched off. */
class PluginUnavailable extends Error {}

const inputSchema = z
  .object({
    action: z.enum(ACTIONS),
    query: z.string().min(1).max(300).optional(),
    mode: z.enum(["NONE", "ONE", "ALL"]).optional(),
    volume: z.number().min(0).max(100).optional(),
  })
  .superRefine((value, ctx) => {
    if ((value.action === "search" || value.action === "play_query") && !value.query) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["query"],
        message: `${value.action} needs a query`,
      });
    }
    if (value.action === "volume" && value.volume === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["volume"], message: "volume needs a level" });
    }
    if (value.action === "repeat" && !value.mode) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["mode"], message: "repeat needs a mode" });
    }
  });

interface SongState {
  title?: string;
  artist?: string;
  videoId?: string;
  isPaused?: boolean;
  elapsedSeconds?: number;
}

interface SearchHit {
  videoId: string;
  title: string;
  artist: string;
}

export interface MusicData {
  action: Action;
  provider: "YouTube Music";
  title?: string;
  artist?: string;
  videoId?: string;
  query?: string;
  count?: number;
  mode?: RepeatMode;
  volume?: number;
  playing?: boolean;
  fromVideoId?: string | null;
  results?: SearchHit[];
}

let accessToken: string | null = null;
let tokenRequest: Promise<string> | null = null;

async function token(): Promise<string> {
  if (accessToken) return accessToken;
  tokenRequest ??= (async () => {
    let response: Response;
    try {
      response = await fetch(`${API_ORIGIN}/auth/${CLIENT_ID}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
        signal: AbortSignal.timeout(3_000),
      });
    } catch {
      throw new PluginUnavailable("YouTube Music is not running");
    }
    if (response.status === 403) {
      throw new PluginUnavailable("YouTube Music refused the numa-core client");
    }
    if (!response.ok) {
      throw new Error(`YouTube Music API authentication failed (${response.status})`);
    }
    const body = (await response.json()) as { accessToken?: string };
    if (!body.accessToken) throw new Error("YouTube Music API returned no access token");
    accessToken = body.accessToken;
    return body.accessToken;
  })().finally(() => {
    tokenRequest = null;
  });
  return tokenRequest;
}

async function request(
  path: string,
  init: RequestInit = {},
  options: { timeoutMs?: number; retryOnAuth?: boolean } = {},
): Promise<Response> {
  const bearer = await token();
  let response: Response;
  try {
    response = await fetch(`${API_ORIGIN}${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${bearer}`,
        ...(init.body ? { "content-type": "application/json" } : {}),
        ...(init.headers ?? {}),
      },
      signal: AbortSignal.timeout(options.timeoutMs ?? REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    const timedOut =
      error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    throw new PluginUnavailable(
      timedOut ? "YouTube Music did not answer in time" : "YouTube Music is not running",
    );
  }
  // A restarted player issues new tokens; one silent retry recovers instead of
  // making the user repeat themselves.
  if (response.status === 401 && options.retryOnAuth !== false) {
    accessToken = null;
    return request(path, init, { ...options, retryOnAuth: false });
  }
  return response;
}

async function readSong(): Promise<SongState | null> {
  const response = await request("/api/v1/song");
  if (response.status === 204 || !response.ok) return null;
  return (await response.json().catch(() => null)) as SongState | null;
}

async function readShuffle(): Promise<boolean | null> {
  const response = await request("/api/v1/shuffle");
  if (!response.ok) return null;
  const body = (await response.json().catch(() => null)) as { state?: boolean } | null;
  return typeof body?.state === "boolean" ? body.state : null;
}

async function readRepeat(): Promise<RepeatMode | null> {
  const response = await request("/api/v1/repeat-mode");
  if (!response.ok) return null;
  const body = (await response.json().catch(() => null)) as { mode?: RepeatMode | null } | null;
  return body?.mode ?? null;
}

async function readVolume(): Promise<number | null> {
  const response = await request("/api/v1/volume");
  if (!response.ok) return null;
  const body = (await response.json().catch(() => null)) as { state?: number } | null;
  return typeof body?.state === "number" ? body.state : null;
}

async function readLike(): Promise<string | null> {
  const response = await request("/api/v1/like-state");
  if (!response.ok) return null;
  const body = (await response.json().catch(() => null)) as { state?: string | null } | null;
  return body?.state ?? null;
}

/**
 * The search endpoint returns YouTube Music's raw InnerTube payload: hundreds
 * of kilobytes of nested renderers. The only stable part is that each playable
 * row is a `musicResponsiveListItemRenderer` holding its video id and two text
 * columns (title, then artist/type).
 */
function searchHits(payload: unknown): SearchHit[] {
  const hits: SearchHit[] = [];
  const seen = new Set<string>();

  const walk = (node: unknown): void => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const child of node) walk(child);
      return;
    }
    const record = node as Record<string, unknown>;
    const row = record["musicResponsiveListItemRenderer"] as
      | {
          playlistItemData?: { videoId?: string };
          flexColumns?: Array<{
            musicResponsiveListItemFlexColumnRenderer?: { text?: { runs?: Array<{ text?: string }> } };
          }>;
        }
      | undefined;
    const videoId = row?.playlistItemData?.videoId;
    if (typeof videoId === "string" && videoId.length === 11 && !seen.has(videoId)) {
      seen.add(videoId);
      hits.push({
        videoId,
        title: row?.flexColumns?.[0]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs?.[0]?.text ?? "",
        artist: row?.flexColumns?.[1]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs?.[0]?.text ?? "",
      });
    }
    for (const value of Object.values(record)) walk(value);
  };

  walk(payload);
  return hits;
}

async function search(query: string): Promise<SearchHit[]> {
  const response = await request(
    "/api/v1/search",
    { method: "POST", body: JSON.stringify({ query }) },
    { timeoutMs: SEARCH_TIMEOUT_MS },
  );
  if (!response.ok) throw new Error(`YouTube Music search failed (${response.status})`);
  return searchHits(await response.json().catch(() => null));
}

/** Polls a reader until it reports the wanted state, or the deadline passes. */
async function settle<T>(
  read: () => Promise<T>,
  done: (value: T) => boolean,
  signal?: AbortSignal,
  timeoutMs: number = SETTLE_TIMEOUT_MS,
): Promise<T> {
  let value = await read();
  const deadline = Date.now() + timeoutMs;
  while (!done(value) && Date.now() < deadline && !signal?.aborted) {
    await new Promise((resolve) => setTimeout(resolve, SETTLE_POLL_MS));
    value = await read();
  }
  return value;
}

function repeatLabel(mode: RepeatMode): string {
  if (mode === "ONE") return "this track";
  if (mode === "ALL") return "the whole queue";
  return "off";
}

async function playQuery(query: string): Promise<ToolResult> {
  const hits = await search(query);
  const hit = hits[0];
  if (!hit) return { ok: false, summary: `No YouTube Music result for "${query}"` };

  // Queue insertion is asynchronous. Insert after the current track, wait until
  // the exact video appears, then select that exact queue index and start it.
  const queued = await request("/api/v1/queue", {
    method: "POST",
    body: JSON.stringify({ videoId: hit.videoId, insertPosition: "INSERT_AFTER_CURRENT_VIDEO" }),
  });
  if (!queued.ok) {
    return { ok: false, summary: `YouTube Music would not queue ${hit.title} (${queued.status})` };
  }

  let queueIndex = -1;
  const queueDeadline = Date.now() + 3_000;
  while (Date.now() < queueDeadline) {
    const queueResponse = await request("/api/v1/queue");
    if (queueResponse.ok) {
      const queue = await queueResponse.json().catch(() => null) as { items?: unknown[] } | null;
      const items = queue?.items;
      if (Array.isArray(items)) {
        queueIndex = items.findIndex((item) => {
          const record = item as Record<string, unknown>;
          const renderer = (record["playlistPanelVideoRenderer"] ??
            (record["playlistPanelVideoWrapperRenderer"] as { primaryRenderer?: { playlistPanelVideoRenderer?: unknown } } | undefined)
              ?.primaryRenderer?.playlistPanelVideoRenderer) as
            | { videoId?: string; navigationEndpoint?: { watchEndpoint?: { videoId?: string } } }
            | undefined;
          const videoId = renderer?.videoId ?? renderer?.navigationEndpoint?.watchEndpoint?.videoId;
          return videoId === hit.videoId;
        });
        if (queueIndex >= 0) break;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (queueIndex < 0) {
    return { ok: false, summary: `YouTube Music queued ${hit.title}, but it did not appear in the queue` };
  }

  const indexed = await request("/api/v1/queue", {
    method: "PATCH",
    body: JSON.stringify({ index: queueIndex }),
  });
  if (!indexed.ok) {
    return { ok: false, summary: `YouTube Music would not select ${hit.title} (${indexed.status})` };
  }

  // SET_INDEX updates YTM's queue selection asynchronously. Some queue data
  // is stale after the app restarts, so wait on the actual target and only
  // invoke playVideo after the player has loaded it.
  const selected = await settle(
    readSong,
    (song) => song?.videoId === hit.videoId,
  );
  if (selected?.videoId !== hit.videoId) {
    const actual = selected?.title ? `"${selected.title}"` : "nothing";
    return {
      ok: false,
      summary: `YouTube Music selected the queue but stayed on ${actual}, not ${hit.title}`,
    };
  }

  const played = await request("/api/v1/play", { method: "POST" });
  if (!played.ok) {
    return { ok: false, summary: `YouTube Music would not play ${hit.title} (${played.status})` };
  }

  return {
    ok: true,
    summary: `Playing ${hit.title}${hit.artist ? ` by ${hit.artist}` : ""}`,
    data: {
      action: "play_query",
      provider: "YouTube Music",
      query,
      videoId: hit.videoId,
      title: hit.title,
      artist: hit.artist,
    } satisfies MusicData,
  };
}

async function transport(action: "play" | "pause"): Promise<ToolResult> {
  const response = await request(`/api/v1/${action}`, { method: "POST" });
  if (!response.ok) return { ok: false, summary: `YouTube Music rejected ${action} (${response.status})` };
  return {
    ok: true,
    summary: action === "play" ? "Playing music" : "Pausing music",
    data: { action, provider: "YouTube Music" } satisfies MusicData,
  };
}

async function skip(action: "next" | "previous"): Promise<ToolResult> {
  const before = await readSong();
  const response = await request(`/api/v1/${action}`, { method: "POST" });
  if (!response.ok) return { ok: false, summary: `YouTube Music rejected ${action} (${response.status})` };
  return {
    ok: true,
    summary: action === "next" ? "Skipping to the next track" : "Going back one track",
    data: { action, provider: "YouTube Music", fromVideoId: before?.videoId ?? null } satisfies MusicData,
  };
}

/**
 * Transport through YouTube Music's own API.
 *
 * `media.control` normally drives the active Windows media session, but the
 * desktop player does not publish a GSMTC session on every machine. When
 * Windows has nothing to drive, transport falls back here instead of claiming
 * a command it never sent.
 */
export async function youtubeMusicTransport(
  action: "play" | "pause" | "next" | "previous",
): Promise<ToolResult> {
  return action === "play" || action === "pause" ? transport(action) : skip(action);
}

/** What the desktop player reports, for choosing which player a command targets. */
export async function youtubeMusicState(): Promise<{ playing: boolean; title: string } | null> {
  try {
    const song = await readSong();
    if (!song?.title) return null;
    return { playing: song.isPaused === false, title: song.title };
  } catch {
    return null;
  }
}

/** Verify a transport action that was sent through YouTube Music's API. */
export async function verifyYoutubeMusicTransport(
  action: "play" | "pause" | "next" | "previous",
  data: MusicData,
  signal: AbortSignal,
): Promise<VerificationResult> {
  if (action === "play") return verifyPlaying(true, signal);
  if (action === "pause") return verifyPlaying(false, signal);
  return verifyTrackChanged(data, signal);
}

async function setShuffle(on: boolean): Promise<ToolResult> {
  const data = { action: on ? "shuffle" : "shuffle_off", provider: "YouTube Music" } as const;
  const current = await readShuffle();
  if (current === on) {
    return { ok: true, summary: `Shuffle is already ${on ? "on" : "off"}`, data };
  }
  const response = await request("/api/v1/shuffle", { method: "POST" });
  if (!response.ok) return { ok: false, summary: `YouTube Music rejected shuffle (${response.status})` };
  return { ok: true, summary: on ? "Shuffle on" : "Shuffle off", data };
}

async function setLike(state: "LIKE" | "DISLIKE"): Promise<ToolResult> {
  const action: Action = state === "LIKE" ? "like" : "dislike";
  const current = await readLike();
  // The endpoint is a toggle under the hood; skipping when already there keeps
  // "like this" from un-liking it.
  if (current === state) {
    return {
      ok: true,
      summary: state === "LIKE" ? "Already liked" : "Already disliked",
      data: { action, provider: "YouTube Music" } satisfies MusicData,
    };
  }
  const response = await request(`/api/v1/${action}`, { method: "POST" });
  if (!response.ok) return { ok: false, summary: `YouTube Music rejected ${action} (${response.status})` };
  return {
    ok: true,
    summary: state === "LIKE" ? "Liked this track" : "Disliked this track",
    data: { action, provider: "YouTube Music" } satisfies MusicData,
  };
}

async function setRepeat(mode: RepeatMode): Promise<ToolResult> {
  const current = await readRepeat();
  if (current === mode) {
    return {
      ok: true,
      summary: `Repeat is already ${repeatLabel(mode)}`,
      data: { action: "repeat", provider: "YouTube Music", mode } satisfies MusicData,
    };
  }
  const from = current ? REPEAT_CYCLE.indexOf(current) : 0;
  const to = REPEAT_CYCLE.indexOf(mode);
  const clicks = (to - from + REPEAT_CYCLE.length) % REPEAT_CYCLE.length;
  const response = await request("/api/v1/switch-repeat", {
    method: "POST",
    body: JSON.stringify({ iteration: clicks }),
  });
  if (!response.ok) {
    return { ok: false, summary: `YouTube Music rejected repeat ${repeatLabel(mode)} (${response.status})` };
  }
  return {
    ok: true,
    summary: `Repeat ${repeatLabel(mode)}`,
    data: { action: "repeat", provider: "YouTube Music", mode } satisfies MusicData,
  };
}

/**
 * The desktop player does not land on the level it is handed. Its bundled
 * `exponential-volume` plugin re-maps the media element's volume, so posting
 * 60 leaves the player reporting a lower number. Comparing the request to the
 * reported value therefore called working commands failures.
 *
 * The reported value is the player's own slider position, which is what the
 * user means by "volume 60". The mapping is monotonic and both ends are known
 * (input 0 reports 0, input 100 reports 100), so bracket the target between two
 * measured inputs and walk the player toward it. That avoids modelling someone
 * else's plugin and still lands on the level the user asked for.
 */
async function setVolume(volume: number): Promise<ToolResult> {
  const target = Math.max(0, Math.min(100, Math.round(volume)));
  const start = await readVolume();
  if (start !== null && Math.abs(start - target) <= VOLUME_TOLERANCE) {
    return {
      ok: true,
      summary: `Volume ${target}`,
      data: { action: "volume", provider: "YouTube Music", volume: target } satisfies MusicData,
    };
  }

  let low = { input: 0, reported: 0 };
  let high = { input: 100, reported: 100 };
  let reported = start;
  let lastInput: number | null = null;

  for (let attempt = 0; attempt < VOLUME_MAX_PROBES; attempt += 1) {
    const input = Math.round(
      low.input +
        ((target - low.reported) * (high.input - low.input)) / (high.reported - low.reported),
    );
    if (input === lastInput) break;
    lastInput = input;

    // Read before posting: the player acknowledges the POST immediately but
    // only updates its reported level a moment later, so waiting for a value
    // that differs from the pre-POST one is what proves the change landed.
    const before = await readVolume();
    const response = await request("/api/v1/volume", {
      method: "POST",
      body: JSON.stringify({ volume: input }),
    });
    if (!response.ok) {
      return { ok: false, summary: `YouTube Music rejected volume ${target} (${response.status})` };
    }
    const measured = await settle(
      readVolume,
      (value) => value !== null && value !== before,
      undefined,
      VOLUME_SETTLE_TIMEOUT_MS,
    );
    if (measured === null) return { ok: false, summary: "YouTube Music would not report its volume" };
    reported = measured;
    if (Math.abs(measured - target) <= VOLUME_TOLERANCE) break;
    // Near the bottom of the range several inputs report the same level, so a
    // probe that does not move is still a real data point: keep the bracket and
    // let the next step push further.
    if (measured < target) low = { input, reported: measured };
    else high = { input, reported: measured };
    if (high.input - low.input <= 1) break;
  }

  if (reported === null) {
    return { ok: false, summary: "YouTube Music would not report its volume" };
  }
  if (Math.abs(reported - target) > VOLUME_TOLERANCE) {
    return {
      ok: false,
      summary: `YouTube Music stayed at volume ${reported}, not ${target}`,
      data: { action: "volume", provider: "YouTube Music", volume: reported } satisfies MusicData,
    };
  }
  return {
    ok: true,
    summary: `Volume ${target}`,
    data: { action: "volume", provider: "YouTube Music", volume: target } satisfies MusicData,
  };
}

async function clearQueue(): Promise<ToolResult> {
  const response = await request("/api/v1/queue", { method: "DELETE" });
  if (!response.ok) {
    return { ok: false, summary: `YouTube Music rejected the queue clear (${response.status})` };
  }
  return {
    ok: true,
    summary: "Queue cleared",
    data: { action: "queue_clear", provider: "YouTube Music" } satisfies MusicData,
  };
}

async function verifyPlaying(want: boolean, signal: AbortSignal): Promise<VerificationResult> {
  const song = await settle(
    readSong,
    (value) => typeof value?.isPaused === "boolean" && value.isPaused === !want,
    signal,
  );
  if (!song?.title) return { verified: false, detail: "YouTube Music has no track loaded" };
  if (typeof song.isPaused !== "boolean") {
    return { verified: false, detail: "YouTube Music did not report a play state" };
  }
  const playing = song.isPaused === false;
  if (playing === want) {
    return {
      verified: true,
      detail: `${want ? "playing" : "paused"} verified by YouTube Music (${song.title})`,
      data: song,
    };
  }
  return {
    verified: false,
    detail: `YouTube Music reports ${playing ? "playing" : "paused"}, not ${want ? "playing" : "paused"}`,
  };
}

async function verifyPlayingTarget(data: MusicData, signal: AbortSignal): Promise<VerificationResult> {
  const song = await settle(readSong, (value) => value?.videoId === data.videoId, signal);
  if (!song || song.videoId !== data.videoId) {
    const actual = song?.title ? `"${song.title}"` : "nothing";
    return { verified: false, detail: `YouTube Music is playing ${actual}, not ${data.title ?? "the request"}` };
  }
  if (song.isPaused === true) {
    return { verified: false, detail: `${data.title ?? "the track"} is loaded but paused` };
  }
  return { verified: true, detail: `YouTube Music is playing ${song.title ?? data.title}`, data: song };
}

async function verifyTrackChanged(data: MusicData, signal: AbortSignal): Promise<VerificationResult> {
  const song = await settle(
    readSong,
    (value) => Boolean(value?.videoId) && value?.videoId !== data.fromVideoId,
    signal,
  );
  if (!song?.videoId) return { verified: false, detail: "YouTube Music has no track loaded" };
  if (song.videoId === data.fromVideoId) {
    return {
      verified: false,
      detail: `the track did not change; YouTube Music is still on ${song.title ?? "the same song"}`,
    };
  }
  return { verified: true, detail: `now on ${song.title ?? "the next track"}`, data: song };
}

async function verifyShuffle(want: boolean): Promise<VerificationResult> {
  const state = await settle(readShuffle, (value) => value === want);
  if (state === want) return { verified: true, detail: `shuffle ${want ? "on" : "off"} verified by YouTube Music` };
  return {
    verified: false,
    detail: `YouTube Music reports shuffle ${state === null ? "unknown" : state ? "on" : "off"}`,
  };
}

async function verifyLike(want: "LIKE" | "DISLIKE"): Promise<VerificationResult> {
  const state = await settle(readLike, (value) => value === want);
  if (state === want) {
    return {
      verified: true,
      detail: `YouTube Music reports the track is ${want === "LIKE" ? "liked" : "disliked"}`,
    };
  }
  return { verified: false, detail: `YouTube Music reports ${state ?? "no like state"}` };
}

async function verifyRepeat(want: RepeatMode): Promise<VerificationResult> {
  const mode = await settle(readRepeat, (value) => value === want);
  if (mode === want) return { verified: true, detail: `repeat ${repeatLabel(want)} verified by YouTube Music` };
  return { verified: false, detail: `YouTube Music reports repeat ${mode ? repeatLabel(mode) : "unknown"}` };
}

async function verifyVolume(want: number): Promise<VerificationResult> {
  // Compare against what the player reports, not against the number posted:
  // the player's own slider is the user-facing level, and `setVolume` already
  // drove it there through the plugin's curve.
  const state = await settle(
    readVolume,
    (value) => value !== null && Math.abs(value - want) <= VOLUME_TOLERANCE,
    undefined,
    VOLUME_SETTLE_TIMEOUT_MS,
  );
  if (state === null) return { verified: false, detail: "YouTube Music would not report its volume" };
  if (Math.abs(state - want) <= VOLUME_TOLERANCE) {
    return { verified: true, detail: `volume ${state} verified by YouTube Music` };
  }
  return { verified: false, detail: `YouTube Music reports volume ${state}, not ${want}` };
}

async function verifyQueueEmpty(): Promise<VerificationResult> {
  const response = await request("/api/v1/queue");
  if (response.status === 204) return { verified: true, detail: "the queue is empty" };
  if (!response.ok) return { verified: false, detail: `queue verification failed (${response.status})` };
  const body = (await response.json().catch(() => null)) as { items?: unknown[] } | null;
  const count = body?.items?.length ?? 0;
  if (count === 0) return { verified: true, detail: "the queue is empty" };
  return { verified: false, detail: `the queue still has ${count} tracks` };
}

export const youtubeMusicTool = defineTool<z.infer<typeof inputSchema>>({
  id: "music.dj",
  description:
    "Control the user's YouTube Music desktop player: play a song by name, search, skip, shuffle, repeat, like, volume and queue.",
  risk: "low",
  permissionLevel: 1,
  timeoutMs: 20_000,
  inputSchema,
  async execute(input, context) {
    if (context.signal.aborted) return { ok: false, summary: "cancelled before YouTube Music control" };
    try {
      switch (input.action) {
        case "now_playing": {
          const song = await readSong();
          if (!song?.title) return { ok: false, summary: "YouTube Music has no track loaded" };
          return {
            ok: true,
            summary: `${song.title}${song.artist ? ` by ${song.artist}` : ""}${song.isPaused ? " (paused)" : ""}`,
            data: {
              action: "now_playing",
              provider: "YouTube Music",
              title: song.title,
              artist: song.artist,
              videoId: song.videoId,
              playing: song.isPaused === false,
            } satisfies MusicData,
          };
        }
        case "queue": {
          const response = await request("/api/v1/queue");
          if (response.status === 204) {
            return {
              ok: true,
              summary: "The queue is empty",
              data: { action: "queue", provider: "YouTube Music", count: 0 } satisfies MusicData,
            };
          }
          if (!response.ok) {
            return { ok: false, summary: `YouTube Music rejected the queue read (${response.status})` };
          }
          const body = (await response.json().catch(() => null)) as { items?: unknown[] } | null;
          const count = body?.items?.length ?? 0;
          return {
            ok: true,
            summary: `The queue has ${count} ${count === 1 ? "track" : "tracks"}`,
            data: { action: "queue", provider: "YouTube Music", count } satisfies MusicData,
          };
        }
        case "search": {
          const query = input.query;
          if (!query) return { ok: false, summary: "search needs a query" };
          const hits = await search(query);
          const top = hits[0];
          if (!top) return { ok: false, summary: `No YouTube Music result for "${query}"` };
          return {
            ok: true,
            summary: `Found ${hits.length} results; the top one is ${top.title}`,
            data: {
              action: "search",
              provider: "YouTube Music",
              query,
              count: hits.length,
              results: hits.slice(0, 5),
            } satisfies MusicData,
          };
        }
        case "play_query": {
          const query = input.query;
          if (!query) return { ok: false, summary: "play needs a song name" };
          return await playQuery(query);
        }
        case "play":
        case "pause":
          return await transport(input.action);
        case "next":
        case "previous":
          return await skip(input.action);
        case "shuffle":
        case "shuffle_off":
          return await setShuffle(input.action === "shuffle");
        case "like":
        case "dislike":
          return await setLike(input.action === "like" ? "LIKE" : "DISLIKE");
        case "repeat": {
          const mode = input.mode;
          if (!mode) return { ok: false, summary: "repeat needs a mode" };
          return await setRepeat(mode);
        }
        case "volume": {
          const volume = input.volume;
          if (volume === undefined) return { ok: false, summary: "volume needs a level" };
          return await setVolume(volume);
        }
        case "queue_clear":
          return await clearQueue();
      }
      return { ok: false, summary: `Unsupported YouTube Music action: ${input.action}` };
    } catch (error) {
      if (error instanceof PluginUnavailable) {
        return {
          ok: false,
          summary: `${error.message}. Open YouTube Music and switch on its API Server plugin.`,
        };
      }
      return {
        ok: false,
        summary: `YouTube Music control failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  },
  async verify(result, context) {
    if (!result.ok) return { verified: false, detail: result.summary };
    if (context.signal.aborted) {
      return { verified: false, detail: "cancelled during YouTube Music verification" };
    }
    const data = result.data as MusicData;
    try {
      switch (data.action) {
        case "now_playing":
          return {
            verified: true,
            detail: `YouTube Music reports ${data.title}${data.artist ? ` by ${data.artist}` : ""}`,
            data,
          };
        case "queue":
          return { verified: true, detail: `YouTube Music returned ${data.count} queued tracks`, data };
        case "search":
          return { verified: true, detail: `YouTube Music returned ${data.count} results`, data };
        case "play":
          return await verifyPlaying(true, context.signal);
        case "pause":
          return await verifyPlaying(false, context.signal);
        case "play_query":
          return await verifyPlayingTarget(data, context.signal);
        case "next":
        case "previous":
          return await verifyTrackChanged(data, context.signal);
        case "shuffle":
          return await verifyShuffle(true);
        case "shuffle_off":
          return await verifyShuffle(false);
        case "like":
          return await verifyLike("LIKE");
        case "dislike":
          return await verifyLike("DISLIKE");
        case "repeat":
          if (!data.mode) return { verified: false, detail: "no repeat mode to verify" };
          return await verifyRepeat(data.mode);
        case "volume":
          if (data.volume === undefined) return { verified: false, detail: "no volume to verify" };
          return await verifyVolume(data.volume);
        case "queue_clear":
          return await verifyQueueEmpty();
      }
      return { verified: false, detail: `no verification for ${data.action}` };
    } catch (error) {
      return {
        verified: false,
        detail: `YouTube Music verification failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  },
});
