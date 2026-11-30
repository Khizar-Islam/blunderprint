// The numbers the position statistics are built with (CLAUDE.md §9). One place, because the
// API's route and the coach tool must agree with what was imported.

// How deep into a game positions are counted: the position before each of the first 16 plies.
export const PLIES = 16;

// Lichess rating bands, 400 points wide. A move is counted in the band of the player who MADE
// it, so a 1500 playing a 2100 adds to "what 1500s play here", not to a mixed bag.
export const BANDS = ["0-1199", "1200-1599", "1600-1999", "2000+"] as const;
export type Band = (typeof BANDS)[number];

// The band's index in BANDS (what the local tables store) for a rating.
export function bandIndex(elo: number): number {
  return elo < 1200 ? 0 : elo < 1600 ? 1 : elo < 2000 ? 2 : 3;
}

// The same rule as SQL, for a rating column. sql.test.ts checks the two agree.
export function bandSql(column: string): string {
  return `(case when ${column} < 1200 then 0 when ${column} < 1600 then 1 when ${column} < 2000 then 2 else 3 end)`;
}

// A position (in one band) seen in fewer games than this is dropped.
export const MIN_POSITION_GAMES = 20;
// Moves kept per position, most played first. `total` still counts every game.
export const TOP_MOVES = 8;

// The budget of the reference data in Atlas (the API's REFERENCE_DATA_LIMIT_MB): the build
// stops before the set would pass it.
export const REFERENCE_BUDGET_MB = 300;
// What one kept position (in a band) weighs in Atlas in the chosen document shape, its _id
// index included: measured in chunk B, the same on one and two shards (sizes.ts, shape C).
// The running estimate uses it; `npm run final` measures the real documents.
export const BYTES_PER_POSITION = 358;

// Each shard's games are dealt into this many equal parts by a hash of the game's URL, so the
// measurement can ask "what would half a shard have given?" without reading the shard again.
export const PARTS = 8;
