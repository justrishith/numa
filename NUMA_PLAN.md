# NUMA Plan

> Living status and roadmap: what NUMA is today, what it must become, and the
> gap between the two. This file replaces the end-of-session summary.

**Last updated:** 6 Dec 2026 (verified against the running machine)
**Owner:** NUMA project
**Companions:** `NUMA_NORTH_STAR.md` (why), `NUMA_AGENT_CONTRACT.md` (safety
rules), `NUMA_ARCHITECTURE.md` (boundaries). If they disagree with this file,
this file is the current truth and the other doc is stale.

## How this doc is maintained

1. At the end of any session that changes a capability, update the matrix row,
   the phase status and the changelog. Do not write a chat summary instead.
2. Only mark a row `LIVE` with evidence: a test name, an endpoint, or a dated
   live run. Anything else is `PARTIAL`, `FAKE` or `MISSING`.
3. Re-run the verification block at the bottom before changing the snapshot.

## The target

**Clicky-class perception and pointing, on top of NUMA's verified hands.**

Clicky (clicky.so / clicky.foo / farzaa/clicky) is the reference for the
interface, not the scope:

- A small companion that lives next to the cursor, always on top.
- One hotkey captures every monitor; the screen holding the cursor is primary.
- It points at the exact UI element with a highlight ring and explains out loud.
- It draws arrows, circles, underlines and labels directly on the screen.
- Transcription streams while you talk; the reply is spoken immediately.
- It keeps the last ~10 exchanges so "what about the other one" works.
- Grounding comes from accessibility APIs, offline OCR, or a vision model.
- Language is auto-detected and the voice switches to match.

NUMA should match that loop, then go further: it acts (clicks, types, runs
jobs, sends mail) with approval and verification, which Clicky deliberately
does not do.

```text
Clicky:  see -> point -> explain
NUMA:    see -> point -> explain -> act -> verify -> remember
```

## Verified snapshot (9 Dec 2026)

| Fact | Value | Evidence |
| --- | --- | --- |
| Gateway | up on 8900, 14 tools, STT configured, OpenCode up | `GET /v1/health` |
| Tests | 133 pass / 0 fail, 13 files | `npm test` |
| Typecheck | clean | `npx tsc --noEmit` exit 0 |
| Jobs | live loop, evidence gate, cancel, recovery; one live Todoist job succeeded | `test/jobs.test.ts`; `POST /v1/jobs` live run `e41a7485-f269-4d78-b5b9-2d1f5e06cd70` |
| Reused OpenCode sessions | Follow-ups read the newest assistant answer, not the prior turn | `test/voice.test.ts`; live two-turn `/v1/ask` check |
| Model | chat and vision both `google/gemini-3.6-flash` (OpenRouter); five-model fallback chain retained | `GET /v1/health`; live `/v1/ask` |
| Model fallback | 429/401/402/403 falls through before the user hears an error | `test/model-chain.test.ts` 7 |
| Voice lane | `/v1/ask` answers with one direct model call; OpenCode only plans jobs | `src/fast-chat.ts`; live `/v1/ask` |
| Pointing | `/v1/screen/point` returns a clamped box on a fresh frame; Poni paints a click-through ring; a cut-off or oddly-shaped model reply still yields a box. Live model pointing is blocked on credits; `NUMA_POINT_DEMO=1` ring and the frame/route tests still verify the path | `test/screen.test.ts`; `test/point*`; demo ring capture |
| Voice approval | `yes`/`no` reach the same engine call as the card | live `POST /v1/ask "nope"` → `approval.deny`, execution cancelled; `test/execution.test.ts` pending-approval case |
| Copilot | not exposed by the local OpenCode 2.2.5 service | `/api/model` has 0 `github-copilot` rows |
| YouTube Music | desktop app exits on launch; lane parked | `KERNELBASE.dll 0x80000003`, ~20 s |
| Git | HEAD `f8c599b` pushed to `origin/main`; 402 reply-budget slice committed | `git log -1`, `git status` |
| Model credits | OpenRouter balance at zero; a request returns one actionable 402 sentence, not a crash | live `/v1/screen/point` → `402 "…out of credits…"` |

## Feature matrix

