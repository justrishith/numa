import { type AppIndex, builtinIndex, resolveFromIndex } from "./apps.ts";

export interface RouteMatch {
  toolId: string;
  input: Record<string, unknown>;
  matched: string;
}

/**
 * Deterministic fast lane. Obvious commands must never wait for a model, and
 * the UI must not decide what a phrase means — routing lives in the core.
 *
 * The target is resolved against the machine index, so "open minecraft" routes
 * to whatever the user actually installed. The route carries the resolved key,
 * never the raw phrase: the tool then has nothing left to guess.
 */
const OPEN_VERB =
  /^(?:open|launch|start|run|pull|bring|fire|go\s+to)\s+(?:up\s+)?(?:the\s+|a\s+|an\s+|my\s+|our\s+)?(.+)$/;

const TRAILING_NOISE = /\s+(?:app|application|for\s+me|please|now)$/;

const CLOSE_VERB = /^(?:close|quit|exit|shut\s+down)\s+(?:the\s+|my\s+|this\s+)?(.+)$/;

/**
 * "play <song>" is a request for the player, never for a browser tab. The
 * exclusions keep bare transport phrases ("play music") out of the song path.
 */
const PLAY_SONG =
  /^play\s+(?!something\b|some\b|music\b|ytm\b|youtube\s+music\b|the\s+music\b|the\s+track\b|the\s+song\b)(.+?)(?:\s+song)?$/;

/** "open ytm and play X": the player is the thing being asked for. */
const YTM_COMPOUND =
  /^(?:open|launch|start)\s+(?:the\s+)?(?:ytm|youtube\s+music)\s+and\s+(?:play|find|search(?:\s+for)?)\s+(.+)$/;

/** "youtube.com", "github.com/orgs" — a site, not an installed app. */
const DOMAIN = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:\/\S*)?$/i;

/**
 * An explicit job: "start a job: research these sponsors and email them".
 *
 * Jobs are long, multi-step work, so the phrase is explicit on purpose. A
 * heuristic that guessed "this sounds big" would steal ordinary questions from
 * the model and ordinary commands from the fast lane; the prefix cannot.
 */
const JOB_PREFIX =
  /^(?:(?:hey\s+)?numa[,\s]+)?(?:please\s+)?(?:start|run|begin|kick\s+off|do)\s+(?:me\s+)?(?:a\s+|an\s+)?(?:job|task)\b\s*[:,]?\s*(.+)$/;

/** The goal of an explicit job request, or null when this is not one. */
export function jobGoal(text: string): string | null {
  const normalized = text.replace(/\s+/g, " ").trim();
  const match = JOB_PREFIX.exec(normalized);
  const goal = (match?.[1] ?? "").trim().replace(/[.!?]+$/, "").trim();
  if (goal.length < 3) return null;
  return goal;
}

/**
 * What a short reply means while an approval is pending.
 *
 * Only short, whole answers count. "yes" to a question the model asked is not
 * an approval, and the caller only consults this when something is actually
 * waiting on one — but a five-word ceiling keeps "yes, and also email Bob"
 * from silently approving something else.
 */
