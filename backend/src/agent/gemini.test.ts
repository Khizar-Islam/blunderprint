import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { jsonResponse, recordingFetch } from "../../scripts/fakeFetch.js";
import type { AiBudget } from "./budget.js";
import { createCoachRuntime } from "./coach.js";
import { createGeminiModel, INTERACTIONS_URL, isOutOfCredit, retryAfterMs } from "./gemini.js";
import { ModelError, userInput, type ModelRequest } from "./model.js";

const KEY = "test-key-never-printed-123";

const request = (overrides: Partial<ModelRequest> = {}): ModelRequest => ({
  system: "be a coach",
  input: [userInput("go")],
  tools: [{ type: "function", name: "get_player_profile", description: "d", parameters: { type: "object", properties: {} } }],
  responseSchema: { type: "object" },
  signal: new AbortController().signal,
  ...overrides,
});

const OK = {
  status: "requires_action",
  steps: [
    { type: "thought", signature: "abc" },
    { type: "function_call", id: "call_1", name: "get_player_profile", arguments: {} },
  ],
  usage: { total_input_tokens: 76, total_output_tokens: 18, total_tokens: 94 },
};

// A fetch that never answers: it settles only when its signal aborts. AbortSignal.timeout's
// timer doesn't keep Node's event loop alive, so this holds an ordinary timer meanwhile;
// otherwise the test runner sees nothing pending and cancels the test.
const hangUntilAborted = (_url: string, init: RequestInit) =>
  new Promise<Response>((_, reject) => {
    const keepAlive = setTimeout(() => undefined, 10_000);
    init.signal!.addEventListener("abort", () => {
      clearTimeout(keepAlive);
      reject(init.signal!.reason);
    });
  });

const errorBody = (code: number, status: string, message: string, details: unknown[] = []) => ({ error: { code, status, message, details } });

async function failure(respond: () => Response | Promise<Response>, timeoutMs = 5_000): Promise<ModelError> {
  const { fetch } = recordingFetch(respond);
  const model = createGeminiModel({ apiKey: KEY, model: "gemini-3.5-flash-lite", timeoutMs, fetch });
  const err = await model.call(request()).then(
    () => assert.fail("expected an error"),
    (e: unknown) => e,
  );
  assert.ok(err instanceof ModelError, String(err));
  assert.doesNotMatch(err.message, new RegExp(KEY), "the key never appears in an error");
  return err;
}