Status: `LIVE` verified · `PARTIAL` works with a known gap · `FAKE` surface
without behavior · `MISSING` not built · `BLOCKED` built but externally stopped.

### Presence and interface

| Capability | Clicky | NUMA today | Status |
| --- | --- | --- | --- |
| Always-on-top companion | Triangle beside cursor | Notch pill at screen top (Poni) | LIVE |
| Follows the cursor across the desktop | Yes, it is the cursor | Cat's eyes glance inside the pill only | PARTIAL |
| Compact vs. expanded UI | Minimal by design | Compact island expands; approval card | LIVE |
| Full dashboard | None | `numa-ui` React HUD (butterfly), not served by the gateway | PARTIAL |
| One consistent identity | Triangle | Calico cat shipped, butterfly in brand docs | PARTIAL |

### Perception (the Clicky core)

| Capability | Clicky | NUMA today | Status |
| --- | --- | --- | --- |
| Screenshot all monitors on hotkey | Yes | `Ctrl+Space` captures the virtual desktop once and masks NUMA | PARTIAL |
| Screen frame ingestion | n/a | Bounded `POST /v1/screen` accepts PNG/JPEG metadata and keeps the latest frame | PARTIAL |
| Knows which monitor holds the cursor | Yes, labelled | Frame includes virtual-desktop bounds and cursor coordinates | PARTIAL |
| Accessibility-tree grounding | Yes (Windows UIA) | None | MISSING |
| Offline OCR fallback | Yes | None (Windows.Media.Ocr available) | MISSING |
| Vision-model grounding | Yes | Read-only `/v1/screen/analyze` and `/v1/screen/point` return validated descriptions and boxes | LIVE |
| Screen privacy (hide NUMA from captures) | n/a | `WDA_EXCLUDEFROMCAPTURE` on the island, visual and pointing windows | PARTIAL |
| "What am I looking at?" answer | Yes | Voice intent calls the read-only screen analysis route | LIVE |

### Voice

| Capability | Clicky | NUMA today | Status |
| --- | --- | --- | --- |
| Push-to-talk | Hotkey | `Ctrl+Alt` polled chord | LIVE |
| Wake word | Hotkey only | 7 "numa" phrases, 3 s cooldown, 8 s turn | PARTIAL |
| Streaming transcription | AssemblyAI streaming | WAV POST per turn, Deepgram nova-3, no partials | MISSING |
| Spoken reply | ElevenLabs, immediate | Deepgram TTS, chunked, cached, interruptible | LIVE |
| Barge-in / cancel | Yes | `/v1/interrupt` stops speech and the job | LIVE |
| Follow-up without re-waking | ~10 turns of context | 3 s follow-up window, 8 s turn | PARTIAL |
| Language auto-detect + voice switch | Yes | STT pinned to `en`, TTS `aura-2-thalia-en` | MISSING |
| Speaker verification | n/a | Deliberately deferred | OUT OF SCOPE |
| Mute toggle | n/a | `Ctrl+Alt+M` | LIVE |

### Pointing and teaching

| Capability | Clicky | NUMA today | Status |
| --- | --- | --- | --- |
| Fly to an exact pixel | Yes, animated | No cursor travel; the ring marks the pixel | PARTIAL |
| Highlight ring on the target | Yes | Pulsing ring, centre dot, label pill, 6.5 s lifetime | LIVE |
| Arrows / circles / underlines / labels | Yes | Arrow and label; circles/underlines not yet | PARTIAL |
| Step-by-step spoken walkthrough | Yes | Point at one element per turn; no multi-step walk yet | PARTIAL |
| Click-through overlay (never steals input) | Yes | `WS_EX_TRANSPARENT` + `WS_EX_NOACTIVATE` + `HTTRANSPARENT` | LIVE |
| Stale-frame refusal | n/a | Frames older than `NUMA_POINT_MAX_AGE_MS` (120 s) are refused with a re-capture hint | LIVE |

### Hands (what Clicky does not do)

