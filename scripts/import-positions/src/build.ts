import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DuckDBInstance, type DuckDBConnection } from "@duckdb/node-api";
import { BYTES_PER_POSITION, MIN_POSITION_GAMES, REFERENCE_BUDGET_MB, TOP_MOVES } from "./config.js";
import { SPILL_DIR, WORK_DIR, sqlPath } from "./paths.js";
import { MEMORY_LIMIT, countShard, openWork, query, replayNew } from "./pipeline.js";
import type { PrunedRow } from "./shapes.js";

// The full local build (Stage 4 chunk C): shard after shard into ONE table, with bounded disk.
//
// work\positions.duckdb, the main file, holds
// - merged: (fen, band, uci) -> w, d, l. Every shard so far, added up. About 200 MB per ~1 GB
//           shard, a little less each time (positions repeat).
// - shards: one row per shard that is IN merged. It is the import log.
// One shard at a time:
//   1. count it and replay its move sequences in its OWN file, work\shard-<name>.duckdb
//      (pipeline.ts: the tables keyed by the moves' text are big, ~0.8 GB, and only this
//      shard needs them);
//   2. in ONE transaction of the main file: merged is rewritten with the shard added, and the
//      shard gets its row in `shards`;
//   3. the shard's own file is deleted.
// Stopped anywhere (a crash, a kill, the power), the next run continues: a shard with a row is
// skipped, a shard without one is in `merged` not at all (step 2 is all or nothing), and its
// own file, if it is still there, carries on from what it had (the count is one transaction,
// the replay skips sequences already played).
//
// Only one DuckDB is open at a time (each is allowed MEMORY_LIMIT): the shard's file is closed
// before the main one is opened.

export class Stop extends Error {
  constructor(
    readonly reason: "budget" | "disk" | "memory",
    message: string,
  ) {
    super(message);
  }
}

// Stop rather than fill the disk or starve Windows.
export const MIN_FREE_DISK_GB = 4;
export const MIN_FREE_MEMORY_MB = 500;

export const freeDiskGb = (dir: string) => {
  const s = fs.statfsSync(dir);
  return (s.bavail * s.bsize) / 1024 ** 3;
};

export function guard(dir: string): void {
  const disk = freeDiskGb(dir);
  if (disk < MIN_FREE_DISK_GB) throw new Stop("disk", `only ${disk.toFixed(1)} GB of disk free (the floor is ${MIN_FREE_DISK_GB} GB)`);
  const memory = os.freemem() / 1024 ** 2;
  if (memory < MIN_FREE_MEMORY_MB) throw new Stop("memory", `only ${Math.round(memory)} MB of memory free (the floor is ${MIN_FREE_MEMORY_MB} MB)`);
}

export const estimatedMb = (positions: number) => (positions * BYTES_PER_POSITION) / 1024 ** 2;

export interface Main {
  db: DuckDBInstance;
  conn: DuckDBConnection;
  file: string;
}

export async function openMain(dir = WORK_DIR, memoryLimit = MEMORY_LIMIT): Promise<Main> {
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(SPILL_DIR, { recursive: true });
  const file = path.join(dir, "positions.duckdb");
  const db = await DuckDBInstance.create(file, { memory_limit: memoryLimit, temp_directory: SPILL_DIR, max_temp_directory_size: "12GB" });
  const conn = await db.connect();
  await conn.run(`
    create table if not exists merged (fen varchar, band utinyint, uci varchar, w uinteger, d uinteger, l uinteger);
    create table if not exists shards (file varchar primary key, id usmallint not null, month varchar, bytes ubigint, games ubigint, kept ubigint, reasons varchar,
      sequences ubigint, refused ubigint, count_ms ubigint, replay_ms ubigint, merge_ms ubigint, rows_after ubigint, positions_after ubigint, done_at timestamp);
    drop table if exists merged_new;
  `);
  return { db, conn, file };
}

export function closeMain(main: Main): void {
  main.conn.closeSync();
  main.db.closeSync();
}

const quote = (s: string) => `'${s.replaceAll("'", "''")}'`;
const num = (v: unknown) => Number(v ?? 0);

// Positions (in a band) with enough games to be kept.
export const positionsSql = (table: string, min = MIN_POSITION_GAMES) => `select count(*) as n from (select 1 from ${table} group by fen, band having sum(w + d + l) >= ${min})`;

