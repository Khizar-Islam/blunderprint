import type { Types } from "mongoose";
import { AgentRun, runExpiresAt } from "../db/models/agentRun.js";
import { Report } from "../db/models/report.js";
import type { IsDemo } from "../lib/demo.js";
import { withLogContext } from "../lib/logger.js";
import { refund, take, type QuotaRule } from "../lib/quota.js";
import { analysedBasis } from "./basis.js";
import type { CoachRuntime } from "./coach.js";
import { friendlyFromAgent } from "./friendly.js";
import { runAgent, type AgentReport, type TraceStep } from "./loop.js";
import { PROMPT_VERSION } from "./prompts.js";
import { saveReport, toPublicReport } from "./reportStore.js";
import { syncRunExpiry } from "./runExpiry.js";
import { createStepWriter, runStore } from "./runs.js";

// A demo player's coach report, written again by hand (npm run demo:report → scripts/demoReport.ts;
// Stage 4, 1 Dec 2026). NOT reachable from the API: there is no route and no flag for it.
//
// Why it exists: a report that keeps no pattern is saved like any other ("no weakness clearly
// stood out") and served as cached, so the page offers no Refresh. For the demo player that
// would leave the landing page's demo with an empty report and no way to redo it short of
// deleting the document by hand.
//
// The rules:
// - Demo players only (the same isDemo check the routes use). Anyone else is refused.
// - Without `force` it does nothing when the stored report is current (same data, prompt
//   version and model): the stored one is simply kept.
// - The run is the production one: runAgent with the coach runtime's budget-guarded model, so
//   every request counts in the daily AI budget, the kill switch and the credit gate apply, and
//   the report is checked by the same verifier.
// - It is also held to LIMIT_REPORTS_PER_DAY runs per PLAYER per Pacific day, in its own counter
//   ("player:<id>|reports"). The API's report limit is per visitor (an IP hash), and a script has
//   no visitor, so this counter is the script's own stand-in for it.
// - THE NEW REPORT REPLACES THE STORED ONE ONLY IF IT KEEPS AT LEAST ONE PATTERN. An empty result
//   is returned for printing and nothing is written: the old report, whatever it was, stays.
//
// The run does not go through the job queue (nothing here needs a lease or a retry), so the live
// server never sees it as an active run. Its trace is written to an agentRun as usual, and that
// run is kept without expiry once it is behind the demo's report (syncRunExpiry). A run whose
// report wasn't saved is deleted again: nothing refers to it.

export const demoReportRule = (playerId: Types.ObjectId | string, limit: number): QuotaRule => ({
  scope: `player:${String(playerId)}|reports`,
  limit,
  window: "day",
});

export interface StoredReportInfo {
  reportId: string;
  patterns: number;
  current: boolean; // for exactly this data, prompt version and model
}

export type DemoReportResult =
  | { status: "not_demo" }
  | { status: "unavailable" } // AI_ENABLED is false, or there is no model
  | { status: "not_enough_games"; analysed: number; needed: number }
  | { status: "current"; stored: StoredReportInfo } // nothing done (no force)
  | { status: "budget"; left: number; needed: number }
  | { status: "limit"; limit: number }
  | { status: "failed"; error: { code: string; message: string }; calls: number; stored: StoredReportInfo | null }
  // The run finished but kept no pattern: nothing written, the stored report stays.
  | { status: "empty"; report: AgentReport; calls: number; stored: StoredReportInfo | null }
  | { status: "replaced"; reportId: string; runId: string; report: AgentReport; calls: number; answeredBy: string; previous: StoredReportInfo | null };

export interface DemoReportOptions {
  coach: CoachRuntime;
  player: { _id: Types.ObjectId; platform: string; username: string };
  isDemo: IsDemo;
  // DEMO_PLAYERS: after a save, the run behind the new report is kept and the old one dated.
  demoKeys: readonly string[];
  force?: boolean;
  reportsPerDay: number;
  now?: () => Date;
  signal?: AbortSignal;
  onStep?: (step: TraceStep) => void;
}

export async function redoDemoReport({
  coach,
  player,
  isDemo,
  demoKeys,
  force = false,
  reportsPerDay,
  now = () => new Date(),
  signal,
  onStep,
}: DemoReportOptions): Promise<DemoReportResult> {
  if (!isDemo(player.platform, player.username)) return { status: "not_demo" };
  if (!coach.available) return { status: "unavailable" };

  const basis = await analysedBasis(player._id);
  if (basis.analysed < coach.minAnalysed) return { status: "not_enough_games", analysed: basis.analysed, needed: coach.minAnalysed };

  // The report the page shows today: the newest one for this model.
  const newest = await Report.findOne({ playerId: player._id, model: coach.modelName }).sort({ createdAt: -1 });
  const stored: StoredReportInfo | null = newest
    ? {
        reportId: String(newest._id),
        patterns: newest.patterns.length,
        current: newest.analysedGamesHash === basis.hash && newest.promptVersion === PROMPT_VERSION,
      }
    : null;
  if (stored?.current && !force) return { status: "current", stored };

  // The same bar as POST report: one worst-case run must fit in today's budget.
  const left = await coach.budget.remaining();
  if (left < coach.worstCaseCalls) return { status: "budget", left, needed: coach.worstCaseCalls };
  const taken = await take([demoReportRule(player._id, reportsPerDay)], now());
  if (!taken.ok) return { status: "limit", limit: reportsPerDay };

  const run = await AgentRun.create({ playerId: player._id, model: coach.modelName, promptVersion: PROMPT_VERSION, expiresAt: runExpiresAt() });
  const runId = run._id as Types.ObjectId;
  let saved = false;
  try {
    await runStore.start(runId, 1, basis.hash);
    const steps = createStepWriter(runId);
    const result = await withLogContext({ runId: String(runId) }, () =>
      runAgent({
        ctx: { playerId: player._id, platform: player.platform as "lichess" | "chesscom", rules: coach.rules },
        model: coach.model,
        ...(coach.fallback ? { fallback: coach.fallback } : {}),
        pacer: coach.pacer,
        limits: coach.limits,
        thinking: coach.thinking,
        ...(signal ? { signal } : {}),
        onStep: (step) => {
          steps.push(step);
          onStep?.(step);
        },
      }),
    );
    await steps.flush();

    if (result.status !== "done" || !result.report) {
      // A run that never reached the model (the budget or the credit gate refused its first
      // request) isn't a run: the player's count comes back.
      if (result.usage.calls === 0) await refund(taken.taken);
      const f = friendlyFromAgent(result.error, { resetsInMs: coach.budget.resetsInMs() });
      return { status: "failed", error: { code: f.code, message: f.message }, calls: result.usage.calls, stored };
    }
    if (result.report.patterns.length === 0) return { status: "empty", report: result.report, calls: result.usage.calls, stored };

    const answeredBy = result.answerModel ?? coach.modelName;
    const doc = await saveReport({
      playerId: player._id,
      analysedGamesHash: basis.hash,
      analysedGames: basis.analysed,
      promptVersion: PROMPT_VERSION,
      model: coach.modelName,
      answeredBy,
      runId,
      report: result.report,
      usage: result.usage,
      durationMs: result.durationMs,
    });
    saved = true;
    await runStore.done(runId, { reportId: doc._id, usage: result.usage }, toPublicReport(doc));
    await syncRunExpiry(demoKeys);
    return { status: "replaced", reportId: String(doc._id), runId: String(runId), report: result.report, calls: result.usage.calls, answeredBy, previous: stored };
  } finally {
    if (!saved) await AgentRun.deleteOne({ _id: runId }).catch(() => undefined);
  }
}
