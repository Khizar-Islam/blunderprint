import fs from "node:fs";
import path from "node:path";
import { BANDS, MIN_POSITION_GAMES, PARTS, PLIES, TOP_MOVES } from "./config.js";
import { OUT_DIR } from "./paths.js";
import { buildPositions, countShard, openWork, query, replayNew } from "./pipeline.js";

// Stage 4 chunk B: measure real shards end to end, locally, before deciding how many to import.
//
//   npm run measure -- data\2025-09-train-00061-of-00062.parquet [more shards...]
//
// Counts each shard (skipped if already counted), replays the new move sequences, and prints
// - what the filter kept and why the rest was left out,
// - how long each step took and the most memory the process held,
// - positions kept at 10 / 20 / 30 games as the number of games grows (the curve that says
//   when more shards stop paying),
// - what replaying only sequences seen twice would lose.
// It writes only local files (work\measure.duckdb, out\measure.json). No MongoDB, no network.

const seenTwice = process.argv.includes("--seen-twice");
const files = process.argv.slice(2).filter((a) => !a.startsWith("--"));
if (files.length === 0) {
  console.error("usage: npm run measure -- <shard.parquet> [more shards...]");
  process.exit(1);
}

let peakRss = 0;
const sample = setInterval(() => (peakRss = Math.max(peakRss, process.memoryUsage().rss)), 500);
const seconds = (ms: number) => Math.round(ms / 100) / 10;
const n = (v: unknown) => Number(v ?? 0);

const work = await openWork("measure.duckdb");
const { conn } = work;
const report: Record<string, unknown> = { at: new Date().toISOString(), plies: PLIES, bands: BANDS, minGames: MIN_POSITION_GAMES, topMoves: TOP_MOVES };

console.log("== count");
const shards = [];
for (const file of files) {
  const s = await countShard(work, file);
  shards.push(s);
  console.log(
    `${s.file}: ${s.skipped ? "already counted" : `${seconds(s.ms)} s`} · ${s.games.toLocaleString()} games, ${s.kept.toLocaleString()} kept (${((100 * s.kept) / s.games).toFixed(1)}%)`,
    s.reasons,
  );
}
report.shards = shards;

console.log("== replay");
const replay = await replayNew(work, (done, total) => console.log(`  ${done.toLocaleString()} of ${total.toLocaleString()}`));
console.log(
  `${replay.paths.toLocaleString()} new sequences in ${seconds(replay.ms)} s (${replay.paths ? ((replay.ms * 1000) / replay.paths).toFixed(1) : 0} µs each), ${replay.movesPlayed.toLocaleString()} moves played, ${replay.illegal.toLocaleString()} refused`,
);
report.replay = replay;

console.log("== positions");
const joinStarted = Date.now();
await buildPositions(work);
report.joinSeconds = seconds(Date.now() - joinStarted);
const [tables] = await query(
  conn,
  `select (select count(*) from counts) as counts_rows, (select count(distinct path) from counts) as paths, (select count(*) from moves) as moves_rows,
          (select count(*) from illegal) as illegal_paths, (select count(distinct fen) from moves) as fens, (select count(*) from pos) as pos_rows`,
);
console.table([tables]);
report.tables = tables;

// The curve: the same question asked of a growing number of games. Unit u is one part of one
// shard, in the order the shards were given.
const units = shards.length * PARTS;
const steps = [1, 2, 4].filter((s) => s < PARTS);
for (let u = PARTS; u <= units; u += PARTS / 2) steps.push(u);
const curve = [];
for (const u of steps) {
  const [g] = await query(conn, `select sum(games) as games from parts where shard * ${PARTS} + part < ${u}`);
  const [r] = await query(
    conn,
    `with p as (select fen, band, sum(w + d + l) as total, count(distinct uci) as moves from pos where shard * ${PARTS} + part < ${u} group by fen, band)
     select count(*) as all_positions,
            count(*) filter (total >= 10) as p10, count(*) filter (total >= 20) as p20, count(*) filter (total >= 30) as p30,
            sum(least(moves, ${TOP_MOVES})) filter (total >= 10) as m10, sum(least(moves, ${TOP_MOVES})) filter (total >= 20) as m20, sum(least(moves, ${TOP_MOVES})) filter (total >= 30) as m30,
            sum(total) filter (total >= 20) as mass20, sum(total) as mass
     from p`,
  );
  curve.push({
    shards: u / PARTS,
    games: n(g!.games),
    positions_10: n(r!.p10),
    positions_20: n(r!.p20),
    positions_30: n(r!.p30),
    moves_per_position_20: Math.round((100 * n(r!.m20)) / n(r!.p20)) / 100,
    covered_pct_20: Math.round((1000 * n(r!.mass20)) / n(r!.mass)) / 10,
    moves_10: n(r!.m10),
    moves_20: n(r!.m20),
    moves_30: n(r!.m30),
    all_positions: n(r!.all_positions),
  });
}
console.log(`== positions kept (a position in one band, with at least N games) as the games grow`);
console.table(curve);
report.curve = curve;

console.log(`== by band, at ${MIN_POSITION_GAMES} games, everything counted`);
const byBand = (
  await query(
    conn,
    `with p as (select fen, band, sum(w + d + l) as total from pos group by fen, band)
     select band, count(*) filter (total >= ${MIN_POSITION_GAMES}) as positions, sum(total) as moves_counted from p group by band order by band`,
  )
).map((r) => ({ band: BANDS[n(r.band)], positions: n(r.positions), moves_counted: n(r.moves_counted) }));
console.table(byBand);
report.byBand = byBand;

// The fallback if the replay were too slow: play only sequences seen at least twice. Three
// big joins, so only on request (--seen-twice); measured on one shard and rejected (it loses
// 24% of the positions).
const [once] = !seenTwice ? [null] : await query(
  conn,
  `with pc as (select path, sum(w + d + l) as seen from counts group by path),
        full_set as (select m.fen, c.band, sum(c.w + c.d + c.l) as total from counts c join moves m using (path) group by all having sum(c.w + c.d + c.l) >= ${MIN_POSITION_GAMES}),
        cut_set as (select m.fen, c.band, sum(c.w + c.d + c.l) as total from counts c join moves m using (path) join pc using (path) where pc.seen >= 2 group by all having sum(c.w + c.d + c.l) >= ${MIN_POSITION_GAMES})
   select (select count(*) from pc) as paths, (select count(*) from pc where seen >= 2) as paths_seen_twice,
          (select count(*) from full_set) as positions, (select count(*) from cut_set) as positions_cut,
          (select sum(total) from full_set) as games_counted, (select sum(total) from cut_set) as games_counted_cut`,
);
if (once) {
  console.log("== if only sequences seen at least twice were replayed");
  console.table([once]);
  report.seenTwice = once;
}

clearInterval(sample);
report.peakRssMb = Math.round(peakRss / 1024 / 1024);
conn.closeSync();
report.workFileMb = Math.round(fs.statSync(work.file).size / 1024 / 1024);
console.log(`peak memory ${report.peakRssMb} MB · work file ${report.workFileMb} MB · join ${report.joinSeconds} s`);
fs.mkdirSync(OUT_DIR, { recursive: true });
fs.writeFileSync(path.join(OUT_DIR, "measure.json"), JSON.stringify(report, null, 2));
console.log(`written: ${path.join(OUT_DIR, "measure.json")}`);
