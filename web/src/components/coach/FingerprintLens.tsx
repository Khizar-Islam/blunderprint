"use client";

import type { CoachEvidence } from "@/lib/api";
import { useReveal } from "@/lib/useReveal";
import { TICK_COLOR } from "../patterns/geometry";
import { lensPlies, lensRows, rowTicks, tickBox } from "./lens";

// The "fingerprint lens" (the coach page's signature visual): the pattern's evidence games
// drawn as Blunderprint ribbons, one row per game, the evidence move ringed. It points the
// coach's claim straight back into the player's fingerprint: here is where it happens.
//
// On reveal the rows draw left to right (a CSS clip-path wipe on the whole SVG), then the rings
// fade in on the mistakes, one row after another (CSS transitions). Both are CSS, so the lens
// ends fully drawn even without animation frames. Hovering a row (or its board below) lights
// the pair. Rows link to that move in the game review. One SVG: at most 4 rows × ~200 ticks.

const W = 1000; // viewBox units across
const ROW_H = 8;
const GAP = 7;
const PAD = 4; // room above and below for the rings

export function FingerprintLens({
  evidence,
  hrefOf,
  active,
  onActive,
}: {
  evidence: CoachEvidence[];
  hrefOf: (e: { gameId: string; ply: number }) => string;
  active: number | null; // the lit evidence index (from a hovered board or row)
  onActive: (index: number | null) => void;
}) {
  // Revealed as soon as ANY of it is in view (threshold 0, was 0.6). An answer card grows after
  // its one scroll into view, which can leave the lens just under a higher threshold at the fold:
  // blank until the visitor scrolls (1 Dec 2026, 57% in view). With 0 it can't be stranded.
  const { ref, shown: drawn, reduced } = useReveal<SVGSVGElement>(0);
  const rows = lensRows(evidence);
  if (rows.length === 0) return null; // a report saved before the lens existed
  const plies = lensPlies(rows);
  const height = PAD * 2 + rows.length * ROW_H + (rows.length - 1) * GAP;

  return (
    <figure className="flex flex-col gap-1.5">
      <figcaption className="text-sm text-graphite">
        Where it happens in your games<span className="hidden sm:inline">: one row per game, with the move shown below ringed</span>.
      </figcaption>
      <svg
        ref={ref}
        viewBox={`0 0 ${W} ${height}`}
        preserveAspectRatio="none"
        className={`block h-auto w-full [animation-duration:700ms] ${drawn ? "anim-wipe" : "reveal-wait"}`}
        style={{ height: `${Math.max(28, rows.length * 15 + 6)}px` }}
        role="list"
        aria-label="The evidence games' move ribbons"
      >
        {rows.map((row, i) => {
          const y = PAD + i * (ROW_H + GAP);
          const ev = evidence.findIndex((e) => e.gameId === row.gameId && e.ply === row.ply);
          const lit = active === null || active === ev;
          const ring = tickBox(row.ply, plies, W);
          const kind = row.ribbon[row.ply - 1] === "x" ? "blunder" : row.ribbon[row.ply - 1] === "m" ? "mistake" : "inaccuracy";
          return (
            <a
              key={`${row.gameId}:${row.ply}`}
              href={hrefOf(row)}
              role="listitem"
              // Focus: Chrome draws an SVG link's outline as one squashed line across this stretched
              // SVG, so the ring is drawn by the row's band instead (an ink stroke, below).
              className="group/row focus-visible:outline-none"
              aria-label={`Game ${i + 1}: the ${kind} at ply ${row.ply}, open it in the game review`}
              onMouseEnter={() => onActive(ev)}
              onMouseLeave={() => onActive(null)}
              onFocus={() => onActive(ev)}
              onBlur={() => onActive(null)}
            >
              <g opacity={lit ? 1 : 0.35} style={{ transition: "opacity 150ms" }}>
                {/* The row's band: a faint ink wash on hover, a stronger one while pressed, and an ink
                    ring for keyboard focus. */}
                <rect
                  x={0}
                  y={y - 2}
                  width={W}
                  height={ROW_H + 4}
                  vectorEffect="non-scaling-stroke"
                  className="fill-transparent stroke-transparent transition-[fill] duration-150 [stroke-width:2] group-hover/row:fill-ink/10 group-focus-visible/row:stroke-ink group-active/row:fill-ink/20"
                />
                {rowTicks(row).map((t) => {
                  const box = tickBox(t.ply, plies, W);
                  return <rect key={t.ply} x={box.x} y={y} width={Math.max(box.w - 1.2, 1)} height={ROW_H} fill={t.color} />;
                })}
              </g>
              <rect
                x={ring.x - 5}
                y={y - 3}
                width={ring.w + 10}
                height={ROW_H + 6}
                rx={2}
                fill="none"
                stroke={TICK_COLOR[kind]}
                strokeWidth={active === ev ? 3 : 2}
                vectorEffect="non-scaling-stroke"
                style={{
                  opacity: drawn ? 1 : 0,
                  transition: reduced ? undefined : `opacity 300ms ${700 + i * 120}ms, stroke-width 150ms`,
                }}
              />
            </a>
          );
        })}
      </svg>
    </figure>
  );
}