export async function isDone(main: Main, shardFile: string): Promise<boolean> {
  return (await query(main.conn, `select 1 from shards where file = ${quote(path.basename(shardFile))}`)).length > 0;
}

export interface Totals {
  shards: number;
  games: number;
  kept: number;
  rows: number;
  positions: number;
  estimatedMb: number;
}

export async function totals(main: Main): Promise<Totals> {
  const [s] = await query(main.conn, "select count(*) as shards, sum(games) as games, sum(kept) as kept, max_by(rows_after, id) as rows, max_by(positions_after, id) as positions from shards");
  return { shards: num(s!.shards), games: num(s!.games), kept: num(s!.kept), rows: num(s!.rows), positions: num(s!.positions), estimatedMb: estimatedMb(num(s!.positions)) };
}

export type Stage = "counted" | "replayed" | "merging" | "merged";

export interface BuildOptions {
  dir?: string;
  month?: string;
  memoryLimit?: string;
  budgetMb?: number;
  // Called after each stage ("merging": inside the transaction, right before its commit). The
  // tests throw from here to stand in for a crash; the CLI checks disk and memory.
  at?: (stage: Stage) => void | Promise<void>;
  onReplayProgress?: (done: number, total: number) => void;
}

export interface ShardResult {
  file: string;
  skipped: boolean;
  games: number;
  kept: number;
  reasons: Record<string, number>;
  sequences: number;
  refused: number;
  countMs: number;
  replayMs: number;
  mergeMs: number;
  // After this shard: rows of merged, positions kept, and what they would weigh in Atlas.
  rows: number;
  positions: number;
  estimatedMb: number;
}

export const shardWorkName = (shardFile: string) => `shard-${path.basename(shardFile, ".parquet")}.duckdb`;

function removeWorkFile(dir: string, shardFile: string): void {
  const file = path.join(dir, shardWorkName(shardFile));
  for (const f of [file, `${file}.wal`]) fs.rmSync(f, { force: true });
}

// One shard into `merged`. Does nothing for a shard that is already in.
export async function buildShard(shardFile: string, options: BuildOptions = {}): Promise<ShardResult> {
  const dir = options.dir ?? WORK_DIR;
  const memoryLimit = options.memoryLimit ?? MEMORY_LIMIT;
  const budgetMb = options.budgetMb ?? REFERENCE_BUDGET_MB;
  const name = path.basename(shardFile);

  let main = await openMain(dir, memoryLimit);
  try {
    if (await isDone(main, shardFile)) {
      // A run that stopped between the commit and the clean-up left the shard's file behind.
      removeWorkFile(dir, shardFile);
      const [row] = await query(main.conn, `select * from shards where file = ${quote(name)}`);
      const r = row!;
      return {
        file: name, skipped: true, games: num(r.games), kept: num(r.kept), reasons: JSON.parse(String(r.reasons)), sequences: num(r.sequences), refused: num(r.refused),
        countMs: num(r.count_ms), replayMs: num(r.replay_ms), mergeMs: num(r.merge_ms), rows: num(r.rows_after), positions: num(r.positions_after), estimatedMb: estimatedMb(num(r.positions_after)),
      };
    }
  } finally {
    closeMain(main);
  }

  // 1. The shard's own file: count, then replay.
  const work = await openWork(shardWorkName(shardFile), memoryLimit, dir);
  let counted, replayed;
  try {
    counted = await countShard(work, shardFile);
    await options.at?.("counted");
    replayed = await replayNew(work, options.onReplayProgress);
    await options.at?.("replayed");
    // Sequences and refusals of the whole shard, also when an earlier run did part of the replay.
    const [t] = await query(work.conn, "select (select count(*) from moves) as played, (select count(*) from illegal) as refused");
    replayed = { ...replayed, paths: num(t!.played) + num(t!.refused), illegal: num(t!.refused) };
    await work.conn.run("checkpoint");
  } finally {
    work.conn.closeSync();
    work.db.closeSync();
  }

  // 2. The main file: merged + this shard, and the shard's row, in one transaction.
  main = await openMain(dir, memoryLimit);
  const { conn } = main;
  const mergeStarted = Date.now();
  try {
    await conn.run(`attach '${sqlPath(path.join(dir, shardWorkName(shardFile)))}' as s (read_only)`);
    await conn.run("begin");
    let rows, positions;
    try {
      await conn.run(`
        create table merged_new as
        select fen, band, uci, sum(w)::uinteger as w, sum(d)::uinteger as d, sum(l)::uinteger as l
        from (
          select fen, band, uci, w, d, l from merged
          union all
          select m.fen, c.band, m.uci, c.w, c.d, c.l from s.counts c join s.moves m using (path)
        )
        group by fen, band, uci`);
      rows = num((await query(conn, "select count(*) as n from merged_new"))[0]!.n);
      positions = num((await query(conn, positionsSql("merged_new")))[0]!.n);
      if (estimatedMb(positions) > budgetMb) {
        throw new Stop("budget", `with ${name} the set would be ${positions.toLocaleString()} positions, about ${estimatedMb(positions).toFixed(1)} MB: over the ${budgetMb} MB budget. It was not added.`);
      }
      await conn.run("drop table merged");
      await conn.run("alter table merged_new rename to merged");
      const [{ next }] = (await query(conn, "select coalesce(max(id) + 1, 0) as next from shards")) as [{ next: number }];
      await conn.run(
        `insert into shards values (${quote(name)}, ${num(next)}, ${options.month ? quote(options.month) : "null"}, ${fs.statSync(shardFile).size}, ${counted.games}, ${counted.kept}, ${quote(JSON.stringify(counted.reasons))},
           ${replayed.paths}, ${replayed.illegal}, ${counted.ms}, ${replayed.ms}, ${Date.now() - mergeStarted}, ${rows}, ${positions}, now()::timestamp)`,
      );
      await options.at?.("merging");
      await conn.run("commit");
    } catch (err) {
      await conn.run("rollback");
      throw err;
    }
    await conn.run("detach s");
    await conn.run("checkpoint");
    // 3. The shard's own tables are not needed again.
    removeWorkFile(dir, shardFile);
    await options.at?.("merged");
    return {
      file: name, skipped: false, games: counted.games, kept: counted.kept, reasons: counted.reasons, sequences: replayed.paths, refused: replayed.illegal,
      countMs: counted.ms, replayMs: replayed.ms, mergeMs: Date.now() - mergeStarted, rows, positions, estimatedMb: estimatedMb(positions),
    };
  } finally {
    closeMain(main);
  }
}

