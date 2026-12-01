import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { Types } from "mongoose";
import { clearDb, startTestDb } from "../../../scripts/testDb.js";
import { FEATURES_VERSION } from "../../chess/features.js";
import { Game } from "../../db/models/game.js";
import { Player } from "../../db/models/player.js";
import { listRow } from "../../routes/players.js";
import { computeSummary } from "../../stats/summary.js";
import type { AgentContext } from "../context.js";
import { getWeaknessCandidates } from "./candidates.js";
import { exampleArgs, findExampleMistakes } from "./examples.js";
import { getGameSummary } from "./gameSummary.js";
import { getOpeningBreakdown, openingArgs } from "./openings.js";

// Stage 4 chunk E: ONE opening per game, everywhere (chess/openings.ts openingOf). An analysed
// game counts under the opening named by POSITION (features.opening); a game that isn't
// analysed yet keeps the platform's own name. The dashboard's table, the coach's candidates,
// their examples and the opening tools must all group by that same opening, or a candidate's
// statistic and its examples would be about different games.

let db: Awaited<ReturnType<typeof startTestDb>>;
before(async () => {
  db = await startTestDb();
});
after(async () => {
  await db.stop();
});

const START = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -";
const PLATFORM = { eco: "A04", name: "Zukertort Opening" };
const BY_POSITION = { eco: "E60", name: "King's Indian Defense: Fianchetto Variation", ply: 9 };

let ctx: AgentContext;
let analysedIds: Types.ObjectId[];
let pendingId: Types.ObjectId;

// Seven games the platform all calls A04. Six are analysed and named E60 by position, each with
// three blunders; one is still pending. Ten more analysed games (C50 both ways) are clean, so
// the E60 group is clearly worse than the player's own figure.
async function seed() {
  await clearDb();
  const player = await Player.create({ platform: "lichess", username: "Alice", usernameLower: "alice" });
  ctx = { playerId: player._id, platform: "lichess" };
  const base = { platform: "lichess", playerId: player._id, pgn: "1. Nf3 *", color: "white", result: "loss", speed: "blitz", timeControl: "180+0", plies: 40 };
  const blunder = (ply: number, winDrop: number) => ({ ply, kind: "blunder", phase: "middlegame", san: "Qh5", fen: START, winDrop, square: "h5" });
  const features = (mistakes: unknown[], opening?: object) => ({
    version: FEATURES_VERSION,
    division: { middle: 10 },
    mistakes,
    moveCounts: { opening: 5, middlegame: 15, endgame: 0 },
    ...(opening ? { opening } : {}),
  });
  const docs = [
    ...Array.from({ length: 6 }, (_, i) => ({
      ...base,
      sourceId: `kid${i}`,
      playedAt: new Date(Date.UTC(2026, 9, 1 + i)),
      opening: PLATFORM,
      analysis: { status: "done", accuracy: 70 },
      features: features([blunder(21, 30 + i), blunder(25, 20), blunder(31, 10)], BY_POSITION),
    })),
    { ...base, sourceId: "pending", playedAt: new Date(Date.UTC(2026, 9, 20)), opening: PLATFORM, analysis: { status: "pending" } },
    ...Array.from({ length: 10 }, (_, i) => ({
      ...base,
      sourceId: `clean${i}`,
      result: "win",
      playedAt: new Date(Date.UTC(2026, 8, 1 + i)),
      opening: { eco: "C50", name: "Italian Game" },
      analysis: { status: "done", accuracy: 95 },
      features: features([], { eco: "C50", name: "Italian Game", ply: 6 }),
    })),
  ];
  const inserted = await Game.insertMany(docs);
  analysedIds = inserted.slice(0, 6).map((g) => g._id);
  pendingId = inserted[6]!._id;
}

