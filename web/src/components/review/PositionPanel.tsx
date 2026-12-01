"use client";

import { useEffect, useState } from "react";
import { fetchPositionStats, type GameDetail, type MoveClass, type Platform } from "@/lib/api";
import {
  BANDS,
  BAND_CHIP,
  BAND_TEXT,
  LOOKUP_WAIT_MS,
  createPositionLoader,
  defaultBand,
  panelRows,
  shareText,
  type Band,
  type PanelData,
  type PanelRow,
  type PanelTarget,
} from "@/lib/positions";
import { useIndicator } from "@/lib/useIndicator";
import { GLYPH, TEXT } from "./classes";

// "What players rated 1200–1599 play here" (Stage 4 chunk F): for the position BEFORE the move
// on the board, the moves other players of a rating band chose there, how often, and how those
// games went for the side to move. From 15.2 million Lichess games; first 8 moves only.
//
// - It never holds the page up: it asks on its own, after the game is on screen, waits until a
//   move has stayed on the board for a moment, and when the API says "not available", fails or
//   is slow it says so in one quiet line.
// - Its height never changes (every state is drawn inside the same box), so the move list
//   under it never moves.
// - The band follows the side to move: the rating, in this game, of the player whose move it
//   is. A chip the visitor picks stays picked for the rest of the game.
// - Rows keep their identity (the move), so on a move or band change a row that stays glides
//   to its new place and its bar to its new length: transforms only, no layout.

// One loader for the page's life: a position seen once is not asked for again.
const loader = createPositionLoader(fetchPositionStats);

const ROW_PX = 28;
const MAX_ROWS = 6; // TOP_ROWS + the move played

type Props = {
  // null: past the first 8 moves, where there are no statistics.
  target: PanelTarget | null;
  game: Pick<GameDetail, "color" | "playerRating" | "opponentRating">;
  platform: Platform;
  // The move played here, as the engine judged it, and the engine's own choice (when known).
  playedClass?: MoveClass;
  bestUci?: string | null;
};