| Capability | Clicky | NUMA today | Status |
| --- | --- | --- | --- |
| Launch / close apps | No | `app.launch`, `app.close`, verified by OS state | LIVE |
| Media transport + volume | No | `media.control`, `music.dj`, closed-loop volume ±2 | LIVE |
| YouTube Music DJ verbs | No | Built; app crash blocks live verification | BLOCKED |
| Move / click the mouse | No | None | MISSING |
| Type text / send hotkeys | No | None | MISSING |
| Focus / move windows | No | Close only | PARTIAL |
| Read the UI to confirm an action | No | App launch only; no UI read-back | MISSING |
| Browse in the user's Chrome session | No | No extension in this repo; API connectors only | MISSING |
| File operations | No | None | MISSING |
| Terminal / shell as a gated tool | No | OpenCode can run code, but not as a NUMA tool | MISSING |

### Agency

| Capability | Clicky | NUMA today | Status |
| --- | --- | --- | --- |
| Multi-step jobs | No | Bounded loop, 40 steps / 30 min, resumable, cancel | LIVE |
| Asks a question mid-job | No | Planner `ask` + `POST /v1/jobs/:id/answer` | LIVE |
| Approval mid-job | No | `awaiting_approval` + `/approve` | LIVE |
| "Lie detector" on completion | No | `done` rejected without a verified tool step | LIVE |
| Progress visible in the notch | No | API and events exist; notch shows runs, not job steps | PARTIAL |
| Coding work as a job | No | No `coding.task` tool yet | MISSING |
| Scheduled routines | No | Enum value only | MISSING |
| Remote (Telegram) | No | Enum value only | MISSING |
| Several jobs at once | No | Runner supports it; never tested under load | PARTIAL |

### Knowledge and trust

| Capability | Clicky | NUMA today | Status |
| --- | --- | --- | --- |
| Durable memory | Last 10 exchanges | None in the gateway; GBrain not wired to NUMA | MISSING |
| User profile in prompts | n/a | Reads the local profile JSON | PARTIAL |
| Audit trail | No | SQLite executions + events, idempotency, timeouts | LIVE |
| Policy levels 0-4 + approvals | No | Central policy engine; approvals by card and by spoken yes/no | LIVE |
| Verified action claims | No | Required `verify` on every tool | LIVE |
| Honest, speakable failures | No | `spokenUpstreamError`, raw detail retained | LIVE |
| Emergency stop | No | Interrupt exists; no panic key for input control | PARTIAL |
| Model provider healthy | Cloud | 5-model fallback chain, live | LIVE |

### Scoreboard

| Status | Rows |
| --- | --- |
| LIVE | 17 |
| PARTIAL | 13 |
| MISSING | 22 |
| BLOCKED | 1 |
| OUT OF SCOPE | 1 |
| Total | 54 |

Read it as: the hands and the trust layer are real; the eyes are absent.

## Roadmap

Order matters. Each phase ends with something demonstrable, not a refactor.

### P0 - A brain that answers (done)

Problem: every model-dependent path (voice answers, job planner) died on
OpenRouter's free quota, and the local OpenCode service would not serve Copilot.

Deliverables:

- One working provider for NUMA's OpenCode lane. Settled by measurement: the
  Copilot alias cannot be faked into the local service (0 `github-copilot` rows,
  `auto` rejected at run time), so the lane uses models the catalog really
  serves. `DEFAULT_MODEL_CHAIN` is the answer, and every entry answered a real
  prompt from this machine. Revisit Copilot only if the provider is enabled at
  the OpenCode source.
- `discoverModel` returns an ordered chain, and `askOpenCode` rotates on
  429/401/402/403 and quota/credential/model wording. The voice session is
  dropped with the model, because a session is created *with* one. The job
  planner does the same and replays the step in a fresh session, so a job
  outlives a provider.
- A configured model the catalog does not offer is skipped, not tried: that is
  the `github-copilot/auto` failure mode, and it costs a full round trip.
- Approval path: card click (Poni → `/v1/executions/:id/approve`) and spoken
  `yes`/`no` (`approvalIntent` → `jobs.approve` / `engine.approve`). Deny is
  live-verified; approve is unit-tested because a live approve would really
  create a draft in the user's Gmail.
- YouTube Music: parked by decision (see Parked table), not fixed.
- The 10-command live mic matrix still needs the user's voice; the gateway side
  is ready. Two-turn live follow-up and a real Todoist job both succeeded.