describe("gemini client", () => {
  it("one POST to the Interactions API: stateless, system instruction, tools, response format", async () => {
    const { fetch, calls } = recordingFetch(() => jsonResponse(OK));
    const model = createGeminiModel({ apiKey: KEY, model: "gemini-3.5-flash-lite", timeoutMs: 5_000, fetch });
    const res = await model.call(request());

    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, INTERACTIONS_URL);
    assert.equal(calls[0]!.method, "POST");
    assert.equal(calls[0]!.headers["x-goog-api-key"], KEY);
    const body = JSON.parse(calls[0]!.body!);
    assert.equal(body.model, "gemini-3.5-flash-lite");
    assert.equal(body.store, false);
    assert.equal(body.system_instruction, "be a coach");
    assert.deepEqual(body.input, [{ type: "user_input", content: [{ type: "text", text: "go" }] }]);
    assert.equal(body.tools[0].type, "function");
    assert.deepEqual(body.response_format, { type: "text", mime_type: "application/json", schema: { type: "object" } });
    assert.equal(JSON.stringify(body).includes(KEY), false, "the key goes in a header only");

    assert.equal(res.status, "requires_action");
    assert.deepEqual(res.steps, OK.steps);
    assert.deepEqual(res.usage, { input: 76, output: 18, thought: 0, total: 94 });
    assert.equal("generation_config" in body, false, "no thinking level unless one is asked for");
  });

  it("no tools: the field is left out, so the model must answer", async () => {
    const { fetch, calls } = recordingFetch(() => jsonResponse(OK));
    await createGeminiModel({ apiKey: KEY, model: "m", timeoutMs: 5_000, fetch }).call(request({ tools: undefined }));
    assert.equal("tools" in JSON.parse(calls[0]!.body!), false);
  });

  it("429: rate_limited with Google's RetryInfo delay", async () => {
    const err = await failure(() =>
      jsonResponse(
        errorBody(429, "RESOURCE_EXHAUSTED", "Quota exceeded", [
          { "@type": "type.googleapis.com/google.rpc.QuotaFailure" },
          { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "23s" },
        ]),
        { status: 429 },
      ),
    );
    assert.equal(err.kind, "rate_limited");
    assert.equal(err.details.retryAfterMs, 23_000);
    assert.match(err.message, /Gemini 429 RESOURCE_EXHAUSTED: Quota exceeded/);
  });

  it("retry delay: RetryInfo, then the Retry-After header, else unknown", () => {
    assert.equal(retryAfterMs({ error: { details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "1.5s" }] } }, null), 1_500);
    assert.equal(retryAfterMs(undefined, "7"), 7_000);
    assert.equal(retryAfterMs({ error: { details: [{ "@type": "x", retryDelay: "soon" }] } }, null), undefined);
  });

  it("401/403 auth, 400 bad request, 5xx server or overloaded", async () => {
    assert.equal((await failure(() => jsonResponse(errorBody(403, "PERMISSION_DENIED", "API key not valid"), { status: 403 }))).kind, "auth");
    const bad = await failure(() => jsonResponse(errorBody(400, "INVALID_ARGUMENT", "Unknown field 'schema'"), { status: 400 }));
    assert.equal(bad.kind, "bad_request");
    assert.equal(bad.message, "Gemini 400 INVALID_ARGUMENT: Unknown field 'schema'");
    // 503 is always "overloaded" (seen live: "high demand"); another 5xx only when it says so.
    assert.equal((await failure(() => new Response("upstream sad", { status: 503 }))).kind, "overloaded");
    const busy = await failure(() => jsonResponse(errorBody(503, "UNAVAILABLE", "This model is currently experiencing high demand."), { status: 503 }));
    assert.equal(busy.kind, "overloaded");
    assert.equal(busy.details.status, 503);
    assert.equal((await failure(() => new Response("oops", { status: 500 }))).kind, "server");
    assert.equal((await failure(() => jsonResponse(errorBody(500, "UNAVAILABLE", "The service is overloaded"), { status: 500 }))).kind, "overloaded");
  });

  it("out of prepaid credit: a 402, or any status whose message says the credits are depleted; an ordinary 429 is not", async () => {
    const broke = await failure(() => jsonResponse(errorBody(402, "FAILED_PRECONDITION", "Payment required"), { status: 402 }));
    assert.equal(broke.kind, "out_of_credit");
    assert.equal(broke.details.status, 402);
    // A 402 with a body that isn't JSON at all.
    assert.equal((await failure(() => new Response("Payment Required", { status: 402 }))).kind, "out_of_credit");
    // The older form: a 429 that must NOT be waited out and retried.
    const old = await failure(() => jsonResponse(errorBody(429, "RESOURCE_EXHAUSTED", "Your prepayment credits are depleted. Add credits in AI Studio."), { status: 429 }));
    assert.equal(old.kind, "out_of_credit");
    assert.equal(old.details.retryAfterMs, undefined);
    // An ordinary quota 429 mentions billing too, and stays a rate limit.
    const quota = await failure(() =>
      jsonResponse(errorBody(429, "RESOURCE_EXHAUSTED", "You exceeded your current quota, please check your plan and billing details."), { status: 429 }),
    );
    assert.equal(quota.kind, "rate_limited");
    assert.equal(isOutOfCredit(403, { error: { message: "API key not valid" } }), false);
    assert.equal(isOutOfCredit(400, { error: { message: "The project's credits have been depleted" } }), true);
  });

  it("a thinking level goes out as generation_config.thinking_level; thought tokens come back on their own", async () => {
    const { fetch, calls } = recordingFetch(() =>
      jsonResponse({ ...OK, usage: { total_input_tokens: 100, total_output_tokens: 20, total_thought_tokens: 300, total_tokens: 420 } }),
    );
    const res = await createGeminiModel({ apiKey: KEY, model: "gemini-3.8-flash", timeoutMs: 5_000, fetch }).call(request({ thinking: "low" }));
    assert.deepEqual(JSON.parse(calls[0]!.body!).generation_config, { thinking_level: "low" });
    assert.deepEqual(res.usage, { input: 100, output: 20, thought: 300, total: 420 });
  });

  it("no total in the usage: input + output + thought", async () => {
    const { fetch } = recordingFetch(() => jsonResponse({ ...OK, usage: { total_input_tokens: 100, total_output_tokens: 20, total_thought_tokens: 30 } }));
    const res = await createGeminiModel({ apiKey: KEY, model: "m", timeoutMs: 5_000, fetch }).call(request());
    assert.equal(res.usage.total, 150);
  });

  it("a network failure and a 200 without a status", async () => {
    assert.equal((await failure(() => Promise.reject(new TypeError("fetch failed")))).kind, "network");
    assert.equal((await failure(() => jsonResponse({ nothing: true }))).kind, "server");
  });

  it("the call's own timeout", async () => {
    const hang = hangUntilAborted;
    const model = createGeminiModel({ apiKey: KEY, model: "m", timeoutMs: 20, fetch: hang });
    const err = await model.call(request()).catch((e: unknown) => e);
    assert.ok(err instanceof ModelError);
    assert.equal(err.kind, "timeout");
  });

  it("the run's signal: its own reason comes through, not a timeout", async () => {
    const hang = hangUntilAborted;
    const controller = new AbortController();
    const model = createGeminiModel({ apiKey: KEY, model: "m", timeoutMs: 5_000, fetch: hang });
    const pending = model.call(request({ signal: controller.signal }));
    const reason = new Error("shutting down");
    controller.abort(reason);
    assert.equal(await pending.catch((e: unknown) => e), reason);
  });
});

