import { DuckDBInstance } from "@duckdb/node-api";
import { sqlPath } from "./paths.js";

// CLAUDE.md §9 step 1: before anything is built on a shard, print what is really in it.
// The schema, three sample rows, and the values of the columns the filter reads.
//
//   npm run inspect -- data\2025-09-train-00061-of-00062.parquet
//
// Read-only: an in-memory DuckDB, nothing is written.

const file = process.argv[2];
if (!file) {
  console.error("usage: npm run inspect -- <shard.parquet>");
  process.exit(1);
}
const src = `read_parquet('${sqlPath(file)}')`;

const db = await DuckDBInstance.create(":memory:", { memory_limit: "4GB" });
const conn = await db.connect();
const rows = async (sql: string) => (await conn.runAndReadAll(sql)).getRowObjectsJson();

console.log("== schema");
console.table(await rows(`select column_name, column_type from (describe select * from ${src})`));

console.log("== rows and row groups");
console.table(
  await rows(`select count(distinct row_group_id) as row_groups, sum(row_group_num_rows) / count(distinct column_id) as rows from parquet_metadata('${sqlPath(file)}')`),
);

console.log("== 3 sample rows (movetext cut at 300 characters)");
for (const r of await rows(`select * replace (left(movetext, 300) as movetext) from ${src} limit 3`)) console.log(r);

console.log("== dates");
console.table(await rows(`select min(UTCDate) as first, max(UTCDate) as last from ${src}`));

for (const col of ["Event", "Result", "Termination"]) {
  console.log(`== ${col} (tournament URLs cut off)`);
  console.table(
    await rows(
      `select regexp_replace(${col}, ' https?://.*$', '') as value, count(*) as games from ${src} group by all order by games desc limit 20`,
    ),
  );
}

console.log("== titles (BOT matters: bots are left out)");
console.table(await rows(`select WhiteTitle as title, count(*) as games from ${src} group by all order by games desc limit 12`));

console.log("== ratings");
console.table(
  await rows(
    `select count(*) filter (WhiteElo is null or BlackElo is null) as missing, min(least(WhiteElo, BlackElo)) as lowest, max(greatest(WhiteElo, BlackElo)) as highest, round(avg(WhiteElo)) as mean_white from ${src}`,
  ),
);

console.log("== movetext flavours");
console.table(
  await rows(
    `select count(*) as games, count(*) filter (contains(movetext, '[%eval')) as with_eval, count(*) filter (contains(movetext, '[%clk')) as with_clock, count(*) filter (movetext is null or movetext = '') as empty, round(avg(length(movetext))) as mean_chars from ${src}`,
  ),
);

conn.closeSync();