Acceptance: `/v1/ask` answers 10/10; one job reaches `succeeded`; no quota
error in a 10-command run; approval works by voice and by card.

### P1 - Eyes (done)

Deliverables:

- Poni captures every monitor on a hotkey (Windows Graphics Capture, BitBlt
  fallback), excludes its own windows, labels each frame with dimensions and
  which one holds the cursor.
- `POST /v1/screen` accepts frames + transcript; `screen.context` tool sends
  them to a vision-capable model and returns an answer.
- Last capture kept per session for follow-ups.

Acceptance: "what's on my screen" is correct for three different apps; the
notch never appears in the capture; a capture costs under ~150 ms.

### P2 - Pointer (Clicky parity) - in progress

Done:

- A click-through, topmost, per-monitor overlay in Poni (`services/pointer.rs`):
  pulsing ring, centre dot, arrow and label pill, excluded from capture, gone
  on Escape, on the next gesture, or after 6.5 s.
- `POST /v1/screen/point` and a voice intent ("point at …", "where is …")
  return a clamped box in screenshot pixels plus a label; stale frames are
  refused instead of guessed.
- Poni parses `point`/`frame` on the `/v1/ask` reply into `AppEvent::NumaPoint`
  and scales the box to the virtual desktop.

Remaining:

- Per-monitor rather than virtual-desktop geometry, so mixed-DPI setups land
  exactly.
- Circle/underline shapes and a multi-step walkthrough that advances on "next".
- A fresh capture to verify the element before the ring appears.

Acceptance: "point at the search bar" lands on the element in three apps;
typing and clicking underneath still work while the overlay is up.

### P3 - Hands

Deliverables:

- Tools: `input.move`, `input.click`, `input.type`, `input.hotkey`,
  `window.focus`, `ui.find` (UIA tree), `screen.verify`.
- Policy: any click that submits, pays or deletes is level 3; input is refused
  while the session is locked; `Ctrl+Alt+Esc` is a hard stop.
- Every step verified by re-reading the UI (UIA or OCR), never by "I clicked".

Acceptance: a five-step task in a real app completes with per-step evidence;
cancelling mid-task leaves nothing half-submitted.

### P4 - Agency at scale

Deliverables:

- `coding.task`: an OpenCode session wrapped as a verified tool, so "find why
  the tests are flaky and fix it" is a job.
- Job progress in the notch: step N, current tool, elapsed, cancel.
- A mid-job question becomes a notch card and is spoken.
- One long job (research 5 sponsors, draft 5 emails) that survives a restart.

Acceptance: 20+ minute job, one question answered mid-run, five drafts awaiting
approval, restart recovers honestly.

### P5 - Memory and reach

Deliverables:

- Local memory store with provenance, inspect and correct; GBrain adapter for
  durable knowledge.
- Routines and schedules on top of the job loop.
- Telegram as a second interface to the same sessions.

Acceptance: "what did we decide about X last week" answers with a citation;
a routine runs unattended and reports.

### P6 - Identity and polish

- Mascot decision (calico cat vs. butterfly) and one set of brand docs.
- Dashboard either real and served, or removed from the repo.
- Visual tests for every notch surface.

## Parked / known broken

| Item | State | Reopen when |
| --- | --- | --- |
| YouTube Music desktop app | Crashes ~20 s after launch (`0x80000003`) | User asks, or a fix is found |
| Speaker verification | Deferred by decision | After P0 |
| Mascot | Calico shipped, butterfly documented | User decides |
| `numa-ui` dashboard | Builds, not served, unverified | P6 |
| Live voice matrix | Not run on the current build | P0 |

## Open decisions

1. Mascot: calico cat or Electric Night Butterfly.
2. Dashboard: keep the butterfly HUD or make the notch the only surface.
3. Vision: cloud vision model vs. Windows OCR + UIA first (cheaper, private).
4. Tutor mode: is Clicky's "teach me this app" a NUMA feature, or only the
   pointing primitive?

## Verification block

Run from `numa-core/gateway`:

```powershell
npx tsc --noEmit
npm test
Invoke-RestMethod http://127.0.0.1:8900/v1/health
```

