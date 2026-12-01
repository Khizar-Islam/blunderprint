import { uciToSan, type Timeline } from "./timeline";

// The game review's "what players rated … play here" panel (Stage 4 chunk F): everything that
// isn't React. The statistics come from GET /api/positions/stats (backend lib/positions.ts):
// one answer per position with all four rating bands in it.

export const BANDS = ["0-1199", "1200-1599", "1600-1999", "2000+"] as const;
export type Band = (typeof BANDS)[number];

// In a sentence: "What players rated 1200–1599 play here".
export const BAND_TEXT: Record<Band, string> = { "0-1199": "under 1200", "1200-1599": "1200–1599", "1600-1999": "1600–1999", "2000+": "2000 and over" };
// On a chip.
export const BAND_CHIP: Record<Band, string> = { "0-1199": "Under 1200", "1200-1599": "1200–1599", "1600-1999": "1600–1999", "2000+": "2000+" };

export interface MoveStats {
  uci: string;
  // Games in which the move was played here, by how they ended FOR THE PLAYER WHO MADE IT.
  w: number;
  d: number;
  l: number;
}
export interface BandStats {
  total: number; // every move played here in this band, also the ones not listed
  moves: MoveStats[]; // the 8 most played at most, most played first
}
export type PositionAnswer =
  | { available: false }
  | { available: true; found: false; fen: string }
  | { available: true; found: true; fen: string; bands: Partial<Record<Band, BandStats>> };

// The statistics only cover the first 16 plies of a game (the import's PLIES).
export const STATS_PLIES = 16;
// A move with fewer games of its own than this, in the band, is shown as "few games".
export const FEW_GAMES = 10;
// Rows shown: the most played moves, plus the move played in this game when it isn't one of them.
export const TOP_ROWS = 5;

// No rating known: the middle of the road.
export const DEFAULT_BAND: Band = "1200-1599";

// The same edges as the import (scripts/import-positions config.ts): 1200, 1600, 2000.
export function bandOf(rating: number | null | undefined): Band {
  if (typeof rating !== "number" || !Number.isFinite(rating)) return DEFAULT_BAND;
  if (rating < 1200) return "0-1199";
  if (rating < 1600) return "1200-1599";
  if (rating < 2000) return "1600-1999";
  return "2000+";
}

// What the panel is about at a given move of the review page (0 = start position, k = after
// ply k): the position BEFORE the move on the board, whose turn it was there, and the move
// then played. At the start position that is the start position itself, with no move.
// null past the plies the statistics cover.
export interface PanelTarget {
  fen: string; // a full FEN, from the game's own replay
  mover: "white" | "black";
  played: { uci: string; san: string; moveNumber: number } | null;
}
export function panelTarget(timeline: Timeline, ply: number): PanelTarget | null {
  if (ply > STATS_PLIES || ply > timeline.plies.length) return null;
  if (ply <= 0) return { fen: timeline.fens[0]!, mover: timeline.fens[0]!.split(" ")[1] === "b" ? "black" : "white", played: null };
  const move = timeline.plies[ply - 1]!;
  return { fen: timeline.fens[ply - 1]!, mover: move.color, played: { uci: move.uci, san: move.san, moveNumber: Math.ceil(ply / 2) } };
}

// The band shown by default follows the side to move: the rating, in this game, of the player
// whose move it is.
export function defaultBand(mover: "white" | "black", game: { color: "white" | "black"; playerRating?: number; opponentRating?: number }): Band {
  return bandOf(mover === game.color ? game.playerRating : game.opponentRating);
}

// Three whole percentages that add up to exactly 100 (largest remainders get the spare points).
export function percents(w: number, d: number, l: number): [number, number, number] {
  const n = w + d + l;
  if (n <= 0) return [0, 0, 0];
  const exact = [w, d, l].map((x) => (100 * x) / n);
  const out = exact.map(Math.floor);
  let spare = 100 - out.reduce((a, b) => a + b, 0);
  const order = [0, 1, 2].sort((a, b) => exact[b]! - out[b]! - (exact[a]! - out[a]!) || a - b);
  for (const i of order) {
    if (spare-- <= 0) break;
    out[i]!++;
  }
  return out as [number, number, number];
}

