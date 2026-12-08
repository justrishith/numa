import assert from "node:assert/strict";
import test from "node:test";
import { builtinIndex, type AppIndex } from "../src/apps.ts";
import { approvalIntent, jobGoal, routeText } from "../src/router.ts";

test("open verbs route to the app tool", () => {
  assert.deepEqual(routeText("open chrome"), {
    toolId: "app.launch",
    input: { app: "chrome" },
    matched: "app.launch:chrome",
  });
  assert.equal(routeText("Launch Google Chrome.")?.input.app, "chrome");
  assert.equal(routeText("  start   the  notepad  ")?.input.app, "notepad");
  assert.equal(routeText("run file explorer")?.input.app, "explorer");
  assert.equal(routeText("pull up task manager")?.input.app, "taskmgr");
  assert.equal(routeText("go to youtube")?.input.app, "youtube");
  // People ask with a wrapper; the verb is still there.
  assert.equal(routeText("hey numa, can you open chrome")?.input.app, "chrome");
  assert.equal(routeText("please open my files")?.input.app, "explorer");
  assert.equal(routeText("could you launch notepad please")?.input.app, "notepad");
});

test("unknown targets and non-commands do not route", () => {
  // No Spotify installed, so the web player is the honest fallback.
  assert.equal(routeText("open spotify")?.input.app, "spotify-web");
  assert.equal(routeText("what is on my screen"), null);
  assert.equal(routeText("chrome"), null);
  assert.equal(routeText(""), null);
  assert.equal(routeText("open the"), null);
  assert.equal(routeText("open the flux capacitor"), null);
  // A name that is a web address is a site, not an app.
  assert.deepEqual(routeText("open youtube.com"), {
    toolId: "app.launch",
    input: { app: "youtube.com" },
    matched: "app.launch:url",
  });
});

test("spoken names use the machine index", () => {
  const index: AppIndex = {
    ...builtinIndex(),
    entries: [
      ...builtinIndex().entries,
      {
        key: "youtube music",
        label: "YouTube Music",
        kind: "exe",
        exe: "C:\\apps\\YouTube Music.exe",
        image: "YouTube Music.exe",
        source: "start-menu",
        keys: ["YouTube Music"],
      },
      {
        key: "sklauncher",
        label: "SKlauncher",
        kind: "exe",
        exe: "C:\\apps\\sklauncher.exe",
        image: "sklauncher.exe",
        source: "start-menu",
        keys: ["SKlauncher", "sklauncher"],
      },
    ],
  };

  assert.deepEqual(routeText("open youtube music", index), {
    toolId: "app.launch",
    input: { app: "youtube music" },
    matched: "app.launch:youtube music",
  });
  assert.equal(routeText("open ytm", index)?.input.app, "youtube music");
  assert.equal(routeText("open minecraft", index)?.input.app, "sklauncher");
  assert.equal(routeText("launch sklauncher 4.0", index)?.input.app, "sklauncher");
});

test("transport goes to the Windows media session, not one player", () => {
  assert.deepEqual(routeText("play something upbeat for me"), {
    toolId: "media.control",
    input: { action: "play" },
    matched: "media.control:play",
  });
  // Transport works for Chrome, Spotify and VLC too, so it must not be pinned
  // to the YouTube Music plugin being installed and running.
  assert.deepEqual(routeText("pause"), {
    toolId: "media.control",
    input: { action: "pause" },
    matched: "media.control:pause",
  });
  assert.equal(routeText("hey numa, pause the music")?.toolId, "media.control");
  assert.equal(routeText("skip track")?.toolId, "media.control");
  assert.equal(routeText("skip track")?.input.action, "next");
  assert.equal(routeText("go back one song")?.input.action, "previous");
  assert.equal(routeText("play music")?.input.action, "play");
});

test("YouTube Music DJ requests use the API fast lane", () => {
  assert.deepEqual(routeText("shuffle"), {
    toolId: "music.dj",
    input: { action: "shuffle" },
    matched: "music.dj:shuffle",
  });
  assert.equal(routeText("like this song")?.input.action, "like");
  assert.equal(routeText("what's playing")?.input.action, "now_playing");
  assert.equal(routeText("show me the queue")?.input.action, "queue");
  assert.equal(routeText("clear the queue")?.input.action, "queue_clear");
  assert.equal(routeText("repeat this song")?.input.mode, "ONE");
  assert.equal(routeText("search for lo-fi beats")?.input.query, "lo-fi beats");
});

