import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { ADJACENT_TINT_PCT, ADJACENT_TIP_PAST, arrowOf, boardXY, EVIDENCE_ARROW, isAdjacentMove, MINI_ARROW, type ArrowShape, type Side } from "./boardArrow";

// The arrow a board drew before the adjacent-square rule existed (MiniBoard's arrowOf and the
// evidence board's own copy, 1 Dec 2026), kept here word for word: a long move must still come
// out exactly like this.
function oldArrow(uci: string, side: Side, { inset, headLen, headHalf }: ArrowShape) {
  const a = boardXY(uci.slice(0, 2), side);
  const b = boardXY(uci.slice(2, 4), side);
  const A = { x: a.x + 0.5, y: a.y + 0.5 };
  const B = { x: b.x + 0.5, y: b.y + 0.5 };
  const len = Math.hypot(B.x - A.x, B.y - A.y) || 1;
  const ux = (B.x - A.x) / len;
  const uy = (B.y - A.y) / len;
  const tip = { x: B.x - ux * inset, y: B.y - uy * inset };
  const base = { x: tip.x - ux * headLen, y: tip.y - uy * headLen };
  const s = { x: -uy * headHalf, y: ux * headHalf };
  return { A, base, head: `${tip.x},${tip.y} ${base.x + s.x},${base.y + s.y} ${base.x - s.x},${base.y - s.y}` };
}

const points = (head: string) => head.split(" ").map((p) => p.split(",").map(Number) as [number, number]);

describe("isAdjacentMove", () => {
  test("a king one square away, in all eight directions", () => {
    for (const to of ["e3", "e2", "f2", "g2", "g3", "g4", "f4", "e4"]) assert.equal(isAdjacentMove(`f3${to}`), true, `f3${to}`);
  });
  test("a pawn one square forward, and a pawn capture", () => {
    assert.equal(isAdjacentMove("e2e3"), true);
    assert.equal(isAdjacentMove("d7d6"), true);
    assert.equal(isAdjacentMove("e4d5"), true);
    assert.equal(isAdjacentMove("a7a8q"), true, "a promotion's fifth letter is ignored");
  });
  test("a knight move is not adjacent", () => {
    for (const uci of ["f3d4", "g1f3", "b8c6", "f3e5", "f3h2"]) assert.equal(isAdjacentMove(uci), false, uci);
  });
  test("longer moves, castling and unreadable moves are not adjacent", () => {
    for (const uci of ["e2e4", "f1c4", "a1a8", "e1g1", "d1h5"]) assert.equal(isAdjacentMove(uci), false, uci);
    for (const uci of [null, undefined, "", "e2", "z9z8", "f3f3"]) assert.equal(isAdjacentMove(uci), false, String(uci));
  });
});

describe("arrowOf: a long move is drawn exactly as before", () => {
  const LONG = ["f3d4", "g1f3", "f1c4", "e2e4", "a1a8", "d1h5", "e1g1", "h7h5", "b8c6", "c5f8"];
  for (const [name, shape] of [
    ["the small board and the dive", MINI_ARROW],
    ["the coach's evidence boards", EVIDENCE_ARROW],
  ] as const) {
    test(name, () => {
      for (const uci of LONG) {
        for (const side of ["white", "black"] as const) {
          const now = arrowOf(uci, side, shape);
          assert.equal(now.adjacent, false);
          assert.deepEqual({ A: now.A, base: now.base, head: now.head }, oldArrow(uci, side, shape), `${uci} as ${side}`);
        }
      }
    });
  }
  test("the default shape is the small board's", () => {
    assert.deepEqual(arrowOf("f3d4", "white"), arrowOf("f3d4", "white", MINI_ARROW));
  });
});

