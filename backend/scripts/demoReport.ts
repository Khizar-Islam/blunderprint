// Writes a demo player's coach report again (Stage 4, 1 Dec 2026; the rules are in
// src/agent/demoReport.ts). Run from backend/ (Windows cmd), with the model set explicitly, like
// demo:answers (my .env has no GEMINI_MODEL, and the code default may not be what Render runs):
//   set DEMO_PLAYERS=lichess:DrNykterstein&& set GEMINI_MODEL=<Render's GEMINI_MODEL>&& npm run demo:report
//       does nothing when the stored report is current; writes one when it is missing or stale
//   ... npm run demo:report -- --force
//       runs the coach again even though the stored report is current. For a current report that
//       kept NO pattern ("no weakness clearly stood out"): the page offers no Refresh for it.
//   ... npm run demo:report -- --force lichess:DrNykterstein      (names the player; must be in DEMO_PLAYERS)
//
// THE NEW REPORT REPLACES THE STORED ONE ONLY IF IT KEEPS AT LEAST ONE PATTERN. Otherwise the
// result is printed, nothing is written, the old report stays, and the exit code is 1.
//
// Uses the REAL model, the live database from backend/.env and the shared daily budget (up to
// COACH_MAX_REQUESTS, 16, per run), and counts one run in the player's own daily counter
// (LIMIT_REPORTS_PER_DAY). Demo players only. Not an API feature: no route can do this.
// Afterwards: npm run snapshot:demo and npm run og:image (web/), as after any new demo report.
// Never prints the API key or the connection string.
import mongoose from "mongoose";
import { analysedBasis } from "../src/agent/basis.js";
import { createCoachRuntime } from "../src/agent/coach.js";
import { redoDemoReport } from "../src/agent/demoReport.js";
import type { AgentReport } from "../src/agent/loop.js";
import { PROMPT_VERSION } from "../src/agent/prompts.js";
import { loadEnv } from "../src/config/env.js";
import { Game } from "../src/db/models/game.js";
import { Player } from "../src/db/models/player.js";
import { demoChecker, demoKeyParts } from "../src/lib/demo.js";

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

const USAGE = "usage: npm run demo:report [-- [--force] [<lichess|chesscom>:<username>]]";
const env = loadEnv();
let force = false;
const positional: string[] = [];
for (const a of process.argv.slice(2)) {
  if (a === "--force") force = true;
  else if (a.startsWith("-")) fail(`Unknown option ${a}. ${USAGE}`);
  else positional.push(a);
}
if (positional.length > 1) fail(USAGE);
let key: string;
if (positional[0]) {
  if (!/^(lichess|chesscom):[^:]+$/.test(positional[0])) fail(USAGE);
  key = positional[0].toLowerCase();
} else {
  if (env.demoPlayers.length !== 1) fail(`Name the player: DEMO_PLAYERS has ${env.demoPlayers.length} entries. ${USAGE}`);
  key = env.demoPlayers[0]!;
}
// Checked here for a clear message, and again inside redoDemoReport (the rule itself).
if (!env.demoPlayers.includes(key)) fail(`${key} isn't a demo player (DEMO_PLAYERS). This script only writes a demo player's report.`);

// Always the real model here, whatever COACH_MODEL says: that's what this script is for.
const coach = createCoachRuntime({ ...env, COACH_MODEL: "gemini" });
if (!coach.available) fail("The coach isn't available: AI_ENABLED is false or GEMINI_API_KEY is not set.");

function printReport(report: AgentReport) {
  for (const p of report.patterns) {
    console.log(`  kept     ${p.title}  (${p.stat.value} vs your ${p.stat.baseline}; ${p.evidence.length} positions)`);
    console.log(`           ${p.explanation}`);
  }
  for (const d of report.dropped) console.log(`  dropped  ${d.title}: ${d.reasons.join("; ")}`);
  for (const t of report.trimmed) console.log(`  trimmed  ${t.title}: ${t.reasons.join("; ")}`);
  if (report.notEnoughData) console.log(`  the model said: ${report.notEnoughData.slice(0, 200)}`);
}

