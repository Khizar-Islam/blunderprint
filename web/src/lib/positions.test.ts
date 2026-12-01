import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  FEW_GAMES,
  STATS_PLIES,
  bandOf,
  createPositionLoader,
  defaultBand,
  fenKey,
  panelRows,
  panelTarget,
  percents,
  shareText,
  type BandStats,
  type PositionAnswer,
} from "./positions";
import { buildTimeline } from "./timeline";

const START = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
const AFTER_E4 = "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1";

describe("bands", () => {
  test("the import's edges: 1200, 1600, 2000", () => {
    assert.deepEqual([0, 1199, 1200, 1599, 1600, 1999, 2000, 3200].map(bandOf), ["0-1199", "0-1199", "1200-1599", "1200-1599", "1600-1999", "1600-1999", "2000+", "2000+"]);
  });
  test("no rating: 1200–1599", () => {
    assert.deepEqual([undefined, null, Number.NaN].map(bandOf), ["1200-1599", "1200-1599", "1200-1599"]);
  });
  test("the default band is the rating of whoever is to move in that game", () => {
    const game = { color: "black" as const, playerRating: 2100, opponentRating: 1450 };
    assert.equal(defaultBand("black", game), "2000+", "the player's own move");
    assert.equal(defaultBand("white", game), "1200-1599", "the opponent's move");
    assert.equal(defaultBand("white", { color: "black", playerRating: 900 }), "1200-1599", "an opponent with no rating");
  });
});

describe("panelTarget: the position before the move on the board", () => {
  const t = buildTimeline("1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 4. Ba4 Nf6 5. O-O Be7 6. Re1 b5 7. Bb3 d6 8. c3 O-O 9. h3 Nb8 10. d4 *")!;
  test("the start position: White to move, no move yet", () => {
    assert.deepEqual(panelTarget(t, 0), { fen: START, mover: "white", played: null });
  });
  test("after ply k: the position before it, its mover, and the move", () => {
    assert.deepEqual(panelTarget(t, 1), { fen: START, mover: "white", played: { uci: "e2e4", san: "e4", moveNumber: 1 } });
    assert.deepEqual(panelTarget(t, 2), { fen: AFTER_E4, mover: "black", played: { uci: "e7e5", san: "e5", moveNumber: 1 } });
    const castle = panelTarget(t, 9)!;
    assert.deepEqual([castle.mover, castle.played], ["white", { uci: "e1g1", san: "O-O", moveNumber: 5 }]);
    assert.equal(castle.fen, t.fens[8]);
  });
  test("the statistics stop after 16 plies (8 moves each)", () => {
    assert.equal(STATS_PLIES, 16);
    assert.equal(panelTarget(t, 16)!.played!.san, "O-O");
    assert.equal(panelTarget(t, 17), null);
    assert.equal(panelTarget(t, 19), null);
  });
  test("a game shorter than that", () => {
    const short = buildTimeline("1. e4 e5 *")!;
    assert.equal(panelTarget(short, 2)!.played!.san, "e5");
    assert.equal(panelTarget(short, 3), null);
  });
});

describe("percents", () => {
  test("whole numbers that add up to 100", () => {
    assert.deepEqual(percents(1, 1, 1), [34, 33, 33]);
    assert.deepEqual(percents(605_657, 45_865, 684_548), [45, 4, 51]);
    assert.deepEqual(percents(2, 0, 1), [67, 0, 33]);
    assert.deepEqual(percents(0, 0, 7), [0, 0, 100]);
    assert.deepEqual(percents(0, 0, 0), [0, 0, 0]);
    for (let w = 0; w < 12; w++) for (let d = 0; d < 12; d++) for (let l = 1; l < 12; l++) assert.equal(percents(w, d, l).reduce((a, b) => a + b), 100, `${w} ${d} ${l}`);
  });
});

