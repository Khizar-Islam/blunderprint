import { Chess } from "chess.js";
import { z } from "zod";
import { Game } from "../../db/models/game.js";
import { BANDS, type Band } from "../../lib/positions.js";
import type { AgentContext } from "../context.js";
import { moveNumberOf, round1, strictArgs, uciToSan } from "./format.js";

// get_position_stats (Stage 4 chunk G): how often players of the player's rating band chose
// each move in one position of the player's own games, from the published position statistics
// (lib/positions.ts: millions of Lichess games, the first 16 plies of a game).
//
// POPULARITY ONLY. The stored documents also hold how the games went for the player who made
// each move, but those results are not passed on: each move is counted in its MOVER's rating
// band, and a band's players win more or less than half for reasons that have nothing to do
// with the move (a 2000+ player's opponent is, on average, rated lower). "47% wins" would read
// as the move's quality and isn't. How often a move is chosen has no such trap.
//
// WHICH POSITIONS: the model passes a gameId and ply, never a FEN. The position is read from
// that game's stored features, so it can only be one of THIS player's judged moves
// (inaccuracy, mistake, blunder), and only in the first 16 plies, where the statistics exist.
// find_example_mistakes marks those examples with positionStats: true.
//
// THE HARD RULE (CLAUDE.md §7): the store answers only while the marker says the set this
// code was built for is ready. The tool is declared to the model only then (tools/index.ts,
// ctx.positionStats decided once when the run starts), and it asks the store again on every
// call, so a set taken down mid-run is "not available", never a half-read collection.

// The statistics cover the first 16 plies of a game (scripts/import-positions config).
export const STATS_PLIES = 16;
export const MOST_PLAYED = 5;
// Under this many games in the band, shares are noise (1 game in 42 is 2.4%): the tool then
// says only that there are too few games, with no share and no list of moves (the first real
// answer quoted "50% of games" from a position 42 games had reached).
export const MIN_SHARE_GAMES = 100;

export const positionStatsArgs = strictArgs({
  gameId: z.string().regex(/^[0-9a-f]{24}$/i, "gameId must be a 24-character id"),
  ply: z.number().int().min(1).max(1000),
});
export type PositionStatsArgs = z.infer<typeof positionStatsArgs>;

// The Lichess band a rating falls in (the bands of the published set).
export function bandOf(rating: number): Band {
  if (rating < 1200) return "0-1199";
  if (rating < 1600) return "1200-1599";
  if (rating < 2000) return "1600-1999";
  return "2000+";
}
// A game with no rating for the player: the middle band, marked approximate.
export const DEFAULT_BAND: Band = BANDS[1];

// The move as UCI ("g1f3") from the position and its SAN, to find it among the stored moves.
function sanToUci(fen: string, san: string): string | null {
  try {
    const m = new Chess(`${fen} 0 1`).move(san);
    return m.from + m.to + (m.promotion ?? "");
  } catch {
    return null;
  }
}

const sharePct = (games: number, total: number) => round1((games / total) * 100);

export async function getPositionStats(ctx: AgentContext, args: PositionStatsArgs) {
  const where = { gameId: args.gameId, ply: args.ply, moveNumber: moveNumberOf(args.ply) };
  const notAvailable = { available: false as const, ...where };
  if (!ctx.positions || !ctx.positionStats) return notAvailable;
  const notFound = (reason: string) => ({ available: true as const, found: false as const, ...where, reason });

  if (args.ply > STATS_PLIES) return notFound("Statistics exist only for the first moves of a game: the examples marked positionStats true.");
  // playerId in the filter: another player's game is simply "not one of yours".
  const game = await Game.findOne({ _id: args.gameId, playerId: ctx.playerId }, { playerRating: 1, "features.mistakes": 1 }).lean<{
    playerRating?: number | null;
    features?: { mistakes?: { ply: number; san: string; fen: string }[] };
  }>();
  const mistake = game?.features?.mistakes?.find((m) => m.ply === args.ply);
  if (!mistake) return notFound("That isn't one of this player's judged moves: use a gameId and ply from find_example_mistakes.");

  let answer;
  try {
    answer = await ctx.positions.lookup(mistake.fen);
  } catch {
    return notFound("That position couldn't be read.");
  }
  if (!answer.available) return notAvailable;

  const rating = game?.playerRating;
  const band = typeof rating === "number" ? bandOf(rating) : DEFAULT_BAND;
  // Approximate: Chess.com ratings aren't on Lichess's scale, and a game without a rating
  // uses the middle band.
  const bandApproximate = ctx.platform !== "lichess" || typeof rating !== "number";
  const stats = answer.found ? answer.bands[band] : undefined;
  if (!stats || stats.total <= 0) return notFound("Too few games in the sample reached this position at this rating.");

  if (stats.total < MIN_SHARE_GAMES) {
    return { available: true as const, found: true as const, ...where, band, bandApproximate, tooFewGames: true as const, positionGames: stats.total };
  }

  const playedUci = sanToUci(mistake.fen, mistake.san);
  const playedRow = playedUci ? stats.moves.find((m) => m.uci === playedUci) : undefined;
  return {
    available: true as const,
    found: true as const,
    ...where,
    band,
    bandApproximate,
    // Every game of this band's players that reached the position.
    positionGames: stats.total,
    // The move the player made. listed: false = not among the 8 most played here; its share
    // isn't known then (null), only that it is rare.
    played: playedRow
      ? { move: mistake.san, listed: true, playedSharePct: sharePct(playedRow.w + playedRow.d + playedRow.l, stats.total) }
      : { move: mistake.san, listed: false, playedSharePct: null },
    mostPlayed: stats.moves.slice(0, MOST_PLAYED).flatMap((m) => {
      const move = uciToSan(mistake.fen, m.uci);
      return move ? [{ move, playedSharePct: sharePct(m.w + m.d + m.l, stats.total) }] : [];
    }),
  };
}

export type PositionStatsResult = Awaited<ReturnType<typeof getPositionStats>>;
