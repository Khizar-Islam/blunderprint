import fs from "node:fs";
import path from "node:path";
import { DuckDBInstance, type DuckDBConnection } from "@duckdb/node-api";
import { MIN_POSITION_GAMES, TOP_MOVES } from "./config.js";
import { SPILL_DIR, WORK_DIR, sqlPath } from "./paths.js";
import { Replayer } from "./replay.js";
import { PART_SQL, countsSql, gamesSql } from "./sql.js";

// The local side of the import: a DuckDB file on the laptop holds everything until the final,
// pruned set is ready. Nothing here talks to MongoDB.
//
// Tables (all in the one file, so a shard's counts and its "done" row commit together):
// - shards: one row per shard that was counted. It IS the import log: a shard with a row is
//   never counted again, and a crash before the commit leaves neither counts nor row.
// - parts:  kept games per (shard, part), for the "what would N games have given" curve.
// - counts: (shard, part, path, band) -> w, d, l. path is the moves' text, see sql.ts.
// - moves:  path -> the position before its last move (normalized FEN) and that move.
// - illegal: paths chess.js refused. Kept so they aren't tried again, and so they are counted.

export interface Work {
  db: DuckDBInstance;
  conn: DuckDBConnection;
  file: string;
}

// DuckDB's memory limit. 3 GB: with 6 GB the one-shard run peaked at 5.1 GB for the whole
// process, and the two-shard run was stopped by Windows running out of memory (29 Nov 2026).
// Past the limit DuckDB spills to the spill folder instead of failing.
export const MEMORY_LIMIT = "3GB";

export async function openWork(name = "measure.duckdb", memoryLimit = MEMORY_LIMIT, dir = WORK_DIR): Promise<Work> {
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(SPILL_DIR, { recursive: true });
  const file = name === ":memory:" ? name : path.join(dir, name);
  const db = await DuckDBInstance.create(file, {
    memory_limit: memoryLimit,
    // What doesn't fit in memory goes to disk here, and never more than this.
    temp_directory: SPILL_DIR,
    max_temp_directory_size: "12GB",
  });
  const conn = await db.connect();
  await conn.run(`
    create table if not exists shards (file varchar primary key, id usmallint not null, bytes ubigint, games ubigint, kept ubigint, reasons varchar, count_ms ubigint, done_at timestamp);
    create table if not exists parts (shard usmallint, part utinyint, games ubigint);
    create table if not exists counts (shard usmallint, part utinyint, path varchar, band utinyint, w uinteger, d uinteger, l uinteger);
    create table if not exists moves (path varchar, fen varchar, uci varchar, san varchar);
    create table if not exists illegal (path varchar);
  `);
  return { db, conn, file };
}

const all = async (conn: DuckDBConnection, sql: string) => (await conn.runAndReadAll(sql)).getRowObjectsJson() as Record<string, unknown>[];
export const query = all;

export interface ShardStats {
  file: string;
  id: number;
  games: number;
  kept: number;
  reasons: Record<string, number>;
  rows: number;
  ms: number;
  skipped: boolean;
}

// Count one shard into `counts`. Idempotent: a shard already in `shards` is skipped. The
// counts, the per-part game totals and the shard's row are written in ONE transaction.
export async function countShard({ conn }: Work, shardFile: string): Promise<ShardStats> {
  const name = path.basename(shardFile);
  const [done] = await all(conn, `select id, games, kept, reasons, count_ms from shards where file = '${name.replaceAll("'", "''")}'`);
  if (done) {
    return { file: name, id: Number(done.id), games: Number(done.games), kept: Number(done.kept), reasons: JSON.parse(String(done.reasons)), rows: 0, ms: Number(done.count_ms), skipped: true };
  }
  const started = Date.now();
  const [{ next }] = (await all(conn, "select coalesce(max(id) + 1, 0) as next from shards")) as [{ next: number }];
  const id = Number(next);

  // The shard is read once into a temporary table of (ratings, result, tokens, reason).
  await conn.run(`create or replace temp table g as ${gamesSql(`read_parquet('${sqlPath(shardFile)}')`)}`);
  const reasonRows = await all(conn, "select coalesce(reason, 'kept') as reason, count(*) as games from g group by all");
  const reasons: Record<string, number> = {};
  for (const r of reasonRows) reasons[String(r.reason)] = Number(r.games);
  const games = Object.values(reasons).reduce((a, b) => a + b, 0);
  const kept = reasons.kept ?? 0;
  delete reasons.kept;

  await conn.run("begin");
  try {
    await conn.run(`insert into counts select ${id}::usmallint as shard, * from (${countsSql("g")})`);
    await conn.run(`insert into parts select ${id}, ${PART_SQL}, count(*) from g where reason is null group by all`);
    const ms = Date.now() - started;
    await conn.run(
      `insert into shards values ('${name.replaceAll("'", "''")}', ${id}, ${fs.statSync(shardFile).size}, ${games}, ${kept}, '${JSON.stringify(reasons)}', ${ms}, now()::timestamp)`,
    );
    await conn.run("commit");
  } catch (err) {
    await conn.run("rollback");
    throw err;
  }
  await conn.run("drop table g");
  const [{ rows }] = (await all(conn, `select count(*) as rows from counts where shard = ${id}`)) as [{ rows: number }];
  return { file: name, id, games, kept, reasons, rows: Number(rows), ms: Date.now() - started, skipped: false };
}

