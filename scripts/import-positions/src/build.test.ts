import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DuckDBInstance, type DuckDBConnection } from "@duckdb/node-api";
import { Stop, buildShard, closeMain, openMain, prunedRows, shardWorkName, totals, type Stage } from "./build.js";
import { sqlPath } from "./paths.js";
import { query } from "./pipeline.js";
import { documentsOf } from "./publish.js";

// The full build on tiny parquet files: shard after shard into one table, and a build that
// is stopped at any point and started again ends with exactly the same table.

interface Game {
  movetext: string;
  result?: string;
  whiteElo?: number;
  blackElo?: number;
}

let root: string;
let writer: DuckDBConnection;
before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "bp-build-"));
  writer = await (await DuckDBInstance.create(":memory:")).connect();
});
after(() => {
  writer.closeSync();
  fs.rmSync(root, { recursive: true, force: true });
});

async function writeShard(name: string, games: Game[]): Promise<string> {
  const file = path.join(root, name);
  const rows = games.map(
    (g, i) => `('Rated Blitz game', 'https://lichess.org/${name}${i}', '${g.result ?? "1-0"}', null::varchar, null::varchar, ${g.whiteElo ?? 1500}::smallint, ${g.blackElo ?? 1500}::smallint, 'Normal', '${g.movetext} ${g.result ?? "1-0"}')`,
  );
  await writer.run(`copy (select * from (values ${rows.join(", ")}) as t(Event, Site, Result, WhiteTitle, BlackTitle, WhiteElo, BlackElo, Termination, movetext)) to '${sqlPath(file)}' (format parquet)`);
  return file;
}

const times = (n: number, g: Game): Game[] => Array.from({ length: n }, () => g);
// 30 games: the start position has 30 moves by 1500-rated players.
const A: Game[] = [
  ...times(12, { movetext: "1. e4 e5 2. Nf3 Nc6 3. Bb5 a6" }),
  ...times(8, { movetext: "1. e4 c5 2. Nf3 d6", result: "0-1" }),
  ...times(6, { movetext: "1. Nf3 d5 2. g3 Nf6 3. Bg2", result: "1/2-1/2" }),
  ...times(3, { movetext: "1. g3 Nf6 2. Nf3 d5 3. Bg2", whiteElo: 2100, blackElo: 1100 }),
  { movetext: "1. e4 Ke7" }, // can't be played
];
const B: Game[] = [
  ...times(15, { movetext: "1. e4 e5 2. Nf3 Nc6 3. Bc4 Bc5", result: "0-1" }),
  ...times(7, { movetext: "1. d4 d5 2. c4 e6" }),
  ...times(5, { movetext: "1. g3 Nf6 2. Nf3 d5 3. c4", result: "1/2-1/2" }),
  { movetext: "1. e4 e5 2. Ke2 Ke7 3. Ke1 Ke8", whiteElo: 900, blackElo: 950 },
];

const newDir = (name: string) => fs.mkdtempSync(path.join(root, `${name}-`));

// Everything a build leaves behind that must not depend on how often it was stopped.
async function snapshot(dir: string) {
  const main = await openMain(dir, "1GB");
  try {
    return {
      merged: await query(main.conn, "select * from merged order by all"),
      shards: await query(main.conn, "select file, id, month, games, kept, reasons, sequences, refused, rows_after, positions_after from shards order by id"),
      files: fs.readdirSync(dir).filter((f) => f.startsWith("shard-")),
    };
  } finally {
    closeMain(main);
  }
}

test("two shards, one after the other: counts added up, each logged once, its own file removed", async () => {
  const [a, b] = [await writeShard("a.parquet", A), await writeShard("b.parquet", B)];
  const dir = newDir("plain");
  const first = await buildShard(a, { dir, memoryLimit: "1GB", month: "2025-01" });
  assert.deepEqual([first.skipped, first.games, first.kept, first.refused, first.positions], [false, 30, 30, 1, 2]);
  assert.equal(fs.existsSync(path.join(dir, shardWorkName(a))), false);
  const second = await buildShard(b, { dir, memoryLimit: "1GB", month: "2025-02" });
  assert.equal(second.skipped, false);

  const s = await snapshot(dir);
  assert.deepEqual(s.shards.map((r) => [r.file, Number(r.id), r.month, Number(r.kept)]), [["a.parquet", 0, "2025-01", 30], ["b.parquet", 1, "2025-02", 28]]);
  assert.deepEqual(s.files, []);
  // The start position, 1200-1599 band: e4 12 + 8 + 1 from A and 15 + 0 from B (the 900-rated
  // game is another band), all with their results from White's side.
  const start = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -";
  const e4 = s.merged.find((r) => r.fen === start && r.uci === "e2e4" && Number(r.band) === 1)!;
  assert.deepEqual([Number(e4.w), Number(e4.d), Number(e4.l)], [13, 0, 23]);
  // Two move orders, two shards, one position: Nf3-g3 (A, 6) and g3-Nf3 (B, 5) by 1500s.
  const reached = "rnbqkb1r/ppp1pppp/5n2/3p4/8/5NP1/PPPPPP1P/RNBQKB1R w KQkq -";
  assert.deepEqual(
    s.merged.filter((r) => r.fen === reached && Number(r.band) === 1).map((r) => [r.uci, Number(r.w), Number(r.d), Number(r.l)]),
    [["c2c4", 0, 5, 0], ["f1g2", 0, 6, 0]],
  );

  // A shard that is in is never counted again.
  const again = await buildShard(a, { dir, memoryLimit: "1GB" });
  assert.deepEqual([again.skipped, again.kept, again.positions], [true, 30, first.positions]);
  assert.deepEqual(await snapshot(dir), s);

  const main = await openMain(dir, "1GB");
  try {
    const t = await totals(main);
    assert.deepEqual([t.shards, t.games, t.kept, t.positions], [2, 58, 58, second.positions]);
    // The pruned set: only positions with enough games, their moves most played first.
    const pruned = await prunedRows(main.conn, 20, 2);
    assert.deepEqual(pruned.map((r) => `${r.fen}|${r.band}`), pruned.map((r) => `${r.fen}|${r.band}`).sort(), "ordered by position, then band");
    assert.equal(pruned.length, second.positions);
    const p = pruned.find((r) => r.fen === start)!;
    assert.equal(Number(p.total), 54);
    assert.deepEqual(p.moves.map((m) => [m.uci, Number(m.w) + Number(m.d) + Number(m.l)]), [["e2e4", 36], ["d2d4", 7]]);
  } finally {
    closeMain(main);
  }
});

