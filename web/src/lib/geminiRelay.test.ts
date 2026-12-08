import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { GOOGLE_INTERACTIONS_URL, MAX_BODY_BYTES, relayGemini, type RelayDeps, type RelayLogLine } from "./geminiRelay";

const SECRET = "relay-secret-for-tests-0123456789abcdef";
const KEY = "google-key-never-logged-123";
const BODY = JSON.stringify({ model: "gemini-3.5-flash-lite", input: [{ type: "user_input", content: [{ type: "text", text: "a private question" }] }] });
const HERE = "https://blunderprint.vercel.app/api/relay/gemini";

interface Call {
  url: string;
  init: RequestInit;
}

// A relay wired to a recording fetch and a recording log.
function setup(respond: (init: RequestInit) => Response | Promise<Response> = () => Response.json({ status: "completed" }), deps: Partial<RelayDeps> = {}) {
  const calls: Call[] = [];
  const lines: RelayLogLine[] = [];
  const all: RelayDeps = {
    secret: SECRET,
    fetch: async (url, init) => {
      calls.push({ url, init });
      return respond(init);
    },
    log: (line) => lines.push(line),
    region: "iad1",
    ...deps,
  };
  return { calls, lines, run: (request: Request) => relayGemini(request, all) };
}

const post = (headers: Record<string, string> = {}, body: BodyInit = BODY, url = HERE) =>
  new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": KEY, "api-revision": "2026-05-20", "x-relay-secret": SECRET, ...headers },
    body,
  });

const sentHeaders = (call: Call) => call.init.headers as Record<string, string>;

describe("gemini relay: who gets through", () => {
  test("anything but POST is 405, and nothing is forwarded", async () => {
    for (const method of ["GET", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]) {
      const { run, calls } = setup();
      const res = await run(new Request(HERE, { method, headers: { "x-relay-secret": SECRET } }));
      assert.equal(res.status, 405, method);
      assert.equal(res.headers.get("allow"), "POST");
      assert.equal(res.headers.get("x-relay"), "relay");
      assert.equal(calls.length, 0, method);
    }
  });

  test("no secret in the environment is 503 relay_not_configured, even with a matching empty header", async () => {
    for (const secret of [undefined, ""]) {
      const { run, calls } = setup(undefined, { secret });
      const res = await run(post({ "x-relay-secret": "" }));
      assert.equal(res.status, 503);
      assert.deepEqual(await res.json(), { error: "The relay is not configured.", code: "relay_not_configured" });
      assert.equal(calls.length, 0);
    }
  });

  test("a secret under 32 characters counts as not configured", async () => {
    const short = "x".repeat(31);
    const { run, calls } = setup(undefined, { secret: short });
    const res = await run(post({ "x-relay-secret": short }));
    assert.equal(res.status, 503);
    assert.equal(calls.length, 0);
  });

  test("a missing or wrong secret is 401, and nothing is forwarded", async () => {
    const wrong = [SECRET.slice(0, -1) + "X", SECRET + "x", SECRET.slice(1), "x", SECRET.toUpperCase()];
    for (const given of wrong) {
      const { run, calls } = setup();
      const res = await run(post({ "x-relay-secret": given }));
      assert.equal(res.status, 401, given);
      assert.deepEqual(await res.json(), { error: "Not authorized.", code: "unauthorized" });
      assert.equal(res.headers.get("x-relay"), "relay");
      assert.equal(calls.length, 0, given);
    }
    const { run, calls } = setup();
    const request = post();
    request.headers.delete("x-relay-secret");
    assert.equal((await run(request)).status, 401);
    assert.equal(calls.length, 0);
  });

  test("the secret in a query string or the body doesn't count", async () => {
    const { run, calls } = setup();
    const request = post({}, JSON.stringify({ secret: SECRET }), `${HERE}?x-relay-secret=${SECRET}`);
    request.headers.delete("x-relay-secret");
    assert.equal((await run(request)).status, 401);
    assert.equal(calls.length, 0);
  });
});

describe("gemini relay: what it forwards", () => {
  test("one POST to the fixed Google URL with the body, the key, the content type and the API revision", async () => {
    const { run, calls } = setup();
    const res = await run(post());
    assert.equal(res.status, 200);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, GOOGLE_INTERACTIONS_URL);
    assert.equal(calls[0]!.init.method, "POST");
    assert.deepEqual(sentHeaders(calls[0]!), { "content-type": "application/json", "x-goog-api-key": KEY, "api-revision": "2026-05-20" });
    assert.equal(new TextDecoder().decode(calls[0]!.init.body as Uint8Array), BODY);
  });

  test("the relay's own secret and other headers are not sent on to Google", async () => {
    const { run, calls } = setup();
    await run(post({ cookie: "a=b", authorization: "Bearer x", "x-forwarded-for": "1.2.3.4", "x-other": "y" }));
    const sent = Object.keys(sentHeaders(calls[0]!)).sort();
    assert.deepEqual(sent, ["api-revision", "content-type", "x-goog-api-key"]);
  });

  test("nothing in the request can change where it goes", async () => {
    const tricks = [
      `${HERE}?url=https://evil.example/x&host=evil.example`,
      `${HERE}/../../v1beta/models`,
      "https://blunderprint.vercel.app/api/relay/gemini/https://evil.example",
    ];
    for (const url of tricks) {
      const { run, calls } = setup();
      await run(post({ host: "evil.example", "x-forwarded-host": "evil.example", "x-upstream-url": "https://evil.example" }, BODY, url));
      assert.equal(calls.length, 1, url);
      assert.equal(calls[0]!.url, "https://generativelanguage.googleapis.com/v1beta/interactions", url);
    }
  });

  test("a body over the cap is 413 and is not forwarded (declared or not)", async () => {
    const big = "x".repeat(MAX_BODY_BYTES + 1);
    const declared = setup();
    assert.equal((await declared.run(post({ "content-length": String(big.length) }, big))).status, 413);
    assert.equal(declared.calls.length, 0);

    // No usable Content-Length: the bytes are counted as they are read.
    const streamed = setup(undefined, { maxBodyBytes: 10 });
    const res = await streamed.run(post({}, "12345678901"));
    assert.equal(res.status, 413);
    assert.deepEqual(await res.json(), { error: "The request body is too large.", code: "body_too_large" });
    assert.equal(streamed.calls.length, 0);

    const atCap = setup(undefined, { maxBodyBytes: 10 });
    assert.equal((await atCap.run(post({}, "1234567890"))).status, 200);
  });
});