describe("arrowOf: a one-square move", () => {
  const eps = 1e-9;
  const ADJACENT = ["f3e3", "f3e2", "f3f2", "f3g2", "f3g3", "f3g4", "f3f4", "f3e4", "e2e3", "d7d6", "e4d5", "a2b1", "h8h7"];

  test("starts on the edge of its own square that faces the end square", () => {
    // Ke3 from f3 as White: f3 is column 5, row 5; the shared edge is x = 5, its middle y = 5.5.
    const straight = arrowOf("f3e3", "white");
    assert.deepEqual(straight.A, { x: 5, y: 5.5 });
    // Ke2 from f3: the shared corner.
    const diagonal = arrowOf("f3e2", "white");
    assert.deepEqual(diagonal.A, { x: 5, y: 6 });
    // From Black's side the board is turned: f3 is column 2, row 2.
    assert.deepEqual(arrowOf("f3e3", "black").A, { x: 3, y: 2.5 });
    assert.equal(straight.adjacent, true);
    assert.deepEqual(straight.to, boardXY("e3", "white"));
  });

  test("its whole head lies inside the end square, clear of the start square", () => {
    for (const shape of [MINI_ARROW, EVIDENCE_ARROW]) {
      for (const uci of ADJACENT) {
        for (const side of ["white", "black"] as const) {
          const g = arrowOf(uci, side, shape);
          const from = boardXY(uci.slice(0, 2), side);
          for (const [x, y] of points(g.head)) {
            assert.ok(x >= g.to.x - eps && x <= g.to.x + 1 + eps && y >= g.to.y - eps && y <= g.to.y + 1 + eps, `${uci} as ${side}: head point ${x},${y} is outside the end square`);
            const inStart = x > from.x + eps && x < from.x + 1 - eps && y > from.y + eps && y < from.y + 1 - eps;
            assert.equal(inStart, false, `${uci} as ${side}: head point ${x},${y} is on the moving piece's square`);
          }
          // The shaft runs from the edge to the head's base and has a length to draw.
          const shaft = Math.hypot(g.base.x - g.A.x, g.base.y - g.A.y);
          assert.ok(shaft >= 0.15, `${uci} as ${side}: shaft ${shaft}`);
          // The base is inside the end square too (the shaft doesn't reach back under the piece).
          assert.ok(g.base.x >= g.to.x - eps && g.base.x <= g.to.x + 1 + eps && g.base.y >= g.to.y - eps && g.base.y <= g.to.y + 1 + eps);
        }
      }
    }
  });

  test("the tip is a little past the end square's centre, along the move", () => {
    const g = arrowOf("f3e3", "white");
    const [tip] = points(g.head);
    assert.ok(Math.abs(tip![0] - (4.5 - ADJACENT_TIP_PAST)) < eps);
    assert.ok(Math.abs(tip![1] - 5.5) < eps);
  });

  test("Ke3 and Ke2 from f3 (the dive of 1 Dec 2026): the two heads don't touch", () => {
    const played = points(arrowOf("f3e3", "white").head);
    const better = points(arrowOf("f3e2", "white").head);
    // Each head is inside its own end square (above), and the squares are different.
    assert.ok(Math.max(...played.map((p) => p[1])) <= 6 + eps); // e3: rows 5–6
    assert.ok(Math.min(...better.map((p) => p[1])) >= 6 - eps); // e2: rows 6–7
  });
});

describe("the tint of a one-square move's end square", () => {
  // WCAG relative luminance and contrast, on the tint blended over each stone square. The
  // pieces (public/pieces/) are drawn with a black outline in both colours, so black against the
  // tinted square is what must stay visible: at least 3:1, the WCAG figure for graphics.
  const rgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  const lum = (c: number[]) => {
    const [r, g, b] = c.map((v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const over = (top: string, under: string, pct: number) => rgb(top).map((v, i) => (v * pct + rgb(under)[i]! * (100 - pct)) / 100);
  const contrast = (a: number[], b: number[]) => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05);

  test("a piece's black outline keeps at least 3:1 on a tinted square", () => {
    for (const tint of ["#d9772b", "#3e7c74"]) {
      for (const square of ["#d8d2c4", "#8c8675"]) {
        const c = contrast(over(tint, square, ADJACENT_TINT_PCT), [0, 0, 0]);
        assert.ok(c >= 3, `${tint} over ${square}: ${c.toFixed(2)}:1`);
      }
    }
  });
  test("the tint is low: under half the colour", () => {
    assert.ok(ADJACENT_TINT_PCT > 0 && ADJACENT_TINT_PCT < 50);
  });
});