test("stopped at any point and started again: the same table as a build that was never stopped", async () => {
  const [a, b] = [await writeShard("a.parquet", A), await writeShard("b.parquet", B)];
  const plain = newDir("reference");
  await buildShard(a, { dir: plain, memoryLimit: "1GB", month: "m1" });
  await buildShard(b, { dir: plain, memoryLimit: "1GB", month: "m2" });
  const want = await snapshot(plain);

  for (const stage of ["counted", "replayed", "merging", "merged"] as Stage[]) {
    for (const victim of [a, b]) {
      const dir = newDir(`crash-${stage}`);
      const crash = (file: string) => ({
        dir,
        memoryLimit: "1GB",
        month: file === a ? "m1" : "m2",
        at: (s: Stage) => {
          if (file === victim && s === stage) throw new Error(`crash at ${stage}`);
        },
      });
      let crashed = 0;
      for (const file of [a, b]) {
        try {
          await buildShard(file, crash(file));
        } catch (err) {
          assert.match(String(err), /crash at/);
          crashed++;
          // The shard is in the log only if the crash came after the commit.
          const main = await openMain(dir, "1GB");
          const logged = (await query(main.conn, `select 1 from shards where file = '${path.basename(file)}'`)).length;
          closeMain(main);
          assert.equal(logged, stage === "merged" ? 1 : 0, `${stage}: logged`);
          // Start again, with nothing in the way this time.
          await buildShard(file, { dir, memoryLimit: "1GB", month: file === a ? "m1" : "m2" });
        }
      }
      assert.equal(crashed, 1);
      assert.deepEqual(await snapshot(dir), want, `crash at ${stage} of ${path.basename(victim)}`);
    }
  }
});

test("a shard that would take the set over the budget is not added", async () => {
  const [a, b] = [await writeShard("a.parquet", A), await writeShard("b.parquet", B)];
  const dir = newDir("budget");
  // A alone keeps 2 positions (~716 bytes); with B there are more.
  const first = await buildShard(a, { dir, memoryLimit: "1GB", budgetMb: (2.5 * 358) / 1024 ** 2 });
  assert.equal(first.positions, 2);
  const before = await snapshot(dir);
  await assert.rejects(
    buildShard(b, { dir, memoryLimit: "1GB", budgetMb: (2.5 * 358) / 1024 ** 2 }),
    (err) => err instanceof Stop && err.reason === "budget" && /not added/.test(err.message),
  );
  const afterStop = await snapshot(dir);
  assert.deepEqual(afterStop.merged, before.merged);
  assert.deepEqual(afterStop.shards, before.shards);
  // With room, the same shard goes in, from its own file that was kept.
  assert.deepEqual(afterStop.files, [shardWorkName(b)]);
  const ok = await buildShard(b, { dir, memoryLimit: "1GB" });
  assert.ok(ok.positions > 2);
});

// The published numbers are read as "from the side to move" (chunk F's panel). White-to-move
// positions can't tell that apart from "from White's side"; a black-to-move one can.
test("a black-to-move position: w / d / l are Black's results, in Black's band, down to the published document", async () => {
  const games: Game[] = [
    // Black (1500) answers 1. e4 with e5: Black wins 14, White wins 6.
    ...times(14, { movetext: "1. e4 e5", result: "0-1" }),
    ...times(6, { movetext: "1. e4 e5", result: "1-0" }),
    // ... and with c5: Black wins 3, 5 draws.
    ...times(3, { movetext: "1. e4 c5", result: "0-1" }),
    ...times(5, { movetext: "1. e4 c5", result: "1/2-1/2" }),
    // A 2100-rated Black against a 1500 White: Black's move belongs to the 2000+ band.
    ...times(21, { movetext: "1. e4 e6", result: "0-1", whiteElo: 1500, blackElo: 2100 }),
    ...times(4, { movetext: "1. e4 e6", result: "1-0", whiteElo: 1500, blackElo: 2100 }),
  ];
  const file = await writeShard("black.parquet", games);
  const dir = newDir("black");
  await buildShard(file, { dir, memoryLimit: "1GB", month: "2025-03" });
  const main = await openMain(dir, "1GB");
  try {
    const docs = documentsOf(await prunedRows(main.conn, 20, 8));
    const afterE4 = docs.find((d) => d._id === "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq -")!;
    assert.deepEqual(JSON.parse(JSON.stringify(afterE4.bands)), {
      "1200-1599": { total: 28, moves: [["e7e5", 14, 0, 6], ["c7c5", 3, 5, 0]] },
      "2000+": { total: 25, moves: [["e7e6", 21, 0, 4]] },
    });
    // The same games from White's side, at the start position: White (always 1500) lost 38.
    const start = docs.find((d) => d._id === "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -")!;
    assert.deepEqual(JSON.parse(JSON.stringify(start.bands)), { "1200-1599": { total: 53, moves: [["e2e4", 10, 5, 38]] } });
  } finally {
    closeMain(main);
  }
});
