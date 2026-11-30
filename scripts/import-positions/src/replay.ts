import { Chess } from "chess.js";
import { normalizedFenOf } from "../../../backend/src/chess/fen.js";

// From a move sequence to a position. DuckDB counted by the text of the moves ("e4 e5 Nf3");
// here each distinct sequence is played once with chess.js to get
// - the position BEFORE its last move, normalized exactly as the app normalizes its own games
//   (backend/src/chess/fen.ts, the same function, imported, not copied), and
// - that last move as UCI ("g1f3") and as SAN.
// Two move orders that reach the same position get the same FEN, and their counts are added
// up afterwards.
//
// The sequences are fed in sorted order, so each one shares most of its moves with the one
// before it: the board is only taken back to where they differ, and usually ONE move is
// played per sequence (not up to 16). It is a depth-first walk of the tree of openings.

export interface Replayed {
  // Normalized FEN of the position the move was played in.
  fen: string;
  uci: string;
  san: string;
}

// fen.ts takes backend's copy of chess.js's Chess class and this package has its own copy of
// the same version (replay.test.ts checks the versions match). TypeScript treats two copies of
// a class with private fields as different types, hence this one cast.
const fenOf = (chess: Chess) => normalizedFenOf(chess as unknown as Parameters<typeof normalizedFenOf>[0]);

// chess.js's public move() builds a full Move object every time (the SAN again, and the FEN
// before and after), which is what the app wants and far more than a replay of 9 million
// sequences per shard needs: measured 143 µs a move, against 28 µs for the three internal
// methods move() itself is made of (200,000 real sequences, identical results; the first full
// shard took 30 minutes the public way). They are private, so:
// - chess.js is pinned to an exact version in package.json;
// - the constructor checks they exist, and replay.test.ts compares every answer with the
//   public API, on hand-picked lines and on random games.
interface InternalMove {
  from: number;
  to: number;
  promotion?: string;
}
interface Internals {
  // The legal move a SAN string means in the current position, or null. strict: exact SAN only.
  _moveFromSan(san: string, strict: boolean): InternalMove | null;
  _makeMove(move: InternalMove): void;
  _undoMove(): InternalMove | null;
}
// A square in chess.js's internal numbering (0x88: a8 = 0, h1 = 119) as "e4".
const square = (sq: number) => "abcdefgh"[sq & 15]! + (8 - (sq >> 4));

export class Replayer {
  private readonly chess = new Chess();
  private readonly fast = this.chess as unknown as Internals;
  // The moves played on the board right now.
  private readonly stack: string[] = [];
  // fens[d] = the position after the first d moves of the stack, worked out only when asked.
  private fens: (string | undefined)[] = [];
  // Sequences that chess.js refused (an illegal or unreadable move).
  illegal = 0;
  // Moves made on the board: the cost of the replay.
  movesPlayed = 0;

  constructor() {
    for (const name of ["_moveFromSan", "_makeMove", "_undoMove"] as const) {
      if (typeof this.fast[name] !== "function") throw new Error(`chess.js has no ${name}: its internals changed, see the comment in replay.ts`);
    }
  }

  // The position before the sequence's last move, and that move. null when the sequence
  // can't be played.
  play(path: string): Replayed | null {
    const tokens = path.split(" ");
    const parent = tokens.length - 1;
    let common = 0;
    while (common < parent && common < this.stack.length && this.stack[common] === tokens[common]) common++;
    this.backTo(common);
    for (let i = common; i < parent; i++) {
      if (!this.push(tokens[i]!)) {
        this.illegal++;
        return null;
      }
    }
    const fen = (this.fens[parent] ??= fenOf(this.chess));
    const move = this.push(tokens[parent]!);
    if (!move) {
      this.illegal++;
      return null;
    }
    // The SAN is the text that was fed in: Lichess writes exactly chess.js's SAN (checked on all
    // 9,034,102 sequences of the first shard, with the public move()), and strict matching
    // below accepts nothing else.
    return { fen, uci: square(move.from) + square(move.to) + (move.promotion ?? ""), san: tokens[parent]! };
  }

  private backTo(depth: number): void {
    while (this.stack.length > depth) {
      this.fast._undoMove();
      this.stack.pop();
    }
    if (this.fens.length > depth + 1) this.fens = this.fens.slice(0, depth + 1);
  }

  private push(san: string): InternalMove | null {
    const move = this.fast._moveFromSan(san, true);
    if (!move) return null;
    this.fast._makeMove(move);
    this.movesPlayed++;
    this.stack.push(san);
    return move;
  }
}
