import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DuckDBInstance, type DuckDBConnection } from "@duckdb/node-api";
import { BANDS, bandIndex, bandSql } from "./config.js";
import { buildPositions, countShard, openWork, prunedSql, query, replayNew, type Work } from "./pipeline.js";
import { sqlPath } from "./paths.js";
import { countsSql, gamesSql } from "./sql.js";

let conn: DuckDBConnection;
before(async () => {
  conn = await (await DuckDBInstance.create(":memory:")).connect();
});
after(() => conn.closeSync());

interface Game {
  site?: string;
  event?: string;
  result?: string;
  termination?: string;
  whiteTitle?: string | null;
  blackTitle?: string | null;
  whiteElo?: number | null;
  blackElo?: number | null;
  movetext: string;
}

const q = (v: string | number | null | undefined) => (v === null || v === undefined ? "null" : typeof v === "number" ? String(v) : `'${v.replaceAll("'", "''")}'`);

// A relation with the shard's column names and types, from a few hand-written games.
function shard(games: Game[]): string {
  const rows = games.map(
    (g, i) =>
      `(${q(g.event ?? "Rated Blitz game")}, ${q(g.site ?? `https://lichess.org/g${i}`)}, ${q(g.result ?? "1-0")}, ${q(g.whiteTitle)}::varchar, ${q(g.blackTitle)}::varchar, ` +
      `${q(g.whiteElo === undefined ? 1500 : g.whiteElo)}::smallint, ${q(g.blackElo === undefined ? 1500 : g.blackElo)}::smallint, ${q(g.termination ?? "Normal")}, ${q(g.movetext)})`,
  );
  return `(select * from (values ${rows.join(", ")}) as t(Event, Site, Result, WhiteTitle, BlackTitle, WhiteElo, BlackElo, Termination, movetext))`;
}

const games = async (list: Game[]) => (await query(conn, gamesSql(shard(list)))) as { toks: string[]; reason: string | null }[];
const tokens = async (movetext: string) => (await games([{ movetext }]))[0]!;

test("the bands are the same in SQL and in code, edges included", async () => {
  const elos = [400, 1199, 1200, 1599, 1600, 1999, 2000, 3200];
  const [row] = await query(conn, `select ${elos.map((e, i) => `${bandSql(String(e))} as b${i}`).join(", ")}`);
  assert.deepEqual(Object.values(row!), elos.map(bandIndex));
  assert.deepEqual(elos.map((e) => BANDS[bandIndex(e)]), ["0-1199", "0-1199", "1200-1599", "1200-1599", "1600-1999", "1600-1999", "2000+", "2000+"]);
});

test("clock comments, move numbers and the result are dropped: the moves are left", async () => {
  const t = await tokens("1. e4 { [%clk 0:10:00] } 1... e5 { [%clk 0:10:00] } 2. Bc4 { [%clk 0:10:02] } 2... Bc5 { [%clk 0:09:57] } 1-0");
  assert.deepEqual(t.toks, ["e4", "e5", "Bc4", "Bc5"]);
  assert.equal(t.reason, null);
});

test("eval comments and Lichess's ?! marks are dropped too", async () => {
  const t = await tokens("1. e4 { [%eval 0.17] [%clk 0:00:30] } 1... c5?! { [%eval 0.19] [%clk 0:00:30] } 2. Nf3?? { [%eval #-9] } 2... d6!! 3. Bb5+ Bd7 0-1");
  assert.deepEqual(t.toks, ["e4", "c5", "Nf3", "d6", "Bb5+", "Bd7"]);
  assert.equal(t.reason, null);
});

test("only the first 16 plies are kept, with or without comments, however long the game", async () => {
  const sans = "e4 e5 Nf3 Nc6 Bc4 Bc5 b4 Bxb4 c3 Ba5 d4 exd4 O-O dxc3 Qb3 Qf6 e5 Qg6 Nxc3 Nge7".split(" ");
  const plain = sans.map((s, i) => (i % 2 === 0 ? `${i / 2 + 1}. ${s}` : s)).join(" ") + " 1/2-1/2";
  const clocked = sans.map((s, i) => `${Math.floor(i / 2) + 1}${i % 2 === 0 ? "." : "..."} ${s} { [%eval 9.5] [%clk 0:09:5${i % 10}] }`).join(" ") + " 1/2-1/2";
  for (const text of [plain, clocked]) {
    const t = await tokens(text);
    assert.deepEqual(t.toks, sans.slice(0, 16));
    assert.equal(t.reason, null);
  }
});

test("a short game keeps all its moves; castling, promotion, check and mate are moves", async () => {
  assert.deepEqual((await tokens("1. f3 e5 2. g4 Qh4# 0-1")).toks, ["f3", "e5", "g4", "Qh4#"]);
  assert.deepEqual((await tokens("1. e4 O-O-O 2. exd8=Q+ Rxd8 3. O-O Nbd7 4. R1e2 Qxe2 *")).toks, ["e4", "O-O-O", "exd8=Q+", "Rxd8", "O-O", "Nbd7", "R1e2", "Qxe2"]);
});

