import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Types } from "mongoose";
import { standardCoachGames } from "../../scripts/coachFixture.js";
import { answer, callTools, scriptedModel } from "../../scripts/fakeModel.js";
import { clearDb, startTestDb } from "../../scripts/testDb.js";
import { AgentRun } from "../db/models/agentRun.js";
import { Game } from "../db/models/game.js";
import { Player } from "../db/models/player.js";
import { Report } from "../db/models/report.js";
import { Usage } from "../db/models/usage.js";
import { demoChecker } from "../lib/demo.js";
import { quotaId } from "../lib/quota.js";
import { createCoachRuntime } from "./coach.js";
import { demoReportRule, redoDemoReport } from "./demoReport.js";
import type { Model } from "./model.js";
import { PROMPT_VERSION } from "./prompts.js";
import { createScriptedModel, SCRIPTED_MODEL_NAME } from "./scriptedModel.js";

// npm run demo:report (Stage 4): a demo player's report written again by hand. Demo players
// only; the stored report is replaced only by a report that kept at least one pattern; every
// request counts in the daily AI budget, and each run in the player's own daily counter.

let db: Awaited<ReturnType<typeof startTestDb>>;
before(async () => {
  db = await startTestDb();
});
after(async () => {
  await db.stop();
});

const DEMO_KEYS = ["lichess:demoguy"];
const isDemo = demoChecker(DEMO_KEYS);
let demo: { _id: Types.ObjectId; platform: string; username: string };
let other: { _id: Types.ObjectId; platform: string; username: string };
beforeEach(async () => {
  await clearDb();
  const d = await Player.create({ platform: "lichess", username: "DemoGuy", usernameLower: "demoguy" });
  const o = await Player.create({ platform: "lichess", username: "Visitor", usernameLower: "visitor" });
  demo = { _id: d._id, platform: "lichess", username: "DemoGuy" };
  other = { _id: o._id, platform: "lichess", username: "Visitor" };
  await Game.insertMany([...standardCoachGames(d._id), ...standardCoachGames(o._id)]);
});

const ENV = {
  AI_ENABLED: true,
  AI_DAILY_CALL_BUDGET: 400,
  GEMINI_API_KEY: undefined,
  GEMINI_MODEL: "unused",
  GEMINI_RPM: 600_000,
  GEMINI_TPM: 1_000_000_000,
  COACH_MODEL: "gemini" as const,
  COACH_SCRIPTED_SCENARIO: "ok" as const,
  COACH_MAX_MODEL_CALLS: 10,
  COACH_MAX_REPAIR_CALLS: 2,
  COACH_MAX_REQUESTS: 16,
  GEMINI_FALLBACK_MODEL: "none",
  COACH_MAX_TOKENS: 120_000,
  COACH_CALL_TIMEOUT_MS: 10_000,
  COACH_RUN_TIMEOUT_MS: 20_000,
  COACH_MIN_BASELINE_GAP: 0.15,
  COACH_MIN_CANDIDATE_GAMES: 5,
  COACH_MIN_CANDIDATE_MOVES: 100,
  COACH_MIN_ANALYSED_GAMES: 10,
};

// A model that writes a real report (patterns the verifier keeps), and one that finds nothing.
// Both carry the same name: the model is part of a report's cache key.
const goodModel = () => createScriptedModel({ delayMs: 0 });
const emptyModel = (): Model =>
  scriptedModel(
    [callTools(["get_player_profile", {}], ["get_weakness_candidates", {}]), answer("I have what I need."), answer({ patterns: [], notEnoughData: "Nothing stood out." })],
    SCRIPTED_MODEL_NAME,
  ).model;
const coachWith = (model: Model, env: Partial<typeof ENV> = {}) => createCoachRuntime({ ...ENV, ...env }, { model });
const redo = (model: Model, opts: Partial<Parameters<typeof redoDemoReport>[0]> = {}) =>
  redoDemoReport({ coach: coachWith(model), player: demo, isDemo, demoKeys: DEMO_KEYS, reportsPerDay: 3, ...opts });

