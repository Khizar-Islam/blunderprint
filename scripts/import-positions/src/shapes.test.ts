import { test } from "node:test";
import assert from "node:assert/strict";
import { byPosition, shapeA, shapeB, shapeC, type PrunedRow } from "./shapes.js";

const FEN = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -";
const OTHER = "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq -";
const row = (fen: string, band: number, total: number): PrunedRow => ({ fen, band, total, moves: [{ uci: "e2e4", san: "e4", w: 5, d: 1, l: 4 }, { uci: "d2d4", san: "d4", w: 3, d: 0, l: 2 }] });

test("shape A is CLAUDE.md §7: the key, and every field spelled out", () => {
  assert.deepEqual(shapeA(row(FEN, 1, 15)), {
    _id: `${FEN}|1200-1599`,
    fen: FEN,
    band: "1200-1599",
    total: 15,
    moves: [{ uci: "e2e4", san: "e4", w: 5, d: 1, l: 4 }, { uci: "d2d4", san: "d4", w: 3, d: 0, l: 2 }],
  });
});

test("shape B keeps the same key and stores nothing twice: no fen, band or san, moves as [uci, w, d, l]", () => {
  assert.deepEqual(shapeB(row(FEN, 3, 15)), { _id: `${FEN}|2000+`, total: 15, moves: [["e2e4", 5, 1, 4], ["d2d4", 3, 0, 2]] });
});

test("shape C is one document per position, holding only the bands that survived", () => {
  const groups = [...byPosition([row(FEN, 0, 15), row(FEN, 2, 30), row(OTHER, 1, 20)])];
  assert.deepEqual(groups.map((g) => g.length), [2, 1]);
  assert.deepEqual(shapeC(groups[0]!), {
    _id: FEN,
    bands: { "0-1199": { total: 15, moves: [["e2e4", 5, 1, 4], ["d2d4", 3, 0, 2]] }, "1600-1999": { total: 30, moves: [["e2e4", 5, 1, 4], ["d2d4", 3, 0, 2]] } },
  });
  assert.deepEqual(Object.keys(shapeC(groups[1]!).bands), ["1200-1599"]);
  assert.deepEqual([...byPosition([])], []);
});