test("why a game is left out: one reason each, the first that applies", async () => {
  const ok = "1. e4 e5 1-0";
  const rows = await games([
    { movetext: ok },
    { movetext: ok, event: "Rated Bullet tournament https://lichess.org/tournament/abc" },
    { movetext: ok, event: "Rapid swiss https://lichess.org/swiss/abc" },
    { movetext: ok, event: "Rated Classical game" },
    { movetext: ok, event: "Rated UltraBullet game" },
    { movetext: ok, event: "Rated Correspondence game" },
    { movetext: ok, event: "Casual Blitz game" },
    { movetext: "1. e4 e5 *", result: "*" },
    { movetext: ok, termination: "Abandoned" },
    { movetext: ok, termination: "Rules infraction" },
    { movetext: ok, termination: "Time forfeit" },
    { movetext: ok, whiteTitle: "BOT" },
    { movetext: ok, blackTitle: "BOT" },
    { movetext: ok, whiteTitle: "GM", blackTitle: "IM" },
    { movetext: ok, blackElo: null },
    { movetext: "1-0" },
    { movetext: "1. e4 Zz9 1-0" },
    { movetext: "1. e4 (1. d4) e5 1-0" },
  ]);
  assert.deepEqual(
    rows.map((r) => r.reason),
    [null, null, null, null, "event", "event", "event", "no_result", "termination", "termination", null, "bot", "bot", null, "no_rating", "no_moves", "bad_movetext", "bad_movetext"],
  );
});

test("each move is counted in its mover's band, with the result from the mover's side", async () => {
  const src = shard([
    { movetext: "1. e4 e5 2. Nf3 1-0", whiteElo: 1100, blackElo: 2100, result: "1-0" },
    { movetext: "1. e4 e5 1/2-1/2", whiteElo: 1100, blackElo: 1700, result: "1/2-1/2" },
    { movetext: "1. e4 c5 0-1", whiteElo: 1150, blackElo: 2050, result: "0-1" },
    { movetext: "1. d4 0-1", whiteElo: 1500, blackElo: 1500, result: "*" }, // left out
  ]);
  const rows = await query(conn, `select path, band, sum(w) as w, sum(d) as d, sum(l) as l from (${countsSql(`(${gamesSql(src)})`)}) group by all order by path, band`);
  assert.deepEqual(
    rows.map((r) => [r.path, BANDS[Number(r.band)], Number(r.w), Number(r.d), Number(r.l)]),
    [
      ["e4", "0-1199", 1, 1, 1],
      ["e4 c5", "2000+", 1, 0, 0],
      ["e4 e5", "1600-1999", 0, 1, 0],
      ["e4 e5", "2000+", 0, 0, 1],
      ["e4 e5 Nf3", "0-1199", 1, 0, 0],
    ],
  );
});

// ---- the whole local pipeline on a tiny parquet file ----------------------------------------

test("a shard end to end: counted once, transpositions added up, pruned, top moves first", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bp-import-"));
  const file = path.join(dir, "tiny.parquet");
  // 3 games reach the same position by Nf3-then-g3, 2 by g3-then-Nf3; then Bg2 ×4 and c4 ×1.
  const viaNf3 = (last: string, result = "1-0"): Game => ({ movetext: `1. Nf3 d5 2. g3 Nf6 3. ${last} ${result}`, result });
  const viaG3 = (last: string, result = "1-0"): Game => ({ movetext: `1. g3 Nf6 2. Nf3 d5 3. ${last} ${result}`, result });
  const list = [viaNf3("Bg2"), viaNf3("Bg2", "0-1"), viaNf3("c4", "1/2-1/2"), viaG3("Bg2"), viaG3("Bg2"), { movetext: "1. e4 Ke7 1-0" }, { movetext: "1. e4 e5 *", result: "*" }];
  await conn.run(`copy ${shard(list)} to '${sqlPath(file)}' (format parquet)`);

  const work: Work = await openWork(":memory:", "1GB");
  try {
    const first = await countShard(work, file);
    assert.deepEqual([first.games, first.kept, first.reasons, first.skipped], [7, 6, { no_result: 1 }, false]);
    const again = await countShard(work, file);
    assert.deepEqual([again.skipped, again.games, again.kept, again.id], [true, 7, 6, first.id]);
    const [{ rows }] = (await query(work.conn, "select count(*) as rows from counts")) as [{ rows: number }];

    const replay = await replayNew(work);
    assert.equal(replay.illegal, 1, "e4 Ke7 can't be played");
    assert.equal((await replayNew(work)).paths, 0, "nothing is replayed twice");
    assert.equal(Number((await query(work.conn, "select count(*) as rows from counts"))[0]!.rows), Number(rows), "a second count added nothing");

    await buildPositions(work);
    const pruned = (await query(work.conn, `select * from (${prunedSql("true", 5, 8)}) order by fen`)) as { fen: string; band: number; total: number; all_moves: number; moves: { uci: string; san: string; w: number; d: number; l: number }[] }[];
    // With at least 5 games: the start position (6 games; its moves Nf3 ×3, g3 ×2, e4 ×1) and
    // the position both move orders reach (5 games).
    assert.equal(pruned.length, 2);
    const [reached, start] = pruned as [(typeof pruned)[0], (typeof pruned)[0]];
    assert.equal(start.fen, "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -");
    assert.deepEqual(start.moves.map((m) => [m.san, Number(m.w) + Number(m.d) + Number(m.l)]), [["Nf3", 3], ["g3", 2], ["e4", 1]]);
    assert.equal(reached.fen, "rnbqkb1r/ppp1pppp/5n2/3p4/8/5NP1/PPPPPP1P/RNBQKB1R w KQkq -");
    assert.equal(Number(reached.total), 5);
    assert.deepEqual(reached.moves.map((m) => [m.uci, m.san, Number(m.w), Number(m.d), Number(m.l)]), [["f1g2", "Bg2", 3, 0, 1], ["c2c4", "c4", 0, 1, 0]]);
    // `top` cuts the list of moves, never the total.
    const [top1] = (await query(work.conn, `select * from (${prunedSql("true", 5, 1)}) where fen like 'rnbqkb1r/%'`)) as typeof pruned;
    assert.equal(top1!.moves.length, 1);
    assert.equal(Number(top1!.total), 5);
    assert.equal(Number(top1!.all_moves), 2);
  } finally {
    work.conn.closeSync();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