describe("one opening per game: by position when analysed, the platform's until then", () => {
  before(seed);

  it("the dashboard's openings table groups the analysed games under the position's code", async () => {
    const summary = await computeSummary(ctx.playerId, {});
    const row = (eco: string) => summary.openings.find((o) => o.eco === eco);
    assert.deepEqual({ games: row("E60")?.games, analysed: row("E60")?.analysed, name: row("E60")?.name }, { games: 6, analysed: 6, name: BY_POSITION.name });
    // The pending game is the only one left under the platform's code.
    assert.deepEqual({ games: row("A04")?.games, analysed: row("A04")?.analysed, name: row("A04")?.name }, { games: 1, analysed: 0, name: PLATFORM.name });
    assert.equal(row("C50")?.games, 10);
  });

  it("the coach's candidate is the opening by position, and its examples are exactly that group", async () => {
    const { candidates } = await getWeaknessCandidates(ctx);
    const opening = candidates.find((c) => c.exampleFilter.eco !== undefined);
    assert.ok(opening, "an opening candidate");
    assert.equal(opening.exampleFilter.eco, "E60");
    assert.match(opening.label, /in the E60 \(King's Indian Defense: Fianchetto Variation\)/);
    assert.equal(opening.games, 6);
    assert.ok(!candidates.some((c) => c.exampleFilter.eco === "A04"), "no candidate under the platform's code");

    const examples = await findExampleMistakes(ctx, exampleArgs.parse({ filters: opening.exampleFilter, limit: 5 }));
    assert.equal(examples.matchingGames, 6);
    assert.equal(examples.matchingErrors, opening.errors);
    assert.deepEqual(new Set(examples.examples.map((e) => e.gameId)).size, 5);
    for (const e of examples.examples) {
      assert.ok(analysedIds.some((id) => String(id) === e.gameId));
      assert.deepEqual(e.opening, { eco: "E60", name: BY_POSITION.name });
    }
    // The platform's code no longer selects those games.
    const old = await findExampleMistakes(ctx, exampleArgs.parse({ filters: { eco: "A04" }, limit: 5 }));
    assert.deepEqual({ errors: old.matchingErrors, games: old.matchingGames }, { errors: 0, games: 0 });
  });

  it("the opening tools read the same opening: by family name, per code, and one game", async () => {
    const byName = async (name: string) => {
      const r = await getOpeningBreakdown(ctx, openingArgs.parse({ name, minGames: 1 }));
      assert.ok("matching" in r);
      return r;
    };
    const family = await byName("King's Indian");
    assert.equal(family.matching.games, 6);
    assert.deepEqual(family.openings.map((o) => o.eco), ["E60"]);
    // The pending game is still a Zukertort: it is the only one the old family finds.
    const zukertort = await byName("Zukertort");
    assert.equal(zukertort.matching.games, 1);

    const codes = await getOpeningBreakdown(ctx, openingArgs.parse({ minGames: 1 }));
    assert.deepEqual(codes.openings.map((o) => [o.eco, o.games]), [["C50", 10], ["E60", 6], ["A04", 1]]);

    const analysed = await getGameSummary(ctx, { gameId: String(analysedIds[0]) });
    assert.deepEqual(analysed.found && analysed.opening, { eco: "E60", name: BY_POSITION.name });
    const pending = await getGameSummary(ctx, { gameId: String(pendingId) });
    assert.deepEqual(pending.found && pending.opening, { eco: "A04", name: PLATFORM.name });
  });
});

describe("listRow (the games list)", () => {
  const _id = new Types.ObjectId();

  it("shows the opening by position and never carries features", () => {
    const row = listRow({ _id, sourceId: "x", opening: PLATFORM, features: { opening: BY_POSITION } });
    assert.deepEqual(row, { id: String(_id), sourceId: "x", opening: BY_POSITION });
  });

  it("keeps the platform's opening when the game has none by position", () => {
    assert.deepEqual(listRow({ _id, opening: PLATFORM }), { id: String(_id), opening: PLATFORM });
    assert.deepEqual(listRow({ _id, opening: PLATFORM, features: {} }), { id: String(_id), opening: PLATFORM });
    assert.deepEqual(listRow({ _id }), { id: String(_id) });
  });
});
