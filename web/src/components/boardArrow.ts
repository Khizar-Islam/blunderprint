// The geometry of a move's arrow on a view-only board, in board units (0–8). No React here, so
// it can be tested: the small board (MiniBoard), the landing's dive and the coach's evidence
// boards all draw their played / better arrows from this one rule.
//
// A LONG move (a knight, a bishop, two squares or more): the shaft runs from the centre of the
// start square, and the head stops a little short of the centre of the end square.
//
// A move to an ADJACENT square (one square away in any direction: a king step, a pawn push or
// capture) has no room for that: the arrow would be half a square long, start under the moving
// piece and put its head on it. So (1 Dec 2026, when the demo's dive landed on Ke3 with Ke2
// better, both from f3):
// - the arrow starts at the EDGE of the start square that faces the end square (its corner for a
//   diagonal step) and its head lies wholly inside the end square, clear of the moving piece;
// - the end square is tinted in the arrow's colour (`adjacent: true` tells the board to do it),
//   so the move still reads when the arrow is this small.

export type Side = "white" | "black";

// A square's column and row (0–7 from the top left) as `side` sees the board.
export function boardXY(square: string, side: Side): { x: number; y: number } {
  const file = square.charCodeAt(0) - 97;
  const rank = Number(square[1]) - 1;
  return side === "white" ? { x: file, y: 7 - rank } : { x: 7 - file, y: rank };
}

const UCI = /^[a-h][1-8][a-h][1-8]/;

// True when a UCI move ends on a square next to the one it started on (orthogonal or diagonal).
// A knight move is not adjacent; nor is a move that can't be read.
export function isAdjacentMove(uci: string | null | undefined): boolean {
  if (!uci || !UCI.test(uci)) return false;
  const dx = Math.abs(uci.charCodeAt(2) - uci.charCodeAt(0));
  const dy = Math.abs(Number(uci[3]) - Number(uci[1]));
  return Math.max(dx, dy) === 1;
}

// How a board draws its head: how far short of the end square's centre the tip stops, the
// head's length, and half its width.
export interface ArrowShape {
  inset: number;
  headLen: number;
  headHalf: number;
}
export const MINI_ARROW: ArrowShape = { inset: 0.16, headLen: 0.46, headHalf: 0.27 }; // MiniBoard, the dive
export const EVIDENCE_ARROW: ArrowShape = { inset: 0.18, headLen: 0.42, headHalf: 0.24 }; // the coach's evidence boards

// On an adjacent move the tip goes this far PAST the end square's centre, so the whole head
// (0.42–0.46 long) is inside that square: its base is then 0.16–0.2 in from the shared edge.
export const ADJACENT_TIP_PAST = 0.12;

// The tint of an adjacent move's end square: this share of the arrow's colour over the square.
// Low enough that the squares stay stone and a piece's black outline keeps its contrast
// (boardArrow.test.ts: at least 3:1 on both squares, in both colours).
export const ADJACENT_TINT_PCT = 45;

export interface ArrowGeometry {
  A: { x: number; y: number }; // where the shaft starts
  base: { x: number; y: number }; // where the shaft ends and the head begins
  head: string; // the head's three points, for <polygon points>
  to: { x: number; y: number }; // the end square's column and row
  adjacent: boolean;
}

export function arrowOf(uci: string, side: Side, shape: ArrowShape = MINI_ARROW): ArrowGeometry {
  const a = boardXY(uci.slice(0, 2), side);
  const b = boardXY(uci.slice(2, 4), side);
  const adjacent = isAdjacentMove(uci);
  // Adjacent: half a square toward the end square on each axis it moves on, which is the middle
  // of the shared edge for a straight step and the shared corner for a diagonal one.
  const A = adjacent ? { x: a.x + 0.5 + (b.x - a.x) * 0.5, y: a.y + 0.5 + (b.y - a.y) * 0.5 } : { x: a.x + 0.5, y: a.y + 0.5 };
  const B = { x: b.x + 0.5, y: b.y + 0.5 };
  const len = Math.hypot(B.x - A.x, B.y - A.y) || 1;
  const ux = (B.x - A.x) / len;
  const uy = (B.y - A.y) / len;
  const stop = adjacent ? -ADJACENT_TIP_PAST : shape.inset;
  const tip = { x: B.x - ux * stop, y: B.y - uy * stop };
  const base = { x: tip.x - ux * shape.headLen, y: tip.y - uy * shape.headLen };
  const s = { x: -uy * shape.headHalf, y: ux * shape.headHalf };
  return { A, base, head: `${tip.x},${tip.y} ${base.x + s.x},${base.y + s.y} ${base.x - s.x},${base.y - s.y}`, to: b, adjacent };
}