// The relay (web/src/lib/geminiRelay.ts): the same call, posted to our own route, which marks
// every answer it writes with X-Relay.
const RELAY = { url: "https://blunderprint.vercel.app/api/relay/gemini", secret: "relay-secret-never-printed-0123456789abcdef" };
const viaGoogle = (body: unknown, init: ResponseInit = {}) => jsonResponse(body, { ...init, headers: { "x-relay": "google", ...init.headers } });
const fromRelay = (status: number, code: string) => jsonResponse({ error: "fixed", code }, { status, headers: { "x-relay": "relay" } });

async function relayFailure(respond: () => Response | Promise<Response>): Promise<ModelError> {
  const { fetch } = recordingFetch(respond);
  const model = createGeminiModel({ apiKey: KEY, model: "gemini-3.5-flash-lite", timeoutMs: 5_000, relay: RELAY, fetch });
  const err = await model.call(request()).then(
    () => assert.fail("expected an error"),
    (e: unknown) => e,
  );
  assert.ok(err instanceof ModelError, String(err));
  assert.doesNotMatch(err.message, new RegExp(KEY), "the key never appears in an error");
  assert.equal(err.message.includes(RELAY.secret), false, "the relay's secret never appears in an error");
  return err;
}

describe("gemini client through the relay", () => {
  it("no relay (unset or null): the call goes straight to Google with no relay header", async () => {
    for (const relay of [undefined, null]) {
      const { fetch, calls } = recordingFetch(() => jsonResponse(OK));
      await createGeminiModel({ apiKey: KEY, model: "m", timeoutMs: 5_000, relay, fetch }).call(request());
      assert.equal(calls[0]!.url, INTERACTIONS_URL);
      assert.deepEqual(Object.keys(calls[0]!.headers).sort(), ["api-revision", "content-type", "x-goog-api-key"]);
    }
  });

  it("direct mode is exactly the request from before the relay: URL, method, headers and body", async () => {
    // Written out in full, not compared with another call, so a change to the direct request
    // (the URL, a header, the pinned API revision, a body field) fails here.
    const { fetch, calls } = recordingFetch(() => jsonResponse(OK));
    await createGeminiModel({ apiKey: KEY, model: "gemini-3.5-flash-lite", timeoutMs: 5_000, fetch }).call(request({ thinking: "low" }));
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, "https://generativelanguage.googleapis.com/v1beta/interactions");
    assert.equal(calls[0]!.method, "POST");
    assert.deepEqual(calls[0]!.headers, { "x-goog-api-key": KEY, "content-type": "application/json", "api-revision": "2026-05-20" });
    assert.deepEqual(JSON.parse(calls[0]!.body!), {
      model: "gemini-3.5-flash-lite",
      store: false,
      system_instruction: "be a coach",
      input: [{ type: "user_input", content: [{ type: "text", text: "go" }] }],
      tools: [{ type: "function", name: "get_player_profile", description: "d", parameters: { type: "object", properties: {} } }],
      response_format: { type: "text", mime_type: "application/json", schema: { type: "object" } },
      generation_config: { thinking_level: "low" },
    });
  });

  it("with a relay: the same request goes to the relay's URL with X-Relay-Secret", async () => {
    const direct = recordingFetch(() => jsonResponse(OK));
    await createGeminiModel({ apiKey: KEY, model: "gemini-3.5-flash-lite", timeoutMs: 5_000, fetch: direct.fetch }).call(request());
    const relayed = recordingFetch(() => viaGoogle(OK));
    const res = await createGeminiModel({ apiKey: KEY, model: "gemini-3.5-flash-lite", timeoutMs: 5_000, relay: RELAY, fetch: relayed.fetch }).call(request());

    assert.equal(relayed.calls.length, 1);
    assert.equal(relayed.calls[0]!.url, RELAY.url);
    assert.equal(relayed.calls[0]!.method, "POST");
    assert.deepEqual(relayed.calls[0]!.headers, { ...direct.calls[0]!.headers, "x-relay-secret": RELAY.secret });
    assert.equal(relayed.calls[0]!.body, direct.calls[0]!.body, "the body is the direct call's, byte for byte");
    assert.equal(relayed.calls[0]!.body!.includes(RELAY.secret), false, "the secret goes in a header only");
    assert.equal(res.status, "requires_action");
    assert.deepEqual(res.usage, { input: 76, output: 18, thought: 0, total: 94 });
  });

  it("Google's errors map exactly as on a direct call: 402, 429, 503, 400, 403, 500", async () => {
    const errors: [number, string, string][] = [
      [402, "FAILED_PRECONDITION", "Payment required"],
      [429, "RESOURCE_EXHAUSTED", "Your prepayment credits are depleted. Add credits in AI Studio."],
      [429, "RESOURCE_EXHAUSTED", "You exceeded your current quota, please check your plan and billing details."],
      [503, "UNAVAILABLE", "This model is currently experiencing high demand."],
      [500, "UNAVAILABLE", "The service is overloaded"],
      [500, "INTERNAL", "internal"],
      [400, "FAILED_PRECONDITION", "User location is not supported for the API use."],
      [403, "PERMISSION_DENIED", "API key not valid"],
    ];
    const kinds: string[] = [];
    for (const [status, name, message] of errors) {
      const body = errorBody(status, name, message, [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "23s" }]);
      const direct = await failure(() => jsonResponse(body, { status }));
      const relayed = await relayFailure(() => viaGoogle(body, { status }));
      assert.equal(relayed.kind, direct.kind, message);
      assert.equal(relayed.message, direct.message);
      assert.deepEqual(relayed.details, direct.details);
      kinds.push(relayed.kind);
    }
    assert.deepEqual(kinds, ["out_of_credit", "out_of_credit", "rate_limited", "overloaded", "overloaded", "server", "bad_request", "auth"]);
  });

  it("the Retry-After header of a 429 still counts through the relay", async () => {
    const err = await relayFailure(() => viaGoogle(errorBody(429, "RESOURCE_EXHAUSTED", "Quota exceeded"), { status: 429, headers: { "retry-after": "7" } }));
    assert.equal(err.kind, "rate_limited");
    assert.equal(err.details.retryAfterMs, 7_000);
  });

  it("an answer without the relay's marker is the platform's, never Google's status", async () => {
    // A paused deployment (503) must not look like an overloaded model, a platform 402 or 429
    // must not look like Google's, and an unmarked 200 is not a model answer.
    for (const status of [503, 504, 402, 429, 404, 200]) {
      const err = await relayFailure(() => new Response("<html>platform page</html>", { status }));
      assert.equal(err.kind, "server", String(status));
      assert.equal(err.details.status, status);
      assert.match(err.message, /without the relay's marker/);
    }
    const marked = await relayFailure(() => jsonResponse(OK, { headers: { "x-relay": "1" } }));
    assert.equal(marked.kind, "server", "an unknown marker value counts as no marker");
  });

  it("the relay's own answers: upstream down is worth a retry, a refusal is our configuration", async () => {
    const down = await relayFailure(() => fromRelay(502, "upstream_failed"));
    assert.equal(down.kind, "server");
    assert.equal(down.message, "Gemini relay 502: upstream_failed");
    // A wrong secret, an unconfigured relay (a 503 that is NOT an overload), a body over its cap.
    const refusals: [number, string][] = [
      [401, "unauthorized"],
      [503, "relay_not_configured"],
      [413, "body_too_large"],
      [405, "method_not_allowed"],
    ];
    for (const [status, code] of refusals) {
      const err = await relayFailure(() => fromRelay(status, code));
      assert.equal(err.kind, "auth", code);
      assert.equal(err.details.status, status);
      assert.equal(err.message, `Gemini relay ${status}: ${code}`);
    }
  });

  it("a network failure or a timeout on the way to the relay is the usual network / timeout error", async () => {
    assert.equal((await relayFailure(() => Promise.reject(new TypeError("fetch failed")))).kind, "network");
    const model = createGeminiModel({ apiKey: KEY, model: "m", timeoutMs: 20, relay: RELAY, fetch: hangUntilAborted });
    const err = await model.call(request()).catch((e: unknown) => e);
    assert.ok(err instanceof ModelError);
    assert.equal(err.kind, "timeout");
  });

  it("the coach runtime sends the main model AND the fallback through the relay", async (t) => {
    const urls: string[] = [];
    const secrets: (string | undefined)[] = [];
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      urls.push(url);
      secrets.push((init.headers as Record<string, string>)["x-relay-secret"]);
      return viaGoogle(OK);
    });
    const env = {
      AI_ENABLED: true,
      AI_DAILY_CALL_BUDGET: 400,
      GEMINI_API_KEY: KEY,
      GEMINI_MODEL: "main-model",
      GEMINI_FALLBACK_MODEL: "fallback-model",
      GEMINI_RPM: 600_000,
      GEMINI_TPM: 1_000_000_000,
      COACH_MODEL: "gemini" as const,
      COACH_SCRIPTED_SCENARIO: "ok" as const,
      COACH_MAX_MODEL_CALLS: 10,
      COACH_MAX_REPAIR_CALLS: 2,
      COACH_MAX_REQUESTS: 16,
      COACH_MAX_TOKENS: 120_000,
      COACH_CALL_TIMEOUT_MS: 10_000,
      COACH_RUN_TIMEOUT_MS: 20_000,
      COACH_MIN_BASELINE_GAP: 0.15,
      COACH_MIN_CANDIDATE_GAMES: 5,
      COACH_MIN_CANDIDATE_MOVES: 100,
      COACH_MIN_ANALYSED_GAMES: 10,
    };
    // A budget that always has room: this test is about where the request goes.
    const budget = { reserve: async () => undefined } as unknown as AiBudget;

    const relayed = createCoachRuntime({ ...env, geminiRelay: { ...RELAY, origin: "https://blunderprint.vercel.app" } }, { budget });
    await relayed.model.call(request());
    await relayed.fallback!.call(request());
    assert.deepEqual(urls, [RELAY.url, RELAY.url]);
    assert.deepEqual(secrets, [RELAY.secret, RELAY.secret]);

    urls.length = 0;
    secrets.length = 0;
    const direct = createCoachRuntime({ ...env, geminiRelay: null }, { budget });
    await direct.model.call(request());
    await direct.fallback!.call(request());
    assert.deepEqual(urls, [INTERACTIONS_URL, INTERACTIONS_URL]);
    assert.deepEqual(secrets, [undefined, undefined]);
  });
});