// What is known about the target position. A state belongs to the FEN it was loaded for, so a
// stale answer is never shown under another move.
function usePanelData(fen: string | null): PanelData | null {
  const [loaded, setLoaded] = useState<{ fen: string; data: PanelData } | null>(null);
  const known = fen ? loader.peek(fen) : null;
  useEffect(() => {
    if (!fen || loader.peek(fen)) return;
    let current = true;
    // Asked only once the move has stayed on the board for a moment.
    const timer = setTimeout(() => {
      void loader.load(fen).then((data) => {
        if (current) setLoaded({ fen, data });
      });
    }, LOOKUP_WAIT_MS);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [fen]);
  if (!fen) return null;
  if (known) return known;
  return loaded?.fen === fen ? loaded.data : { kind: "loading" };
}

export function PositionPanel({ target, game, platform, playedClass, bestUci }: Props) {
  const [picked, setPicked] = useState<Band | null>(null);
  const data = usePanelData(target?.fen ?? null);
  const band = picked ?? defaultBand(target?.mover ?? game.color, game);

  const stats = data?.kind === "answer" && data.answer.found ? data.answer.bands[band] : undefined;
  const view = target && stats ? panelRows(target.fen, stats, target.played?.uci ?? null, bestUci ?? null) : null;
  const moverName = target?.mover === "black" ? "Black" : "White";

  // What the box says when it has no rows.
  let message: string | null = null;
  if (!target) message = "Past the first 8 moves, games differ too much to compare.";
  else if (data?.kind === "unavailable") message = "Statistics from other players' games aren't available right now.";
  else if (data?.kind === "loading") message = "Looking up this position…";
  else if (data?.kind === "answer" && !data.answer.found) message = "Fewer than 20 games in our sample reached this position.";
  else if (!view) message = `Fewer than 20 games by players rated ${BAND_TEXT[band]} reached this position.`;

  return (
    <section aria-labelledby="position-panel-title" className="flex flex-col gap-2 border-t border-ink/15 pt-4" data-position-panel={data?.kind ?? "past"}>
      <h2 id="position-panel-title" className="min-h-14 font-display text-xl text-ink sm:min-h-7">
        What players rated {BAND_TEXT[band]} play here
      </h2>
      <p className="min-h-5 font-mono text-xs text-graphite/80">
        {target &&
          (target.played ? (
            <>
              Before {target.played.moveNumber}
              {target.mover === "white" ? "." : "…"} {target.played.san} · {moverName} to move
            </>
          ) : (
            <>The starting position · {moverName} to move</>
          ))}
      </p>
      <BandChips band={band} onPick={setPicked} disabled={!target} />

      {/* Always the same height: a header line and six row slots. */}
      <div className="relative" style={{ height: 20 + MAX_ROWS * ROW_PX }}>
        {view ? (
          <>
            <p className="grid h-5 grid-cols-[3.75rem_3.25rem_minmax(0,1fr)_5.75rem] items-center gap-x-2 border-l-2 border-transparent pl-2 font-mono text-xs text-graphite/70" aria-hidden="true">
              <span>move</span>
              <span className="text-right">played</span>
              <span />
              <span className="text-right">won·drew·lost</span>
            </p>
            <ol className="relative" style={{ height: MAX_ROWS * ROW_PX }} data-position-rows aria-label={`Moves played here by players rated ${BAND_TEXT[band]}, most played first`}>
              {view.rows.map((row, i) => (
                <Row key={row.uci} row={row} index={i} moverName={moverName} playedClass={row.played ? playedClass : undefined} />
              ))}
              {view.playedUnlisted && target?.played && (
                <li
                  key="unlisted"
                  className="anim-fade absolute inset-x-0 top-0 flex h-7 items-center gap-2 border-l-2 border-ink pl-2 font-mono text-sm motion-reduce:animate-none"
                  style={{ transform: `translateY(${view.rows.length * ROW_PX}px)` }}
                >
                  <span className={playedClass ? (TEXT[playedClass] ?? "") : ""}>
                    {target.played.san}
                    {playedClass ? GLYPH[playedClass] : ""}
                  </span>
                  <span className="font-sans text-xs text-graphite/80">the move played: not among the 8 most played here</span>
                </li>
              )}
            </ol>
          </>
        ) : (
          message && (
            // The loading line waits 300 ms before it shows: most answers are there sooner.
            <p
              key={message}
              className={`pt-5 text-sm text-graphite ${data?.kind === "loading" ? "anim-fade [animation-delay:300ms] motion-reduce:animate-none" : ""}`}
              role="status"
            >
              {message}
            </p>
          )
        )}
      </div>

      <p className="min-h-10 text-sm text-graphite sm:min-h-5">
        {/* The key to the bars, only shown while there are bars; it keeps its space, so the box never changes height. */}
        <span aria-hidden="true" className={view ? "" : "invisible"}>
          <span className="text-ink">■</span> won <span className="text-square-dark">■</span> drew <span className="text-ink/25">■</span> lost, for {target ? moverName : "the side to move"}.{" "}
        </span>
        From 15.2 million Lichess games · the first 8 moves of a game.
        {platform === "chesscom" && <> Approximate: Chess.com and Lichess ratings aren&apos;t the same scale.</>}
      </p>
    </section>
  );
}

function Row({ row, index, moverName, playedClass }: { row: PanelRow; index: number; moverName: string; playedClass?: MoveClass }) {
  const [w, d, l] = row.results ?? [0, 0, 0];
  const spoken =
    `${row.san}${row.played ? ", the move played" : ""}${row.best ? ", the engine's choice" : ""}: ${shareText(row.share)} of games, ` +
    (row.results ? `${moverName} won ${w}%, drew ${d}%, lost ${l}%` : "too few games to say how they went");
  return (
    <li
      className={`absolute inset-x-0 top-0 grid h-7 grid-cols-[3.75rem_3.25rem_minmax(0,1fr)_5.75rem] items-center gap-x-2 font-mono text-sm transition-transform duration-[240ms] ease-out motion-reduce:transition-none ${
        row.played ? "border-l-2 border-ink pl-2" : "border-l-2 border-transparent pl-2"
      } ${row.few ? "text-graphite/70" : "text-ink"}`}
      style={{ transform: `translateY(${index * ROW_PX}px)` }}
      data-move={row.uci}
    >
      <span className="sr-only">{spoken}</span>
      <span aria-hidden="true" className="flex items-center gap-1 whitespace-nowrap">
        <span className={playedClass ? (TEXT[playedClass] ?? "") : ""}>
          {row.san}
          {playedClass ? GLYPH[playedClass] : ""}
        </span>
        {/* The engine's choice: one teal tick, the colour it has everywhere on this page. */}
        {row.best && <span className="inline-block h-2 w-2 shrink-0 bg-best" title="The engine's choice" />}
      </span>
      <span aria-hidden="true" className="text-right text-xs tabular-nums">
        {shareText(row.share)}
      </span>
      {/* The bar's length is how often the move is played (against the most played one); its
          three parts are how those games went. Lengths are transforms, so nothing is laid out
          again when they change. */}
      <span aria-hidden="true" className="relative block h-2.5 overflow-hidden">
        <span className="absolute inset-0 origin-left transition-transform duration-[240ms] ease-out motion-reduce:transition-none" style={{ transform: `scaleX(${Math.max(row.barLength, 0.02)})` }}>
          {row.results ? (
            <>
              <span className="absolute inset-0 bg-ink/25" />
              <span className="absolute inset-0 origin-left bg-square-dark transition-transform duration-[240ms] ease-out motion-reduce:transition-none" style={{ transform: `scaleX(${(w + d) / 100})` }} />
              <span className="absolute inset-0 origin-left bg-ink transition-transform duration-[240ms] ease-out motion-reduce:transition-none" style={{ transform: `scaleX(${w / 100})` }} />
            </>
          ) : (
            <span className="absolute inset-0 bg-ink/10" />
          )}
        </span>
      </span>
      <span aria-hidden="true" className="text-right text-xs whitespace-nowrap tabular-nums">
        {row.results ? `${w} · ${d} · ${l}` : "few games"}
      </span>
    </li>
  );
}

// The four bands as a radio group, with the sliding pill of the dashboard's filter chips.
// Taller on a phone (44 px) than the filters: these are tapped while reading a board.
function BandChips({ band, onPick, disabled }: { band: Band; onPick: (band: Band) => void; disabled: boolean }) {
  const { container, pill } = useIndicator<HTMLDivElement, HTMLSpanElement>(BANDS.indexOf(band));
  return (
    <div ref={container} className="group relative flex flex-wrap items-center gap-1.5" role="radiogroup" aria-label="Rating band">
      <span ref={pill} className="seg-indicator rounded-full bg-ink opacity-0" aria-hidden="true" />
      {BANDS.map((b) => {
        const on = b === band;
        return (
          <button
            key={b}
            type="button"
            role="radio"
            data-segment
            aria-checked={on}
            disabled={disabled}
            onClick={() => onPick(b)}
            className={`relative min-h-11 rounded-full border px-3 text-xs whitespace-nowrap transition-[background-color,color,border-color,transform] duration-150 active:scale-95 disabled:opacity-40 sm:min-h-0 sm:px-2.5 sm:py-0.5 ${
              on
                ? "border-ink bg-ink text-bone hover:text-square-light group-data-[indicator=on]:bg-transparent"
                : "border-ink/20 text-graphite hover:border-ink hover:bg-square-light/50 hover:text-ink disabled:hover:border-ink/20 disabled:hover:bg-transparent"
            }`}
          >
            {BAND_CHIP[b]}
          </button>
        );
      })}
    </div>
  );
}