// The pruned set, from `merged`: positions with at least `min` games in a band, each with its
// `top` most played moves, ordered by fen and band.
// Three small steps into temporary tables, not one query: on the full set (65 million rows)
// the one-query form (join, then an ordered list per position cut to `top`) ran DuckDB out of
// its 3 GB, because an ordered list has to hold every move of every kept position in memory.
// Here the totals pick the positions, a ranking (which DuckDB can spill to disk) keeps each
// position's top moves, and lists are only built from those few million rows.
// The two settings are needed as well: with DuckDB's defaults (8 threads, rows kept in their
// original order) even the first step ran out of the 3 GB; with these every step took under a
// minute (30 Nov 2026; not measured which of the two matters).
export async function prunedRows(conn: DuckDBConnection, min = MIN_POSITION_GAMES, top = TOP_MOVES): Promise<PrunedRow[]> {
  await conn.run("set preserve_insertion_order = false");
  await conn.run("set threads = 4");
  await conn.run(`create or replace temp table kept as
    select fen, band, sum(w + d + l)::uinteger as total from merged group by fen, band having sum(w + d + l) >= ${min}`);
  await conn.run(`create or replace temp table kept_moves as
    select fen, band, uci, w, d, l from (
      select m.fen, m.band, m.uci, m.w, m.d, m.l,
             row_number() over (partition by m.fen, m.band order by m.w + m.d + m.l desc, m.uci) as place
      from merged m semi join kept k on m.fen = k.fen and m.band = k.band)
    where place <= ${top}`);
  const rows = await query(
    conn,
    `select k.fen, k.band, k.total, list({ uci: m.uci, san: '', w: m.w, d: m.d, l: m.l } order by m.w + m.d + m.l desc, m.uci) as moves
     from kept k join kept_moves m on m.fen = k.fen and m.band = k.band
     group by k.fen, k.band, k.total order by k.fen, k.band`,
  );
  await conn.run("drop table kept_moves");
  await conn.run("drop table kept");
  return rows as unknown as PrunedRow[];
}
