// Marks this module (and so the relay it imports) as server code: importing it from a Client
// Component fails the build. The marker is here and not in lib/geminiRelay.ts because the
// package throws when loaded outside Next's server build, which is how node:test loads the lib.
import "server-only";
import { relayGemini } from "@/lib/geminiRelay";

// The Gemini relay's route: see lib/geminiRelay.ts for what it does and why.
// Node.js runtime; the region is the project's (web/vercel.json pins iad1, US).
export const runtime = "nodejs";
// Never cached, never rendered at build time.
export const dynamic = "force-dynamic";
// Seconds. The relay gives Google 60 s (the backend's own per-call limit); Vercel Hobby allows 300.
export const maxDuration = 70;

function handle(request: Request): Promise<Response> {
  return relayGemini(request, {
    // Server-only env: never a NEXT_PUBLIC_ variable.
    secret: process.env.GEMINI_RELAY_SECRET,
    region: process.env.VERCEL_REGION,
    // One JSON line per call: status and milliseconds, nothing of the request.
    log: (line) => console.log(JSON.stringify(line)),
  });
}

// Every method goes to the relay, which answers anything but POST with its own 405.
export { handle as GET, handle as POST, handle as PUT, handle as PATCH, handle as DELETE, handle as HEAD, handle as OPTIONS };
