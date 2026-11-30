import fs from "node:fs";
import path from "node:path";
import { MongoClient } from "mongodb";
import { MongoMemoryServer } from "mongodb-memory-server";
import { BANDS, BYTES_PER_POSITION, MIN_POSITION_GAMES, REFERENCE_BUDGET_MB, TOP_MOVES } from "./config.js";
import { closeMain, openMain, prunedRows, totals } from "./build.js";
import { OUT_DIR } from "./paths.js";
import { query } from "./pipeline.js";
import { byPosition, shapeC } from "./shapes.js";

// Stage 4 chunk C, the last step: what the finished local set is, and what it will weigh.
//
//   npm run final        (after npm run positions)
//
// Reads work\positions.duckdb, prunes (>= 20 games in a band, top 8 moves), builds the real
// documents and loads them into a LOCAL throwaway MongoDB (the tests' in-memory server) to
// read `size + totalIndexSize`, which is what Atlas M0 counts. Nothing here touches Atlas.

const MB = 1024 * 1024;
const main = await openMain();
const t = await totals(main);
const shards = await query(main.conn, "select file, month, games, kept, sequences, refused, positions_after from shards order by id");
const byBand = (
  await query(main.conn, `select band, count(*) as positions, sum(total) as games from (select fen, band, sum(w + d + l) as total from merged group by fen, band having sum(w + d + l) >= ${MIN_POSITION_GAMES}) group by band order by band`)
).map((r) => ({ band: BANDS[Number(r.band)], positions: Number(r.positions), moves_counted: Number(r.games) }));
const [mass] = await query(main.conn, "select sum(w + d + l) as n from merged");
const rows = await prunedRows(main.conn);
closeMain(main);

const moves = rows.reduce((n, r) => n + r.moves.length, 0);
console.log(`${t.shards} shards · ${t.games.toLocaleString()} games read, ${t.kept.toLocaleString()} kept · ${rows.length.toLocaleString()} positions (in a band) with >= ${MIN_POSITION_GAMES} games, ${moves.toLocaleString()} moves (top ${TOP_MOVES})`);
console.table(byBand);

const server = await MongoMemoryServer.create();
const client = await MongoClient.connect(server.getUri());
const col = client.db("final").collection<{ _id: string }>("positionStats");
let documents = 0;
let batch: { _id: string }[] = [];
// Sorted by _id, in batches of 1,000: how the upload will insert them.
for (const group of byPosition(rows)) {
  batch.push(shapeC(group));
  if (batch.length === 1000) {
    await col.insertMany(batch, { ordered: true });
    documents += batch.length;
    batch = [];
  }
}
if (batch.length > 0) {
  await col.insertMany(batch, { ordered: true });
  documents += batch.length;
}
// The index size is only known after a checkpoint; fsync forces one.
await client.db("admin").command({ fsync: 1 });
const [s] = await col.aggregate<{ storageStats: { count: number; size: number; totalIndexSize: number; storageSize: number } }>([{ $collStats: { storageStats: {} } }]).toArray();
const { size, totalIndexSize, storageSize } = s!.storageStats;
await client.close();
await server.stop();

const counted = size + totalIndexSize;
const result = {
  at: new Date().toISOString(),
  shards: t.shards,
  gamesRead: t.games,
  gamesKept: t.kept,
  mergedRows: t.rows,
  positions: rows.length,
  moves,
  coveredPct: +((100 * byBand.reduce((n, b) => n + b.moves_counted, 0)) / Number(mass!.n)).toFixed(1),
  documents,
  dataMb: +(size / MB).toFixed(1),
  indexMb: +(totalIndexSize / MB).toFixed(1),
  countedMb: +(counted / MB).toFixed(1),
  budgetMb: REFERENCE_BUDGET_MB,
  bytesPerPosition: Math.round(counted / rows.length),
  bytesPerPositionAssumed: BYTES_PER_POSITION,
  onDiskMb: +(storageSize / MB).toFixed(1),
  byBand,
  perShard: shards,
};
console.table([{ documents, data_mb: result.dataMb, index_mb: result.indexMb, counted_mb: result.countedMb, budget_mb: REFERENCE_BUDGET_MB, bytes_per_position: result.bytesPerPosition, on_disk_mb: result.onDiskMb }]);
fs.mkdirSync(OUT_DIR, { recursive: true });
const out = path.join(OUT_DIR, "final.json");
fs.writeFileSync(out, JSON.stringify(result, null, 2));
console.log(`written: ${out}`);
if (counted / MB > REFERENCE_BUDGET_MB) {
  console.error(`OVER BUDGET: ${result.countedMb} MB of ${REFERENCE_BUDGET_MB}. This set must not be published.`);
  process.exit(2);
}
