import fs from "node:fs";
import path from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { MongoClient, type Document } from "mongodb";
import { MongoMemoryServer } from "mongodb-memory-server";
import { MIN_POSITION_GAMES, TOP_MOVES } from "./config.js";
import { OUT_DIR, SPILL_DIR, WORK_DIR } from "./paths.js";
import { MEMORY_LIMIT, prunedSql } from "./pipeline.js";
import { byPosition, shapeA, shapeB, shapeC, type PrunedRow } from "./shapes.js";

// Stage 4 chunk B: what does the pruned set weigh in MongoDB, in each of the three shapes?
//
//   npm run sizes                 (after npm run measure; reads work\measure.duckdb)
//   npm run sizes -- --min 30     (another pruning threshold)
//
// It loads the real pruned documents into a LOCAL, throwaway MongoDB (the same in-memory
// server and version the backend's tests use, 8.0.34) and reads $collStats. Atlas M0's quota
// counts `size` (the documents, uncompressed) + `totalIndexSize`, so that sum is the number.
// Nothing here touches Atlas.

const arg = (name: string, fallback: number) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? Number(process.argv[i + 1]) : fallback;
};
const min = arg("min", MIN_POSITION_GAMES);
const top = arg("top", TOP_MOVES);
const BUDGET_MB = 300;
const MB = 1024 * 1024;

const duck = await DuckDBInstance.create(path.join(WORK_DIR, "measure.duckdb"), { access_mode: "READ_ONLY", memory_limit: MEMORY_LIMIT, temp_directory: SPILL_DIR });
const conn = await duck.connect();
const json = async (sql: string) => (await conn.runAndReadAll(sql)).getRowObjectsJson() as Record<string, unknown>[];
const [{ games }] = (await json("select sum(kept) as games from shards")) as [{ games: number }];
const rows = (await json(`select fen, band, total, moves from (${prunedSql("true", min, top)}) order by fen, band`)) as unknown as PrunedRow[];
conn.closeSync();
console.log(`${rows.length.toLocaleString()} positions (in a band) with at least ${min} games, top ${top} moves, from ${Number(games).toLocaleString()} games`);

const server = await MongoMemoryServer.create();
const client = await MongoClient.connect(server.getUri());
const db = client.db("sizes");

async function measure(name: string, docs: Document[]) {
  const col = db.collection(name);
  // Sorted by _id, in batches of 1,000: how the real upload will insert them.
  docs.sort((a, b) => (a._id < b._id ? -1 : a._id > b._id ? 1 : 0));
  for (let i = 0; i < docs.length; i += 1000) await col.insertMany(docs.slice(i, i + 1000), { ordered: true });
  // The index and on-disk sizes are only known after a checkpoint (WiredTiger writes one a
  // minute by itself); fsync forces one now. Without it both read 0.
  await client.db("admin").command({ fsync: 1 });
  const [s] = await col.aggregate<{ storageStats: { count: number; size: number; avgObjSize: number; totalIndexSize: number; storageSize: number } }>([{ $collStats: { storageStats: {} } }]).toArray();
  const { count, size, avgObjSize, totalIndexSize, storageSize } = s!.storageStats;
  const quotaBytes = size + totalIndexSize;
  return {
    shape: name,
    documents: count,
    data_mb: +(size / MB).toFixed(2),
    index_mb: +(totalIndexSize / MB).toFixed(2),
    counted_mb: +(quotaBytes / MB).toFixed(2),
    bytes_per_document: Math.round(avgObjSize),
    counted_bytes_per_position: Math.round(quotaBytes / rows.length),
    on_disk_mb: +(storageSize / MB).toFixed(2),
    positions_in_300_mb: Math.floor((BUDGET_MB * MB) / (quotaBytes / rows.length)),
  };
}

const result = [
  await measure("A", rows.map(shapeA)),
  await measure("B", rows.map(shapeB)),
  await measure("C", [...byPosition(rows)].map(shapeC)),
];
console.table(result);

await client.close();
await server.stop();
fs.mkdirSync(OUT_DIR, { recursive: true });
const out = path.join(OUT_DIR, `sizes-min${min}.json`);
fs.writeFileSync(out, JSON.stringify({ at: new Date().toISOString(), games: Number(games), min, top, positions: rows.length, shapes: result }, null, 2));
console.log(`written: ${out}`);