await mongoose.connect(env.MONGODB_URI, { serverSelectionTimeoutMS: 10_000 });
let exitCode = 0;
try {
  const player = await Player.findOne(demoKeyParts(key), { _id: 1, platform: 1, username: 1 }).lean();
  if (!player) throw new Error(`No stored player ${key}.`);
  // The same bar as snapshot:demo and demo:answers: the demo must be complete first.
  const notAnalysed = await Game.countDocuments({ playerId: player._id, "analysis.status": { $in: ["pending", "claimed"] } });
  if (notAnalysed) throw new Error(`${notAnalysed} of the player's games aren't analysed yet.`);
  const basis = await analysedBasis(player._id);
  const before = await coach.budget.remaining();
  console.log(`demo:report${force ? " --force" : ""} ${player.platform}:${player.username}  model ${coach.modelName}  prompt v${PROMPT_VERSION}  ${basis.analysed} analysed games`);
  console.log(`budget left today: ${before}; worst case for one run: ${coach.worstCaseCalls}\n`);

  const started = Date.now();
  const result = await redoDemoReport({
    coach,
    player: { _id: player._id, platform: player.platform, username: player.username },
    isDemo: demoChecker(env.demoPlayers),
    demoKeys: env.demoPlayers,
    force,
    reportsPerDay: env.LIMIT_REPORTS_PER_DAY,
    onStep: (s) => {
      const at = ((Date.now() - started) / 1000).toFixed(1).padStart(5);
      console.log(`${at}s  #${String(s.n).padStart(2)} ${s.kind.padEnd(6)} ${s.label}  →  ${s.detail}  (${s.ms} ms)`);
    },
  });

  console.log("\n--- result ---");
  switch (result.status) {
    case "current":
      console.log(`Nothing done: the stored report is current (${result.stored.patterns} pattern(s), report ${result.stored.reportId}).`);
      if (result.stored.patterns === 0) console.log("It kept no pattern. To write it again: npm run demo:report -- --force");
      break;
    case "replaced":
      console.log(
        `SAVED: ${result.report.patterns.length} pattern(s), report ${result.reportId}, run ${result.runId} (kept), written by ${result.answeredBy}, ${result.calls} requests.`,
      );
      console.log(result.previous ? `It replaced a report with ${result.previous.patterns} pattern(s)${result.previous.current ? "" : " (a stale one)"}.` : "There was no report before.");
      printReport(result.report);
      console.log("\nNext: npm run snapshot:demo and npm run og:image (web/), then commit both.");
      break;
    case "empty":
      console.log(`NOT SAVED: the new report kept no pattern (${result.calls} requests).`);
      console.log(result.stored ? `The stored report (${result.stored.patterns} pattern(s), ${result.stored.current ? "current" : "stale"}) is unchanged.` : "No report is stored.");
      printReport(result.report);
      exitCode = 1;
      break;
    case "failed":
      console.log(`NOT SAVED: the run failed after ${result.calls} requests: [${result.error.code}] ${result.error.message}`);
      console.log(result.stored ? "The stored report is unchanged." : "No report is stored.");
      exitCode = 1;
      break;
    case "budget":
      console.log(`Refused: not enough budget left today (${result.left} < ${result.needed}).`);
      exitCode = 1;
      break;
    case "limit":
      console.log(`Refused: this player's ${result.limit} report runs for today are used (LIMIT_REPORTS_PER_DAY; resets at midnight Pacific).`);
      exitCode = 1;
      break;
    case "not_enough_games":
      console.log(`Refused: ${result.analysed} analysed games with current features, ${result.needed} needed. After a deploy that bumped FEATURES_VERSION, wait for the live extract job to finish.`);
      exitCode = 1;
      break;
    case "not_demo":
      console.log("Refused: not a demo player.");
      exitCode = 1;
      break;
    case "unavailable":
      console.log("Refused: the AI is switched off.");
      exitCode = 1;
      break;
  }
  const after = await coach.budget.remaining();
  console.log(`\nbudget ${before} → ${after} (${before - after} requests)`);
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  exitCode = 1;
} finally {
  await mongoose.disconnect();
}
process.exit(exitCode);