export interface ReplayStats {
  paths: number;
  illegal: number;
  movesPlayed: number;
  ms: number;
}

// Play every sequence in `counts` that has no row in `moves` yet (see replay.ts). Safe to
// stop and run again: rows are appended in batches, and a sequence already there is skipped.
export async function replayNew({ db, conn }: Work, onProgress?: (done: number, total: number) => void): Promise<ReplayStats> {
  const started = Date.now();
  await conn.run(`
    create or replace temp table todo as
    select distinct path from counts c
    where not exists (select 1 from moves m where m.path = c.path)
      and not exists (select 1 from illegal i where i.path = c.path)`);
  const [{ total }] = (await all(conn, "select count(*) as total from todo")) as [{ total: number }];
  const replayer = new Replayer();
  // The appenders write on a second connection while the first one streams the sequences.
  const writer = await db.connect();
  const good = await writer.createAppender("moves");
  const bad = await writer.createAppender("illegal");
  let done = 0;
  const stream = await conn.stream("select path from todo order by path");
  for (let chunk = await stream.fetchChunk(); chunk && chunk.rowCount > 0; chunk = await stream.fetchChunk()) {
    for (const value of chunk.getColumnValues(0)) {
      const p = value as string;
      const r = replayer.play(p);
      if (r) {
        good.appendVarchar(p);
        good.appendVarchar(r.fen);
        good.appendVarchar(r.uci);
        good.appendVarchar(r.san);
        good.endRow();
      } else {
        bad.appendVarchar(p);
        bad.endRow();
      }
      if (++done % 500_000 === 0) {
        good.flushSync();
        bad.flushSync();
        onProgress?.(done, Number(total));
      }
    }
  }
  good.closeSync();
  bad.closeSync();
  writer.closeSync();
  await conn.run("drop table todo");
  return { paths: done, illegal: replayer.illegal, movesPlayed: replayer.movesPlayed, ms: Date.now() - started };
}

// counts joined to positions: one row per (position, band, move, shard, part). The sequences
// that reach the same position by another move order are added up here.
export async function buildPositions({ conn }: Work): Promise<void> {
  await conn.run(`
    create or replace table pos as
    select m.fen, c.band, m.uci, any_value(m.san) as san, c.shard, c.part,
           sum(c.w)::uinteger as w, sum(c.d)::uinteger as d, sum(c.l)::uinteger as l
    from counts c join moves m using (path)
    group by m.fen, c.band, m.uci, c.shard, c.part`);
}

// The pruned set as a query: positions with at least `min` games in a band, each with its
// `top` most played moves. `where` narrows the (shard, part) rows it is built from.
// Two steps, in this order: first the totals decide which positions stay, THEN the move lists
// are built for those only. Building a list for every position first and throwing 99% of
// them away afterwards (6.5 million lists for one shard) used 8 GB and didn't finish.
export function prunedSql(where = "true", min = MIN_POSITION_GAMES, top = TOP_MOVES): string {
  return `
    with m as (
      select fen, band, uci, any_value(san) as san, sum(w)::uinteger as w, sum(d)::uinteger as d, sum(l)::uinteger as l, sum(w + d + l) as n
      from pos where ${where} group by fen, band, uci
    ),
    kept as (select fen, band, sum(n)::uinteger as total, count(*) as all_moves from m group by fen, band having sum(n) >= ${min})
    select fen, band, any_value(k.total) as total, any_value(k.all_moves) as all_moves,
           (list({ uci: m.uci, san: m.san, w: m.w, d: m.d, l: m.l } order by m.n desc, m.uci))[1:${top}] as moves
    from m join kept k using (fen, band)
    group by fen, band`;
}
