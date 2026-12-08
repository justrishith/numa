import assert from "node:assert/strict";
import test from "node:test";
import { spokenUpstreamError } from "../src/opencode.ts";

test("daily free-model quota errors are short enough to speak and retain detail", () => {
  const raw =
    "Rate limit exceeded: free-models-per-day. Add 10 credits to unlock 1000 free model requests per day: https://openrouter.ai/settings/credits";
  const result = spokenUpstreamError(raw, 429);

  assert.match(result.message, /model quota for today/i);
  assert.doesNotMatch(result.message, /https?:|1000 free model requests/i);
  assert.equal(result.detail, raw);
});

test("temporary rate limits do not claim the daily quota is exhausted", () => {
  const raw = "Too many requests";
  const result = spokenUpstreamError(raw, 429);

  assert.match(result.message, /rate-limited right now/i);
  assert.equal(result.detail, raw);
});

test("model authentication errors are translated but retained for diagnosis", () => {
  const raw = "composio token refresh failed (404): no access token";
  const result = spokenUpstreamError(raw, 502);

  assert.match(result.message, /model connection expired/i);
  assert.equal(result.detail, raw);
});

test("unrecognized upstream errors remain unchanged", () => {
  const raw = "gateway connection reset";
  assert.deepEqual(spokenUpstreamError(raw, 502), { message: raw });
});
