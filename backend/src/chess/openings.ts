import rows from "./openings.json" with { type: "json" };

// Opening names by position (Stage 4 chunk E, CLAUDE.md §7 "openings").
//
// openings.json is generated from Lichess's chess-openings (CC0) by
// scripts/import-positions/src/openings.ts: one row per named opening, [eco, name, pgn, epd],
// where epd is the position its moves reach, written by our own FEN rule (chess/fen.ts). It is
// a file in the repo, not a database collection: 3,865 small rows fit in memory, the file is the
// same in the tests and on the live server, and nothing has to be uploaded before a deploy.
//
// A game is named by the DEEPEST position of its first moves that is in the file, so the same
// game gets the same name whichever site it was played on, and two move orders that reach one
// position get one name. (The platforms' own names differ: Lichess stores one name per game,
// Chess.com a name in its own wording, "Sicilian Defense Canal Main Line 4.c4 Nf6".)
// openings.test.ts replays every row and checks it gives the stored position.

export interface OpeningName {
  eco: string;
  name: string;
}

// How many plies of a game are looked up. The deepest row in the file is 36 plies, so nothing
// past this can match; the test fails if a new version of the file has a deeper row.
export const OPENING_PLIES = 40;

export const OPENING_ROWS = rows as [eco: string, name: string, pgn: string, epd: string][];

const byPosition = new Map<string, OpeningName>(OPENING_ROWS.map(([eco, name, , epd]) => [epd, { eco, name }]));

// The opening whose moves reach exactly this position (a normalized FEN), if it has a name.
export const openingAt = (normalizedFen: string): OpeningName | undefined => byPosition.get(normalizedFen);

// WHICH OPENING A GAME HAS, everywhere a game's opening is read (the dashboard's table, the
// games list, the game review, every coach tool):
//   features.opening when it is there, otherwise the platform's own `opening`.
// features.opening is written by the extract job (chess/features.ts), so it is absent
//   - on a game that isn't analysed yet (features are only extracted from analysed games),
//   - on a game whose PGN didn't replay (its features are { version, error }),
//   - and when no position of the game's first 40 plies is in the file (not seen in practice:
//     the file names every legal first move).
// In those cases the name the platform gave the game at import is shown, as before chunk E.
//
// As an aggregation expression (for $project / $set) and as a function for plain objects.
export const OPENING_EXPR = { $ifNull: ["$features.opening", "$opening"] };

export function openingOf<T extends { eco?: string | null; name?: string | null }>(game: {
  opening?: T | null;
  features?: { opening?: T | null } | null;
}): T | undefined {
  return game.features?.opening ?? game.opening ?? undefined;
}