describe("panelRows", () => {
  const band = (moves: [string, number, number, number][], total?: number): BandStats => ({
    total: total ?? moves.reduce((n, m) => n + m[1] + m[2] + m[3], 0),
    moves: moves.map(([uci, w, d, l]) => ({ uci, w, d, l })),
  });

  test("SAN from the FEN and the UCI move; shares of all games here; the bar against the most played", () => {
    const { rows, total, playedUnlisted } = panelRows(AFTER_E4, band([["e7e5", 45, 4, 51], ["c7c5", 24, 2, 24], ["g8f6", 10, 0, 10]], 200), "c7c5", "e7e5");
    assert.equal(total, 200);
    assert.equal(playedUnlisted, false);
    assert.deepEqual(rows.map((r) => [r.san, r.games, r.share, r.barLength, r.results, r.played, r.best]), [
      ["e5", 100, 0.5, 1, [45, 4, 51], false, true],
      ["c5", 50, 0.25, 0.5, [48, 4, 48], true, false],
      ["Nf6", 20, 0.1, 0.2, [50, 0, 50], false, false],
    ]);
  });

  test("castling, a promotion, an en-passant capture and a check get their SAN", () => {
    const castle = "r1bqk1nr/pppp1ppp/2n5/2b1p3/2B1P3/5N2/PPPP1PPP/RNBQK2R w KQkq - 4 4";
    assert.deepEqual(panelRows(castle, band([["e1g1", 20, 0, 0], ["c4f7", 10, 0, 10]]), null, null).rows.map((r) => r.san), ["O-O", "Bxf7+"]);
    const promote = "8/4P1k1/8/8/8/8/6K1/8 w - - 0 1";
    assert.deepEqual(panelRows(promote, band([["e7e8q", 20, 0, 0], ["e7e8n", 10, 5, 5]]), null, null).rows.map((r) => r.san), ["e8=Q", "e8=N+"]);
    const enPassant = "rnbqkbnr/ppp2ppp/4p3/3pP3/8/8/PPPP1PPP/RNBQKBNR w KQkq d6 0 3";
    assert.deepEqual(panelRows(enPassant, band([["e5d6", 20, 0, 0]]), null, null).rows.map((r) => r.san), ["exd6"]);
  });

  test("a move with under 10 games of its own: few games, no percentages", () => {
    const { rows } = panelRows(AFTER_E4, band([["e7e5", 30, 0, 30], ["c7c5", FEW_GAMES - 1, 0, 0], ["e7e6", FEW_GAMES, 0, 0]]), null, null);
    assert.deepEqual(rows.map((r) => [r.san, r.few, r.results]), [["e5", false, [50, 0, 50]], ["c5", true, null], ["e6", false, [100, 0, 0]]]);
  });

  test("five rows, plus the move played when it is further down the list", () => {
    const eight = band([["e7e5", 80, 0, 0], ["c7c5", 70, 0, 0], ["e7e6", 60, 0, 0], ["c7c6", 50, 0, 0], ["d7d5", 40, 0, 0], ["d7d6", 30, 0, 0], ["g7g6", 20, 0, 0], ["b7b6", 12, 0, 0]]);
    assert.deepEqual(panelRows(AFTER_E4, eight, "c7c5", null).rows.map((r) => r.san), ["e5", "c5", "e6", "c6", "d5"]);
    const seventh = panelRows(AFTER_E4, eight, "g7g6", null);
    assert.deepEqual(seventh.rows.map((r) => r.san), ["e5", "c5", "e6", "c6", "d5", "g6"]);
    assert.equal(seventh.rows[5]!.played, true);
    assert.equal(seventh.playedUnlisted, false);
  });

  test("the move played isn't among the stored moves: said, not invented", () => {
    const r = panelRows(AFTER_E4, band([["e7e5", 30, 0, 30]], 75), "a7a5", null);
    assert.deepEqual(r.rows.map((x) => x.san), ["e5"]);
    assert.equal(r.playedUnlisted, true);
    assert.equal(panelRows(AFTER_E4, band([["e7e5", 30, 0, 30]]), null, null).playedUnlisted, false, "no move played (the start position)");
  });

  test("a stored move that can't be played there is left out", () => {
    assert.deepEqual(panelRows(START, band([["e2e4", 20, 0, 0], ["e7e5", 20, 0, 0]]), null, null).rows.map((r) => r.san), ["e4"]);
  });
});

test("shareText", () => {
  assert.deepEqual([0.469, 0.0351, 1, 0.0004, 0].map(shareText), ["46.9%", "3.5%", "100.0%", "<0.1%", "0.0%"]);
});

test("fenKey: the first four fields", () => {
  assert.equal(fenKey(`  ${AFTER_E4.replace(" 0 1", "  12 34")} `), "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq -");
});

describe("the loader", () => {
  const found = (fen: string): PositionAnswer => ({ available: true, found: true, fen, bands: {} });

  test("one request per position: shared while it flies, remembered afterwards", async () => {
    const asked: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const loader = createPositionLoader(async (fen) => {
      asked.push(fen);
      await gate;
      return found(fen);
    });
    assert.equal(loader.peek(START), null);
    const [a, b] = [loader.load(START), loader.load(START.replace(" 0 1", " 5 9"))];
    release();
    assert.deepEqual(await a, { kind: "answer", answer: found(START) });
    assert.equal(await b, await a);
    assert.deepEqual(await loader.load(START), await a);
    assert.deepEqual(loader.peek(START), await a);
    assert.deepEqual(asked, [START]);
    await loader.load(AFTER_E4);
    assert.deepEqual(asked, [START, AFTER_E4]);
  });

  test("not available, or a failure: shown quietly and asked again next time", async () => {
    let call = 0;
    const loader = createPositionLoader(async (fen) => {
      call++;
      if (call === 1) return { available: false };
      if (call === 2) throw new Error("no answer");
      return found(fen);
    });
    assert.deepEqual(await loader.load(START), { kind: "unavailable" });
    assert.equal(loader.peek(START), null);
    assert.deepEqual(await loader.load(START), { kind: "unavailable" });
    assert.equal((await loader.load(START)).kind, "answer");
    assert.equal(call, 3);
  });

  test("no answer in time: the request is aborted and the panel gives up on it", async () => {
    let aborted = false;
    const loader = createPositionLoader(
      (_fen, signal) =>
        new Promise<PositionAnswer>((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            aborted = true;
            reject(new Error("aborted"));
          });
        }),
      { timeoutMs: 20 },
    );
    assert.deepEqual(await loader.load(START), { kind: "unavailable" });
    assert.equal(aborted, true);
  });
});