export interface PanelRow {
  uci: string;
  san: string;
  games: number;
  // This move's share of every move played here in the band, 0–1, and against the most played
  // move (the bar's length).
  share: number;
  barLength: number;
  // Whole percentages for the side to move; null when the move has too few games to say.
  results: [number, number, number] | null;
  few: boolean;
  played: boolean; // the move played in this game
  best: boolean; // the engine's choice here
}

export interface PanelRows {
  rows: PanelRow[];
  total: number;
  // The move played in this game isn't among the stored (8 most played) moves.
  playedUnlisted: boolean;
}

// The rows for one band of one position. SAN is worked out here, from the FEN and each UCI
// move (nothing about it is stored); a move that can't be played there is left out (it never
// should happen: the statistics come from replayed games).
export function panelRows(fen: string, band: BandStats, playedUci: string | null, bestUci: string | null): PanelRows {
  const top = band.moves[0] ? band.moves[0].w + band.moves[0].d + band.moves[0].l : 0;
  const all: PanelRow[] = [];
  for (const m of band.moves) {
    const san = uciToSan(fen, m.uci);
    if (!san) continue;
    const games = m.w + m.d + m.l;
    const few = games < FEW_GAMES;
    all.push({
      uci: m.uci,
      san,
      games,
      share: band.total > 0 ? games / band.total : 0,
      barLength: top > 0 ? games / top : 0,
      results: few ? null : percents(m.w, m.d, m.l),
      few,
      played: m.uci === playedUci,
      best: m.uci === bestUci,
    });
  }
  const rows = all.slice(0, TOP_ROWS);
  const played = all.find((r) => r.played);
  if (played && !rows.includes(played)) rows.push(played);
  return { rows, total: band.total, playedUnlisted: playedUci !== null && !played };
}

// "46.9%" below 10% keeps its decimal; a share under 0.1% says so.
export function shareText(share: number): string {
  const pct = share * 100;
  if (pct > 0 && pct < 0.1) return "<0.1%";
  return `${pct.toFixed(1)}%`;
}

// The first four FEN fields: one cache entry per position, whatever the move counters say.
// (The API does the real normalization, the en-passant rule included.)
export const fenKey = (fen: string) => fen.trim().split(/\s+/).slice(0, 4).join(" ");

// ---- loading ----------------------------------------------------------------------------------

export type PanelData =
  | { kind: "loading" }
  // The route said "not available", failed, or didn't answer in time: the panel says so
  // quietly and the page goes on without it.
  | { kind: "unavailable" }
  | { kind: "answer"; answer: Extract<PositionAnswer, { available: true }> };

export interface PositionLoader {
  // What is already known about a position, without asking.
  peek(fen: string): PanelData | null;
  // Asks once per position: a repeat while it is on its way shares the request, and an answer
  // is remembered for the rest of the visit. Never rejects.
  load(fen: string): Promise<PanelData>;
}

export const LOOKUP_TIMEOUT_MS = 8_000;
// How long a move must stay on the board before its position is asked for: scrubbing across
// the eval graph or holding an arrow key asks once, at the end.
export const LOOKUP_WAIT_MS = 150;
const MAX_REMEMBERED = 300;

export function createPositionLoader(
  fetchStats: (fen: string, signal: AbortSignal) => Promise<PositionAnswer>,
  { timeoutMs = LOOKUP_TIMEOUT_MS }: { timeoutMs?: number } = {},
): PositionLoader {
  const known = new Map<string, PanelData>();
  const flying = new Map<string, Promise<PanelData>>();

  return {
    peek: (fen) => known.get(fenKey(fen)) ?? null,
    load(fen) {
      const key = fenKey(fen);
      const have = known.get(key);
      if (have) return Promise.resolve(have);
      const going = flying.get(key);
      if (going) return going;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const request = fetchStats(fen, controller.signal)
        .then((answer): PanelData => (answer.available ? { kind: "answer", answer } : { kind: "unavailable" }))
        .catch((): PanelData => ({ kind: "unavailable" }))
        .then((data) => {
          clearTimeout(timer);
          flying.delete(key);
          // Only real answers are kept: "unavailable" is asked again the next time the move
          // comes up (the set may be back, or the request may just have been slow).
          if (data.kind === "answer") {
            known.set(key, data);
            if (known.size > MAX_REMEMBERED) known.delete(known.keys().next().value!);
          }
          return data;
        });
      flying.set(key, request);
      return request;
    },
  };
}