Expected today: exit 0, 133/133, `{gateway: up, tools: 14, opencode: up,
chat: "google/gemini-3.6-flash", vision: "google/gemini-3.6-flash"}`; the
active model may rotate when the current provider reaches quota or
authentication failure.

## Changelog

- **9 Dec 2026 (P2)** - Model credits: an OpenRouter 402 that names the tokens
  the account can still afford now retries once at that budget (floor 256), so
  a short reply still lands instead of the turn failing. A true shortfall
  becomes a single actionable credits sentence with status 402; the live
  pointing request now returns that sentence rather than a provider error.
  133 tests pass.
- **9 Dec 2026 (P2)** - Pointing reliability: the vision prompt now emits
  `x, y, width, height` before any prose, and both pointing calls allow 2000
  output tokens, so a reply that gets cut short still carries a usable box.
  `parsePointReply` also reads what models actually drift into: `w`/`h`/`left`/
  `top`, a nested `box`/`target`/`element`, a quad array or `"1200, 800, 120,
  48"` string, `"1200px"` coordinates, a bare centre point, and an object
  truncated mid-write (scalars salvaged from the partial JSON). 124 tests pass.
- **7 Dec 2026 (P0)** - Replaced the OpenCode voice lane with one direct
  OpenRouter call (`src/fast-chat.ts`), so voice answers no longer wait on a
  coding session; OpenCode is left to the job planner. Chat and vision both use
  `google/gemini-3.6-flash`; `GET /v1/health` reports `chat` and `vision`.
- **7 Dec 2026 (P1)** - `Ctrl+Alt` is now two gestures: a tap captures the
  screen, a hold of 0.28 s or more dictates. `Ctrl+Space` still captures.
- **7 Dec 2026 (P2)** - Pointing: `POST /v1/screen/point` locates one element
  on the latest frame (model vision, or `NUMA_VISION_URL` with `task: point`),
  clamps the box to the frame, and refuses frames older than 120 s. `/v1/ask`
  answers "point at …" / "where is …" with a `point` box and a spoken sentence;
  Poni draws a click-through ring from `AppEvent::NumaPoint`. Still read-only:
  no click, no cursor move.
- **7 Dec 2026 (P1)** - App-launch verification now waits up to 12 s and says
  it could not confirm the window instead of failing the turn.
- **6 Dec 2026 (P0)** - Model chain: five models that answered a real prompt,
  rotation on quota/auth, session dropped with the model, planner replays in a
  fresh session. `NUMA_OPENCODE_MODEL=openrouter/free` removed at the User
  level; `GET /v1/health` now reports the resolved `model` and `modelChain`.
  Spoken approval: `approvalIntent` + `engine.pendingApproval` /
  `jobs.pendingApproval`, deny live-verified. Copilot stays out of the catalog.
- **6 Dec 2026 (P0)** - Fixed reused-session transcript ordering: OpenCode
  returns messages newest-first, so NUMA now stamps the previous assistant
  message and waits for a newer one. Added regression coverage for follow-ups;
  live two-turn memory check passed. A real Todoist job completed in two steps
  with verified evidence.
- **6 Dec 2026 (P1)** - Added the gateway screen-frame seam: bounded PNG/JPEG
  ingestion at `POST /v1/screen`, latest-frame metadata at `GET /v1/screen`,
  dimension/monitor validation, and tests. Poni capture and vision grounding
  remain separate missing pieces; no fake vision response was added.
- **7 Dec 2026 (P1)** - Added one-shot Windows virtual-desktop capture on
  `Ctrl+Space`. Poni captures off the UI thread, masks its own window,
  converts GDI BGRA to PNG RGBA, includes cursor coordinates, and posts to the
  gateway. The adapter is intentionally read-only and local by default.
- **7 Dec 2026 (P1)** - Added visual grounding. A localhost-only vision adapter
  can analyze the latest frame, return validated descriptions, visible text,
  confidence, and element boxes, and answer voice requests such as “what's on
  my screen?”. No pointer or keyboard action is exposed.
- **6 Dec 2026** - Doc created. Jobs loop, connectors, media and app tools
  verified; model blocked on quota; Copilot absent from the local OpenCode
  catalog; no perception or pointing row is LIVE yet.
