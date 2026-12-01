"use client";

import { useReducedMotion } from "motion/react";
import type { CSSProperties } from "react";
import { Chessboard } from "react-chessboard";
import type { MoveClass } from "@/lib/api";
import { isError } from "./classes";

// A view-only board (react-chessboard, MIT; its default pieces are Colin M.L. Burnett's set,
// used under the BSD licence: THIRD_PARTY_NOTICES.md at the repo root). Stone squares from our palette, not Chess.com's
// green or Lichess's brown, and coordinates in our palette too (react-chessboard's default
// labels are Lichess-style browns, #B58863 / #F0D9B5): graphite on the light squares and ink on
// the dark ones, in Geist Mono. Dark labels on both because the dark stone (#8C8675) is a
// mid-tone: bone on it is only ~2.8:1 contrast, ink ~4.5:1. The last move's two squares are tinted: in its classification colour
// when it was an inaccuracy/mistake/blunder, otherwise a faint ink tint.
//
// View-only, so its insides are `inert`: with dragging off, react-chessboard (through dnd-kit)
// still makes every piece a focusable "draggable" button (tabindex 0), which put 32 dead tab
// stops on each board (160+ on the coach page). Inert takes them out of the tab order and the
// accessibility tree; the board is one image with a label saying which position it shows.
//
// The same inner wrapper is its own compositing layer (will-change: transform). On Windows,
// Chrome draws text with subpixel (ClearType) smoothing, which puts blue and orange fringes on
// each glyph; on the 11 px, semi-transparent coordinates over the light stone the fringes
// outweighed the grey, so letters like b and h read blue. Text in a layer without an opaque
// background is drawn with greyscale smoothing instead. The colours themselves were always
// ours (NOTATION_ON_LIGHT / NOTATION_ON_DARK).

export interface BoardArrow {
  from: string;
  to: string;
  color: string; // hex: react-chessboard draws arrows as SVG attributes, where var() doesn't work
}

// Inline CSS (not SVG attributes), so the palette's CSS variables work here.
const NOTATION_ON_LIGHT = { color: "color-mix(in oklab, var(--color-graphite) 75%, transparent)" };
const NOTATION_ON_DARK = { color: "var(--color-ink)" }; // full ink: 4.7:1 on the dark square (85 % was 3.8)
const NOTATION_TEXT = { fontFamily: "var(--font-mono)", fontSize: "11px", userSelect: "none" as const };

const tint = (cls: MoveClass | undefined) =>
  isError(cls)
    ? `color-mix(in oklab, var(--color-${cls}) 55%, transparent)`
    : "color-mix(in oklab, var(--color-ink) 14%, transparent)";

export function Board({
  fen,
  orientation,
  lastMove,
  arrows = [],
  id = "review-board",
  animationMs = 180,
  showCoordinates = true,
  tints,
  label,
}: {
  fen: string;
  orientation: "white" | "black";
  lastMove?: { from: string; to: string; cls?: MoveClass };
  arrows?: BoardArrow[];
  // Unique per board on the page (the coach page shows several).
  id?: string;
  // How long a piece takes to slide between positions.
  animationMs?: number;
  // Off on the coach's small evidence boards, where they'd crowd the squares.
  showCoordinates?: boolean;
  // Extra square backgrounds (a CSS colour each), under the pieces: the coach's evidence boards
  // tint the end square of a one-square move. A square whose colour changes fades to it.
  tints?: Record<string, string>;
  // What a screen reader hears for the board, e.g. "Position after 18. Nxe5".
  label: string;
}) {
  // Pieces slide between positions, except for visitors who asked for less motion.
  const reduced = useReducedMotion();
  const squareStyles: Record<string, CSSProperties> = lastMove
    ? { [lastMove.from]: { background: tint(lastMove.cls) }, [lastMove.to]: { background: tint(lastMove.cls) } }
    : {};
  for (const [square, background] of Object.entries(tints ?? {})) squareStyles[square] = { background, transition: reduced ? "none" : "background-color 300ms ease-out" };

  return (
    <div className="aspect-square w-full overflow-hidden rounded-sm" role="img" aria-label={label}>
      <div inert className="h-full w-full will-change-transform">
        <Chessboard
          options={{
            id,
            position: fen,
            boardOrientation: orientation,
            allowDragging: false,
            allowDrawingArrows: false,
            showAnimations: !reduced,
            animationDurationInMs: animationMs,
            lightSquareStyle: { backgroundColor: "var(--color-square-light)" },
            darkSquareStyle: { backgroundColor: "var(--color-square-dark)" },
            showNotation: showCoordinates,
            lightSquareNotationStyle: NOTATION_ON_LIGHT,
            darkSquareNotationStyle: NOTATION_ON_DARK,
            alphaNotationStyle: { ...NOTATION_TEXT, position: "absolute", bottom: 1, right: 3 },
            numericNotationStyle: { ...NOTATION_TEXT, position: "absolute", top: 1, left: 3 },
            squareStyles,
            arrows: arrows.map((a) => ({ startSquare: a.from, endSquare: a.to, color: a.color })),
          }}
        />
      </div>
    </div>
  );
}
