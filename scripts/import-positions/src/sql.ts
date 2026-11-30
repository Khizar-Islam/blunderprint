import { PARTS, PLIES, bandSql } from "./config.js";

// The DuckDB side of the import: from a shard's rows to counts per (move sequence, band).
// DuckDB reads the parquet file column by column and groups 1.4 million games in about a
// minute; doing the same row by row in Node would take far longer.
//
// What it can't do is know that two move orders reach the same position. So it counts by the
// TEXT of the moves so far ("e4 e5 Nf3"), and replay.ts later turns each distinct sequence
// into a position with chess.js.

// A SAN move as Lichess writes it: castling, or [piece][from file][from rank][x]square[=promotion],
// then an optional + or #. Anything else in the first plies means the text wasn't cleaned
// right, and the game is left out and counted (reason "bad_movetext"), never guessed at.
export const SAN_PATTERN = "(O-O(-O)?|[KQRBN]?[a-h]?[1-8]?x?[a-h][1-8](=[QRBN])?)[+#]?";

// The first PLIES moves of a game as a list of SAN strings.
// 1. Cut the text before move 9 (" 9. " never occurs inside a comment: clocks are 0:09:57 and
//    evals 9.5), so the regular expressions below run over ~500 characters, not ~1,800.
// 2. Drop the comments ({ [%clk 0:03:00] }, { [%eval 0.17] ... }), the move numbers ("1." and
//    "1..."), Lichess's ?! marks and the result at the end.
// 3. Split on spaces; keep the first PLIES.
export function tokensSql(movetext: string): string {
  const nextMove = ` ${PLIES / 2 + 1}. `;
  const head = `(case when strpos(${movetext}, '${nextMove}') > 0 then left(${movetext}, strpos(${movetext}, '${nextMove}')) else ${movetext} end)`;
  const noComments = `regexp_replace(${head}, '\\{[^}]*\\}', ' ', 'g')`;
  const movesOnly = `regexp_replace(${noComments}, '\\d+\\.+|[?!]+|(1-0|0-1|1/2-1/2|\\*)\\s*$', ' ', 'g')`;
  return `list_filter(string_split(${movesOnly}, ' '), lambda t: t <> '')[1:${PLIES}]`;
}

// Why a game is left out, or null when it is counted. One reason per game (the first that
// applies), so the report's reasons add up to the games read.
// - event: only rated bullet, blitz, rapid and classical. UltraBullet and correspondence are
//   different games in the opening (pre-moves, days per move). Arena games say "tournament",
//   Swiss games "Blitz swiss".
// - no_result / termination: abandoned, unfinished, or ended for breaking the rules.
// - bot: computer accounts.
export const REASON_SQL = `(case
  when not regexp_matches(Event, '^(Rated )?(Bullet|Blitz|Rapid|Classical) ') then 'event'
  when Result not in ('1-0', '0-1', '1/2-1/2') then 'no_result'
  when Termination not in ('Normal', 'Time forfeit', 'Insufficient material') then 'termination'
  when coalesce(WhiteTitle, '') = 'BOT' or coalesce(BlackTitle, '') = 'BOT' then 'bot'
  when WhiteElo is null or BlackElo is null then 'no_rating'
  when len(toks) = 0 then 'no_moves'
  when len(list_filter(toks, lambda t: not regexp_full_match(t, '${SAN_PATTERN}'))) > 0 then 'bad_movetext'
end)`;

// Which of the PARTS equal parts a game falls in: a hash of its URL, so it is stable.
export const PART_SQL = `(hash(Site) % ${PARTS})::utinyint`;

// Every game of `source` (a table, or read_parquet(...)) with its tokens and its reason, and
// only the columns the counting needs.
export function gamesSql(source: string): string {
  return `select Site, WhiteElo, BlackElo, Result, toks, ${REASON_SQL} as reason from (select *, ${tokensSql("movetext")} as toks from ${source})`;
}

// The counts of one shard, from the rows gamesSql gives (`games`: a table of them, or the
// query in brackets): one row per (part, sequence, band).
// - path: the moves up to and INCLUDING the move being counted ("e4 e5 Nf3" counts Nf3 in the
//   position after e4 e5). One row per ply of every kept game, then grouped.
// - band: the mover's (White moves on even k).
// - w / d / l: the result from the mover's side.
export function countsSql(games: string): string {
  return `
    select part, path, band,
           count(*) filter (r = 1)::uinteger as w, count(*) filter (r = 0)::uinteger as d, count(*) filter (r = -1)::uinteger as l
    from (
      select part,
             array_to_string(toks[1:k + 1], ' ') as path,
             (case when k % 2 = 0 then wb else bb end)::utinyint as band,
             (case when k % 2 = 0 then res else -res end) as r
      from (
        select ${PART_SQL} as part, toks,
               ${bandSql("WhiteElo")} as wb, ${bandSql("BlackElo")} as bb,
               (case Result when '1-0' then 1 when '0-1' then -1 else 0 end) as res,
               unnest(range(len(toks))) as k
        from ${games} where reason is null
      )
    )
    group by all`;
}