export function approvalIntent(text: string): "approve" | "deny" | null {
  const words = text
    .toLowerCase()
    .replace(/[.!?,"]/g, "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (!words.length || words.length > 5) return null;
  const phrase = words.join(" ");
  if (
    /^(yes|yeah|yep|yup|sure|okay|ok|approve|approved|allow it|go ahead|go for it|do it|send it|confirm)$/.test(
      phrase,
    )
  ) {
    return "approve";
  }
  if (/^(no|nope|nah|deny|cancel|cancel it|stop|not now|don'?t|do not)$/.test(phrase)) {
    return "deny";
  }
  return null;
}

/**
 * Speech arrives with the way people ask: "hey numa, can you open chrome".
 * Strip that wrapper before looking for the verb; anything left over simply
 * does not match, which keeps real questions on the coding lane.
 */
const LEADING_NOISE = /^(?:hey\s+)?numa[,\s]+|^(?:can|could|would|will)\s+you\s+|^please\s+|^numa[,\s]+/;

const MEDIA_PATTERNS: Array<[RegExp, string]> = [
  [/^(?:play|put on)\s+(?:something|some)\b.*$/, "play"],
  [/^(?:make it|play something)\s+(?:upbeat|chill|energetic|relaxing|good).*$|^start a dj session$/, "play"],
];

/**
 * Transport belongs to `media.control`, which drives the active Windows media
 * session through GSMTC. It works for Chrome, Spotify and VLC as well as
 * YouTube Music, so "pause" does not depend on one particular player running.
 */
const TRANSPORT_PATTERNS: Array<[RegExp, "play" | "pause" | "next" | "previous"]> = [
  [/^(?:play|resume)(?:\s+(?:the\s+)?(?:music|track|song))?(?:\s+for\s+me)?$/, "play"],
  [/^(?:pause|stop)(?:\s+(?:the\s+)?(?:music|track|song))?$/, "pause"],
  [/^(?:next|skip)(?:\s+(?:track|song))?$/, "next"],
  [
    /^(?:(?:previous|prev|back)(?:\s+(?:track|song))?|go\s+back(?:\s+one)?(?:\s+(?:track|song))?)$/,
    "previous",
  ],
];

/**
 * Verbs that only mean something to YouTube Music itself. These stay on
 * `music.dj` because no other player has them.
 */
const YTM_PATTERNS: Array<[RegExp, string]> = [
  [/^(?:turn on |enable )?shuffle(?: mode)?$/, "shuffle"],
  [/^turn shuffle off$/, "shuffle_off"],
  [/^(?:like|save) (?:this|that)(?: song| track)?$/, "like"],
  [/^dislike (?:this|that)(?: song| track)?$/, "dislike"],
  [/^(?:what(?:'s| is) playing|now playing|what song is this)$/, "now_playing"],
  [/^(?:show|what(?:'s| is) in|show me) (?:the )?queue$/, "queue"],
  [/^clear (?:the )?queue$/, "queue_clear"],
  [/^(?:repeat|loop) (?:this )?(song|track|all|queue|off)$/, "repeat"],
  [/^(?:search|find) (?:(?:youtube music )?for )?(.+)$/, "search"],
  [/^(?:set\s+)?volume\s+(?:to\s+)?(\d{1,3})$/, "volume"],
];

/**
 * Connected-app reads. These are the questions people actually ask out loud
 * ("what's on my todoist", "check my email"); sending them to the coding lane
 * made a read wait on a model. The inputs are the smallest honest defaults:
 * every task, and the newest mail.
 */
const CONNECTOR_ROUTES: Array<{
  pattern: RegExp;
  toolId: string;
  input: Record<string, unknown>;
  matched: string;
}> = [
  {
    pattern:
      /^(?:what(?:'s| is)|whats)\s+(?:on|in)\s+(?:my|the)\s+(?:todoist|to-?dos?|to-?do\s+list|tasks?|task\s+list)$/,
    toolId: "composio.todoist.filter.tasks",
    input: { query: "view all" },
    matched: "composio.todoist.filter.tasks",
  },
  {
    pattern: /^(?:what\s+are|what're)\s+my\s+(?:todoist|todos|tasks|to-?do\s+list)$/,
    toolId: "composio.todoist.filter.tasks",
    input: { query: "view all" },
    matched: "composio.todoist.filter.tasks",
  },
  {
    pattern:
      /^(?:show|list|read|check|see|get)\s+(?:me\s+)?(?:my|the)\s+(?:todoist|to-?dos?|to-?do\s+list|tasks?|task\s+list)$/,
    toolId: "composio.todoist.filter.tasks",
    input: { query: "view all" },
    matched: "composio.todoist.filter.tasks",
  },
  {
    pattern: /^(?:my|check|show\s+my)\s+(?:todoist|todos|tasks|to-?do\s+list)$/,
    toolId: "composio.todoist.filter.tasks",
    input: { query: "view all" },
    matched: "composio.todoist.filter.tasks",
  },
  {
    pattern:
      /^(?:check|read|show|see|get)\s+(?:me\s+)?(?:my|the)\s+(?:email|emails|inbox|gmail|mail)$/,
    toolId: "composio.gmail.fetch.emails",
    input: {},
    matched: "composio.gmail.fetch.emails",
  },
  {
    pattern: /^(?:what(?:'s| is)|whats)\s+(?:in|on)\s+(?:my|the)\s+(?:email|emails|inbox|gmail|mail)$/,
    toolId: "composio.gmail.fetch.emails",
    input: {},
    matched: "composio.gmail.fetch.emails",
  },
];

export function routeText(text: string, index: AppIndex = builtinIndex()): RouteMatch | null {
  let normalized = text
    .trim()
    .toLowerCase()
    .replace(/[.!?,]+$/g, "")
    .replace(/\s+/g, " ");

  for (let strip = LEADING_NOISE.exec(normalized); strip; strip = LEADING_NOISE.exec(normalized)) {
    normalized = normalized.slice(strip[0].length).trim();
  }

  for (const [pattern, action] of MEDIA_PATTERNS) {
    if (pattern.test(normalized)) {
      return {
        toolId: "media.control",
        input: { action },
        matched: `media.control:${action}`,
      };
    }
  }

  // Song requests are tried before bare transport, so "play the killers" is a
  // song and "play" on its own is transport. Neither ever opens a web page.
  const compound = YTM_COMPOUND.exec(normalized);
  const song = PLAY_SONG.exec(normalized);
  const songQuery = (compound?.[1] ?? song?.[1])?.trim();
  if (songQuery) {
    return {
      toolId: "music.dj",
      input: { action: "play_query", query: songQuery },
      matched: `music.dj:play_query:${songQuery}`,
    };
  }

  for (const [pattern, action] of TRANSPORT_PATTERNS) {
    if (pattern.test(normalized)) {
      return { toolId: "media.control", input: { action }, matched: `media.control:${action}` };
    }
  }

  for (const [pattern, action] of YTM_PATTERNS) {
    if (!pattern.test(normalized)) continue;
    const match = pattern.exec(normalized);
    if (action === "search") {
      const term = match?.[1]?.trim();
      if (!term) continue;
      return { toolId: "music.dj", input: { action, query: term }, matched: `music.dj:${action}` };
    }
    if (action === "repeat") {
      const word = match?.[1];
      const mode =
        word === "song" || word === "track"
          ? "ONE"
          : word === "all" || word === "queue"
            ? "ALL"
            : "NONE";
      return { toolId: "music.dj", input: { action, mode }, matched: `music.dj:${action}:${mode}` };
    }
    if (action === "volume") {
      const volume = Number(match?.[1]);
      if (!Number.isInteger(volume) || volume < 0 || volume > 100) continue;
      return { toolId: "music.dj", input: { action, volume }, matched: `music.dj:${action}:${volume}` };
    }
    return { toolId: "music.dj", input: { action }, matched: `music.dj:${action}` };
  }

  for (const route of CONNECTOR_ROUTES) {
    if (route.pattern.test(normalized)) {
      return { toolId: route.toolId, input: { ...route.input }, matched: route.matched };
    }
  }

  const close = CLOSE_VERB.exec(normalized);
  if (close?.[1]) {
    const target = close[1].replace(TRAILING_NOISE, "").trim();
    if (target) return { toolId: "app.close", input: { app: target }, matched: `app.close:${target}` };
  }

  if (/^(?:play|open|launch|start)\s+(?:the\s+)?youtube\s+music$/.test(normalized)) {
    return { toolId: "app.launch", input: { app: "youtube music" }, matched: "app.launch:youtube music" };
  }

  const open = OPEN_VERB.exec(normalized);
  if (!open) return null;

  let target = (open[1] ?? "").trim();
  while (TRAILING_NOISE.test(target)) target = target.replace(TRAILING_NOISE, "").trim();
  if (!target) return null;

  const entry = resolveFromIndex(target, index);
  if (entry) {
    return {
      toolId: "app.launch",
      input: { app: entry.key },
      matched: `app.launch:${entry.key}`,
    };
  }
  if (DOMAIN.test(target)) {
    return { toolId: "app.launch", input: { app: target }, matched: "app.launch:url" };
  }
  return null;
}
