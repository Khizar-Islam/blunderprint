import { createHash, timingSafeEqual } from "node:crypto";

// The Gemini relay (app/api/relay/gemini/route.ts runs this on Vercel, in a US region).
//
// Why it exists: since early Dec 2026 Google answers every Gemini call from the API's host
// (Render, Singapore) with 400 "User location is not supported for the API use", while the same
// key and model work from elsewhere. The backend can send its calls here instead
// (GEMINI_BASE_URL on the backend), and this forwards them to Google from Vercel's region.
//
// What it is and is not:
// - It forwards to ONE fixed URL. Nothing of the incoming request (path, query, host, a header)
//   can change where the call goes, so it can't be used to reach anything else.
// - Only a caller that knows GEMINI_RELAY_SECRET gets through (the backend sends it in
//   X-Relay-Secret). The Gemini key itself comes with each call, in x-goog-api-key, and is only
//   passed on: this side stores no key.
// - Google's answer goes back as it came: status, body, content type and Retry-After. The
//   backend's handling of 402, 429, 503 and 400 therefore works exactly as when it calls direct.
// - Every answer written HERE carries X-Relay: "google" when it is Google's answer passed on,
//   "relay" when it is this code's own refusal or failure. An answer with no X-Relay at all came
//   from the hosting platform (a paused deployment, a platform timeout), and the backend must not
//   read that as Google's status.
// - It buffers the whole body both ways (no backend call streams) and logs one line per call:
//   status and milliseconds. Never the body, the key or the secret.
//
// This file uses only web-standard Request / Response and node:crypto, so node:test can run it
// without Next. The route file is what marks it server-only.

export const GOOGLE_INTERACTIONS_URL = "https://generativelanguage.googleapis.com/v1beta/interactions";
// A whole coach run is capped at 120,000 tokens (about 500 KB of text), so one request can't be
// bigger than that; a typical one is a few tens of KB. Vercel's own limit is 4.5 MB.
export const MAX_BODY_BYTES = 1_000_000;
// The backend gives one Gemini call 60 s (COACH_CALL_TIMEOUT_MS). The route's maxDuration is 70.
export const UPSTREAM_TIMEOUT_MS = 60_000;
// A shorter secret counts as "not configured": a guessable secret is worse than a closed relay.
export const MIN_SECRET_LENGTH = 32;

export const RELAY_HEADER = "x-relay";
export const SECRET_HEADER = "x-relay-secret";

export type RelayFetch = (url: string, init: RequestInit) => Promise<Response>;

export interface RelayLogLine {
  msg: "gemini_relay";
  status: number;
  ms: number;
  // "google": Google's answer passed on. Otherwise this code's own answer and why.
  from: "google" | "relay";
  code?: string;
  region?: string;
}

export interface RelayDeps {
  // GEMINI_RELAY_SECRET, as the server's environment has it.
  secret: string | undefined;
  fetch?: RelayFetch;
  log?: (line: RelayLogLine) => void;
  // Where this function runs (Vercel sets VERCEL_REGION): logged, so the region is seen, not assumed.
  region?: string;
  timeoutMs?: number;
  maxBodyBytes?: number;
}

// Both sides are hashed first, so the two buffers always have the same length and comparing
// them takes the same time whatever was sent (its length included).
function sameSecret(given: string, expected: string): boolean {
  const a = createHash("sha256").update(given).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

// The request body, or null once it is larger than the cap (the rest is not read).
async function readCapped(request: Request, maxBytes: number): Promise<Uint8Array | null> {
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

const MESSAGES: Record<string, string> = {
  method_not_allowed: "Only POST is allowed.",
  relay_not_configured: "The relay is not configured.",
  unauthorized: "Not authorized.",
  body_too_large: "The request body is too large.",
  bad_body: "The request body could not be read.",
  upstream_failed: "The relay could not reach the upstream service.",
};

export async function relayGemini(request: Request, deps: RelayDeps): Promise<Response> {
  const started = Date.now();
  const { fetch = globalThis.fetch, log = () => undefined, timeoutMs = UPSTREAM_TIMEOUT_MS, maxBodyBytes = MAX_BODY_BYTES } = deps;
  const region = deps.region ? { region: deps.region } : {};

  // This code's own answer: a fixed message, marked as the relay's.
  const own = (status: number, code: string, extra: Record<string, string> = {}): Response => {
    log({ msg: "gemini_relay", status, ms: Date.now() - started, from: "relay", code, ...region });
    return new Response(JSON.stringify({ error: MESSAGES[code], code }), {
      status,
      headers: { "content-type": "application/json", "cache-control": "no-store", [RELAY_HEADER]: "relay", ...extra },
    });
  };

  if (request.method !== "POST") return own(405, "method_not_allowed", { allow: "POST" });

  const secret = deps.secret ?? "";
  if (secret.length < MIN_SECRET_LENGTH) return own(503, "relay_not_configured");
  const given = request.headers.get(SECRET_HEADER);
  if (!given || !sameSecret(given, secret)) return own(401, "unauthorized");

  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > maxBodyBytes) return own(413, "body_too_large");
  let body: Uint8Array | null;
  try {
    body = await readCapped(request, maxBodyBytes);
  } catch {
    return own(400, "bad_body");
  }
  if (body === null) return own(413, "body_too_large");

  // Only these headers travel on: the key, the content type and the pinned API revision.
  const headers: Record<string, string> = { "content-type": request.headers.get("content-type") ?? "application/json" };
  const key = request.headers.get("x-goog-api-key");
  if (key) headers["x-goog-api-key"] = key;
  const revision = request.headers.get("api-revision");
  if (revision) headers["api-revision"] = revision;

  let upstream: Response;
  let answer: ArrayBuffer;
  try {
    upstream = await fetch(GOOGLE_INTERACTIONS_URL, {
      method: "POST",
      headers,
      body: body as BodyInit,
      // Our own time limit, or the caller hanging up, whichever comes first.
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(timeoutMs)]),
    });
    answer = await upstream.arrayBuffer();
  } catch {
    // Network failure, timeout or a cut connection. The error's text is not sent or logged.
    return own(502, "upstream_failed");
  }

  const out: Record<string, string> = {
    "content-type": upstream.headers.get("content-type") ?? "application/json",
    "cache-control": "no-store",
    [RELAY_HEADER]: "google",
  };
  const retryAfter = upstream.headers.get("retry-after");
  if (retryAfter) out["retry-after"] = retryAfter;

  log({ msg: "gemini_relay", status: upstream.status, ms: Date.now() - started, from: "google", ...region });
  // A status that can't carry a body (204, 304) gets none.
  const noBody = upstream.status === 204 || upstream.status === 205 || upstream.status === 304;
  return new Response(noBody ? null : answer, { status: upstream.status, headers: out });
}