const budgetUsed = async () => (await Usage.findById(quotaId("global:ai", "day", new Date())).lean())?.count ?? 0;
const playerRuns = async (id: Types.ObjectId) => (await Usage.findById(quotaId(demoReportRule(id, 3).scope, "day", new Date())).lean())?.count ?? 0;

describe("redoDemoReport (npm run demo:report)", () => {
  it("not a demo player → refused: no run, no report, no AI call, no counter", async () => {
    const r = await redo(goodModel(), { player: other, force: true });
    assert.deepEqual(r, { status: "not_demo" });
    assert.equal(await Report.countDocuments(), 0);
    assert.equal(await AgentRun.countDocuments(), 0);
    assert.equal(await Usage.countDocuments(), 0);
  });

  it("no stored report: runs, saves the report, keeps its run, and the budget and the player's counter move", async () => {
    const r = await redo(goodModel());
    assert.equal(r.status, "replaced");
    if (r.status !== "replaced") return;
    assert.equal(r.previous, null);
    assert.ok(r.report.patterns.length >= 1);
    const stored = await Report.find({ playerId: demo._id }).lean();
    assert.equal(stored.length, 1);
    assert.equal(String(stored[0]!._id), r.reportId);
    assert.equal(stored[0]!.outcome, "patterns");
    assert.equal(stored[0]!.promptVersion, PROMPT_VERSION);
    assert.equal(stored[0]!.model, SCRIPTED_MODEL_NAME);
    // The run behind the demo's report: done, with its trace, and kept (no expiry).
    const run = await AgentRun.findById(r.runId).lean();
    assert.equal(run?.status, "done");
    assert.equal(String(run?.reportId), r.reportId);
    assert.ok((run?.steps ?? []).length > 0);
    assert.equal(run?.expiresAt, undefined);
    // Every model request counted in the daily AI budget; one run in the player's own counter.
    assert.equal(await budgetUsed(), r.calls);
    assert.ok(r.calls >= 3);
    assert.equal(await playerRuns(demo._id), 1);
  });

  it("without --force a current report is kept: nothing runs, nothing is counted", async () => {
    const first = await redo(goodModel());
    assert.equal(first.status, "replaced");
    const used = await budgetUsed();
    const again = await redo(goodModel());
    assert.equal(again.status, "current");
    if (again.status === "current" && first.status === "replaced") {
      assert.equal(again.stored.reportId, first.reportId);
      assert.equal(again.stored.current, true);
    }
    assert.equal(await budgetUsed(), used);
    assert.equal(await playerRuns(demo._id), 1);
    assert.equal(await AgentRun.countDocuments(), 1);
  });

  it("--force with a non-empty new report: the stored report is replaced, and the old run gets its expiry back", async () => {
    const first = await redo(goodModel());
    assert.equal(first.status, "replaced");
    if (first.status !== "replaced") return;
    const used = await budgetUsed();
    const second = await redo(goodModel(), { force: true });
    assert.equal(second.status, "replaced");
    if (second.status !== "replaced") return;
    assert.equal(second.previous?.reportId, first.reportId);
    assert.notEqual(second.runId, first.runId);
    // One report (the same cache key: the document is updated in place), now behind the new run.
    const stored = await Report.find({ playerId: demo._id }).lean();
    assert.equal(stored.length, 1);
    assert.equal(String(stored[0]!.runId), second.runId);
    assert.equal((await AgentRun.findById(second.runId).lean())?.expiresAt, undefined, "the new run is kept");
    assert.ok((await AgentRun.findById(first.runId).lean())?.expiresAt, "the replaced report's run is dated again");
    assert.equal(await budgetUsed(), used + second.calls, "the budget counter moved by the run's requests");
    assert.equal(await playerRuns(demo._id), 2);
  });

  it("--force with an EMPTY new report: the old report is kept untouched, the result says so, and the calls still counted", async () => {
    const first = await redo(goodModel());
    assert.equal(first.status, "replaced");
    if (first.status !== "replaced") return;
    const before = await Report.findById(first.reportId).lean();
    const used = await budgetUsed();

    const r = await redo(emptyModel(), { force: true });
    assert.equal(r.status, "empty");
    if (r.status !== "empty") return;
    assert.equal(r.report.patterns.length, 0);
    assert.equal(r.stored?.reportId, first.reportId);
    assert.equal(r.calls, 3);
    // The stored report is byte-for-byte the one from before, still behind its own kept run.
    const after = await Report.find({ playerId: demo._id }).lean();
    assert.equal(after.length, 1);
    assert.deepEqual(after[0], before);
    assert.equal((await AgentRun.findById(first.runId).lean())?.expiresAt, undefined);
    // The empty run left no agentRun behind, but its requests were real: they are counted.
    assert.equal(await AgentRun.countDocuments(), 1);
    assert.equal(await budgetUsed(), used + 3);
    assert.equal(await playerRuns(demo._id), 2);
  });

  it("an empty report is never saved, also when nothing was stored before", async () => {
    const r = await redo(emptyModel());
    assert.equal(r.status, "empty");
    assert.equal(await Report.countDocuments(), 0);
    assert.equal(await AgentRun.countDocuments(), 0);
  });

  it("a stored EMPTY report (the case this script is for) is replaced by a non-empty one with --force", async () => {
    // What a Refresh click that kept nothing leaves behind: a current report with outcome "none".
    const good = await redo(goodModel());
    assert.equal(good.status, "replaced");
    await Report.updateMany({ playerId: demo._id }, { $set: { patterns: [], outcome: "none" } });
    assert.equal((await redo(goodModel())).status, "current", "without --force it counts as current");
    const r = await redo(goodModel(), { force: true });
    assert.equal(r.status, "replaced");
    const stored = await Report.findOne({ playerId: demo._id }).lean();
    assert.equal(stored?.outcome, "patterns");
    assert.ok((stored?.patterns ?? []).length >= 1);
  });

  it("the player's daily limit: the run after the last allowed one is refused before any AI call", async () => {
    assert.equal((await redo(goodModel(), { reportsPerDay: 1 })).status, "replaced");
    const used = await budgetUsed();
    const r = await redo(goodModel(), { force: true, reportsPerDay: 1 });
    assert.deepEqual(r, { status: "limit", limit: 1 });
    assert.equal(await budgetUsed(), used);
  });

  it("the daily AI budget: under one worst-case run left → refused, and the player's counter isn't used", async () => {
    const r = await redoDemoReport({
      coach: coachWith(goodModel(), { AI_DAILY_CALL_BUDGET: 15 }),
      player: demo,
      isDemo,
      demoKeys: DEMO_KEYS,
      reportsPerDay: 3,
    });
    assert.deepEqual(r, { status: "budget", left: 15, needed: 16 });
    assert.equal(await playerRuns(demo._id), 0);
    assert.equal(await Report.countDocuments(), 0);
  });

  it("the kill switch: AI_ENABLED=false → unavailable", async () => {
    const r = await redoDemoReport({ coach: coachWith(goodModel(), { AI_ENABLED: false }), player: demo, isDemo, demoKeys: DEMO_KEYS, reportsPerDay: 3, force: true });
    assert.deepEqual(r, { status: "unavailable" });
  });

  it("a failed run writes nothing and keeps the stored report", async () => {
    const first = await redo(goodModel());
    assert.equal(first.status, "replaced");
    const failing = scriptedModel([new Error("boom"), new Error("boom")], SCRIPTED_MODEL_NAME).model;
    const r = await redo(failing, { force: true });
    assert.equal(r.status, "failed");
    assert.equal(await Report.countDocuments(), 1);
    assert.equal(await AgentRun.countDocuments(), 1);
  });
});