test("YouTube Music app commands prefer the desktop app and support close", () => {
  assert.deepEqual(routeText("play YouTube Music"), {
    toolId: "app.launch",
    input: { app: "youtube music" },
    matched: "app.launch:youtube music",
  });
  assert.equal(routeText("close YouTube Music")?.toolId, "app.close");
  assert.deepEqual(routeText("close Chrome"), {
    toolId: "app.close",
    input: { app: "chrome" },
    matched: "app.close:chrome",
  });
  assert.deepEqual(routeText("quit Notepad"), {
    toolId: "app.close",
    input: { app: "notepad" },
    matched: "app.close:notepad",
  });
});

test("compound YouTube Music requests play the song instead of opening a page", () => {
  assert.deepEqual(routeText("open ytm and play So And So by Example"), {
    toolId: "music.dj",
    input: { action: "play_query", query: "so and so by example" },
    matched: "music.dj:play_query:so and so by example",
  });
});

test("natural song requests play in the desktop player", () => {
  assert.deepEqual(routeText("play So And So song"), {
    toolId: "music.dj",
    input: { action: "play_query", query: "so and so" },
    matched: "music.dj:play_query:so and so",
  });
  assert.equal(routeText("play the killers")?.input.query, "the killers");
});

test("no route ever sends the user to a web music page", () => {
  const phrases = [
    "play the killers",
    "play So And So song",
    "open ytm and play the killers",
    "search for lo-fi beats",
    "open youtube music",
  ];
  for (const phrase of phrases) {
    const route = routeText(phrase);
    assert.ok(route, `${phrase} should route`);
    assert.ok(
      !JSON.stringify(route.input).includes("music.youtube.com"),
      `${phrase} must not open a web page: ${JSON.stringify(route.input)}`,
    );
  }
});

test("only an explicit phrase starts a job", () => {
  assert.equal(
    jobGoal("start a job: research every hackathon sponsor and email them"),
    "research every hackathon sponsor and email them",
  );
  assert.equal(jobGoal("hey numa, start a task research the sponsors"), "research the sponsors");
  assert.equal(jobGoal("run a job write the deck."), "write the deck");
  assert.equal(jobGoal("begin a job: fix the flaky tests"), "fix the flaky tests");

  // Ordinary requests must not be stolen by the job lane.
  assert.equal(jobGoal("open chrome"), null);
  assert.equal(jobGoal("what's on my todoist"), null);
  assert.equal(jobGoal("start a job"), null);
  assert.equal(jobGoal("play the killers"), null);
  assert.equal(jobGoal("email every sponsor"), null);
});

test("connected-app reads route deterministically instead of to the model", () => {
  for (const phrase of [
    "what's on my todoist",
    "what is on my todo list",
    "what are my tasks",
    "show me my tasks",
    "check my todos",
    "my todoist",
  ]) {
    assert.deepEqual(
      routeText(phrase),
      {
        toolId: "composio.todoist.filter.tasks",
        input: { query: "view all" },
        matched: "composio.todoist.filter.tasks",
      },
      phrase,
    );
  }

  for (const phrase of ["check my email", "what's in my inbox", "read my mail", "show me my gmail"]) {
    assert.deepEqual(
      routeText(phrase),
      {
        toolId: "composio.gmail.fetch.emails",
        input: {},
        matched: "composio.gmail.fetch.emails",
      },
      phrase,
    );
  }

  // "open gmail" stays an app launch; a read is asked for with a read verb.
  assert.equal(routeText("open gmail")?.toolId, "app.launch");
  // Music questions must not be stolen by the connector routes.
  assert.equal(routeText("what is playing")?.toolId, "music.dj");
});

test("a pending approval understands a short yes or no, and nothing longer", () => {
  for (const phrase of ["yes", "Yeah.", "go ahead", "do it", "approve", "OK"]) {
    assert.equal(approvalIntent(phrase), "approve", phrase);
  }
  for (const phrase of ["no", "nope", "cancel it", "not now", "don't"]) {
    assert.equal(approvalIntent(phrase), "deny", phrase);
  }
  // A longer sentence may contain a yes, but it is not a decision.
  assert.equal(approvalIntent("yes and also email Bob the receipts"), null);
  // Ordinary requests and questions are not approvals.
  assert.equal(approvalIntent("open chrome"), null);
  assert.equal(approvalIntent("what time is it"), null);
  assert.equal(approvalIntent(""), null);
});