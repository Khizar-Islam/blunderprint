import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Chess } from "chess.js";
import { ROOT } from "./paths.js";
import { Replayer } from "./replay.js";
import { normalizeFen } from "../../../backend/src/chess/fen.js";

const START = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -";

// The slow, obviously right way: play the whole sequence from the start every time.
function slow(sequence: string) {
  const tokens = sequence.split(" ");
  const chess = new Chess();
  for (const t of tokens.slice(0, -1)) chess.move(t);
  const fen = normalizeFen(chess.fen());
  const m = chess.move(tokens.at(-1)!);
  return { fen, uci: m.from + m.to + (m.promotion ?? ""), san: m.san };
}

test("this package's chess.js is the backend's version (fen.ts runs on ours)", () => {
  const version = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, "node_modules/chess.js/package.json"), "utf8")).version;
  assert.equal(version(ROOT), version(path.join(ROOT, "../../backend")));
});

test("a sequence gives the position BEFORE its last move, and that move as UCI and SAN", () => {
  const r = new Replayer();
  assert.deepEqual(r.play("e4"), { fen: START, uci: "e2e4", san: "e4" });
  assert.deepEqual(r.play("e4 e5"), { fen: "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq -", uci: "e7e5", san: "e5" });
  assert.deepEqual(r.play("e4 e5 Nf3"), { fen: "rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq -", uci: "g1f3", san: "Nf3" });
});

test("two move orders that reach one position give one FEN", () => {
  const r = new Replayer();
  const a = r.play("Nf3 d5 g3 Nf6 Bg2");
  const b = r.play("g3 Nf6 Nf3 d5 Bg2");
  assert.ok(a && b);
  assert.equal(a.fen, b.fen);
  assert.equal(a.uci, "f1g2");
});

test("the en-passant square is kept only when the capture is legal, as in the app", () => {
  const r = new Replayer();
  // After 1. e4 no black pawn can take on e3: no en-passant square.
  assert.match(r.play("e4 e5")!.fen, / b KQkq -$/);
  // After 1. e4 a6 2. e5 d5 the e5 pawn can take on d6.
  assert.match(r.play("e4 a6 e5 d5 exd6")!.fen, / w KQkq d6$/);
  assert.equal(r.play("e4 a6 e5 d5 exd6")!.uci, "e5d6");
});

test("sorted, unsorted, with gaps: always the same answer as playing from the start", () => {
  const sequences = [
    "d4",
    "d4 Nf6",
    "d4 Nf6 c4",
    "d4 Nf6 c4 e6",
    "d4 d5",
    "e4",
    "e4 c5",
    "e4 c5 Nf3 d6 d4 cxd4 Nxd4 Nf6 Nc3 a6", // its parents were never fed in
    "e4 e5",
    "e4 e5 Nf3 Nc6 Bb5 a6 Ba4 Nf6 O-O Be7",
    "e4 e5 Nf3 Nc6 Bc4",
    "e4 e5 Nf3 Nc6 Bc4 Bc5 b4 Bxb4 c3 Ba5 d4 exd4 O-O dxc3 Qb3 Qf6",
  ];
  const sorted = new Replayer();
  for (const s of sequences) assert.deepEqual(sorted.play(s), slow(s), s);
  // Only the moves that differ from the sequence before were played: 36, not all 58.
  assert.equal(sequences.join(" ").split(" ").length, 58);
  assert.equal(sorted.movesPlayed, 36);
  const shuffled = new Replayer();
  for (const s of [...sequences].reverse()) assert.deepEqual(shuffled.play(s), slow(s), s);
  // The same sequence twice in a row.
  assert.deepEqual(shuffled.play("d4"), slow("d4"));
  assert.deepEqual(shuffled.play("d4"), slow("d4"));
});

// The replay uses chess.js's internal methods for speed (replay.ts); this is the check that
// they answer exactly as the public API does, on positions nobody picked by hand.
test("300 random games, every prefix in sorted order: the same as chess.js's public API", () => {
  let seed = 20261129;
  const random = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  const sequences = new Set<string>();
  for (let g = 0; g < 300; g++) {
    const chess = new Chess();
    const sans: string[] = [];
    for (let ply = 0; ply < 24 && !chess.isGameOver(); ply++) {
      const moves = chess.moves();
      // Captures and pawn moves a little more often, so en passant and promotions turn up.
      const pick = moves.filter((m) => m.includes("x") || m.includes("=")).concat(moves);
      sans.push(chess.move(pick[Math.floor(random() * pick.length)]!).san);
      sequences.add(sans.join(" "));
    }
  }
  const sorted = [...sequences].sort();
  assert.ok(sorted.length > 5000, `sequences: ${sorted.length}`);
  const r = new Replayer();
  let enPassantKept = 0;
  for (const s of sorted) {
    const got = r.play(s);
    assert.deepEqual(got, slow(s), s);
    if (!got!.fen.endsWith(" -")) enPassantKept++;
  }
  assert.equal(r.illegal, 0);
  assert.equal(r.movesPlayed, sorted.length, "sorted and prefix-closed: exactly one move per sequence");
  assert.ok(enPassantKept > 0, "some positions had a legal en-passant capture");
});

test("promotion is part of the UCI move", () => {
  const r = new Replayer();
  const s = "h4 g5 hxg5 h6 gxh6 Nf6 h7 Rg8 hxg8=Q";
  assert.deepEqual(r.play(s), slow(s));
  assert.equal(r.play(s)!.uci, "h7g8q");
});

test("a move that can't be played is refused and counted, and the board is still right afterwards", () => {
  const r = new Replayer();
  assert.equal(r.play("e4 e5 Ke3"), null, "illegal last move");
  assert.equal(r.play("e4 Qh4 Nf3"), null, "illegal move on the way");
  assert.equal(r.play("e4 e5 xx"), null, "not a move at all");
  assert.equal(r.illegal, 3);
  assert.deepEqual(r.play("e4 e5 Nf3 Nc6"), slow("e4 e5 Nf3 Nc6"));
  assert.deepEqual(r.play("d4"), slow("d4"));
});