describe("gemini relay: what it returns", () => {
  const googleError = (code: number, status: string, message: string) => ({ error: { code, status, message } });

  test("Google's status and body come back unchanged, marked as Google's", async () => {
    const cases: [number, unknown][] = [
      [200, { status: "completed", steps: [], usage: { total_tokens: 3 } }],
      [400, googleError(400, "FAILED_PRECONDITION", "User location is not supported for the API use.")],
      [402, googleError(402, "PAYMENT_REQUIRED", "Your prepayment credits are depleted.")],
      [403, googleError(403, "PERMISSION_DENIED", "denied")],
      [429, googleError(429, "RESOURCE_EXHAUSTED", "quota")],
      [500, googleError(500, "INTERNAL", "internal")],
      [503, googleError(503, "UNAVAILABLE", "This model is currently experiencing high demand.")],
    ];
    for (const [status, body] of cases) {
      const text = JSON.stringify(body);
      const { run } = setup(() => new Response(text, { status, headers: { "content-type": "application/json; charset=UTF-8" } }));
      const res = await run(post());
      assert.equal(res.status, status);
      assert.equal(await res.text(), text, String(status));
      assert.equal(res.headers.get("content-type"), "application/json; charset=UTF-8");
      assert.equal(res.headers.get("x-relay"), "google");
      assert.equal(res.headers.get("cache-control"), "no-store");
    }
  });

  test("Retry-After comes back with a 429; other upstream headers don't", async () => {
    const { run } = setup(() => new Response("{}", { status: 429, headers: { "retry-after": "23", "set-cookie": "a=b", "x-google-thing": "1" } }));
    const res = await run(post());
    assert.equal(res.headers.get("retry-after"), "23");
    assert.equal(res.headers.get("set-cookie"), null);
    assert.equal(res.headers.get("x-google-thing"), null);
  });

  test("a body that isn't JSON comes back byte for byte", async () => {
    const { run } = setup(() => new Response("<html>upstream proxy error</html>", { status: 502, headers: { "content-type": "text/html" } }));
    const res = await run(post());
    assert.equal(res.status, 502);
    assert.equal(res.headers.get("x-relay"), "google");
    assert.equal(await res.text(), "<html>upstream proxy error</html>");
  });

  test("a network failure is the relay's own 502 with a fixed message", async () => {
    const { run, lines } = setup(() => {
      throw new Error(`connect ECONNREFUSED with ${KEY}`);
    });
    const res = await run(post());
    assert.equal(res.status, 502);
    assert.equal(res.headers.get("x-relay"), "relay");
    assert.deepEqual(await res.json(), { error: "The relay could not reach the upstream service.", code: "upstream_failed" });
    assert.equal(lines.at(-1)!.code, "upstream_failed");
  });

  test("an upstream that doesn't answer in time is the same 502", async () => {
    const hang = (init: RequestInit) =>
      new Promise<Response>((_, reject) => {
        // AbortSignal.timeout's timer doesn't keep Node alive: hold an ordinary one meanwhile.
        const keepAlive = setTimeout(() => undefined, 10_000);
        init.signal!.addEventListener("abort", () => {
          clearTimeout(keepAlive);
          reject(init.signal!.reason);
        });
      });
    const { run } = setup(hang, { timeoutMs: 20 });
    const res = await run(post());
    assert.equal(res.status, 502);
    assert.equal(res.headers.get("x-relay"), "relay");
  });

  test("a connection cut while the answer is read is the same 502", async () => {
    const broken = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error("socket hang up"));
      },
    });
    const { run } = setup(() => new Response(broken, { status: 200 }));
    assert.equal((await run(post())).status, 502);
  });
});

describe("gemini relay: the log", () => {
  test("one line per call with status, milliseconds and region; never the body, the key or the secret", async () => {
    const { run, lines } = setup(() => Response.json({ status: "completed", steps: [{ text: "the model's private answer" }] }));
    await run(post());
    await run(post({ "x-relay-secret": "wrong-secret-that-must-not-be-logged-000" }));
    await run(new Request(HERE, { method: "GET" }));
    assert.equal(lines.length, 3);
    assert.deepEqual(
      lines.map((l) => [l.status, l.from, l.code]),
      [
        [200, "google", undefined],
        [401, "relay", "unauthorized"],
        [405, "relay", "method_not_allowed"],
      ],
    );
    for (const line of lines) {
      assert.equal(line.msg, "gemini_relay");
      assert.equal(line.region, "iad1");
      assert.ok(Number.isInteger(line.ms) && line.ms >= 0);
      assert.deepEqual(Object.keys(line).filter((k) => !["msg", "status", "ms", "from", "code", "region"].includes(k)), []);
    }
    const logged = JSON.stringify(lines);
    for (const secret of [SECRET, KEY, "private", "wrong-secret"]) assert.equal(logged.includes(secret), false, secret);
  });
});
