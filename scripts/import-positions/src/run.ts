import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MIN_POSITION_GAMES, REFERENCE_BUDGET_MB } from "./config.js";
import { ArgError, countFlag, rejectUnknownFlags } from "./args.js";
import { Stop, buildShard, closeMain, freeDiskGb, guard, isDone, openMain, totals } from "./build.js";
import { ensureShard } from "./download.js";
import { DATA_DIR, OUT_DIR, WORK_DIR } from "./paths.js";
import { PLAN, localName } from "./shards.js";

// Stage 4 chunk C: the full local build.
//
//   npm run positions                      (every shard of shards.ts that isn't in yet)
//   npm run positions -- --stop-after 1    (at most that many new shards, then stop)
//
// Per shard: download (checked against the dataset's checksum) → count → replay → merge →
// delete the shard. One line after each with the running totals. It stops by itself, and can
// simply be started again, when the set would pass the budget, the disk has under 4 GB free
// or Windows is nearly out of memory. Local files only: nothing here talks to MongoDB.

// A wrong flag stops here (exit code 1): it must never mean "run everything".
let stopAfter: number;
try {
  rejectUnknownFlags(process.argv.slice(2), ["stop-after"]);
  stopAfter = countFlag(process.argv.slice(2), "stop-after", Infinity);
} catch (err) {
  if (!(err instanceof ArgError)) throw err;
  console.error(err.message);
  process.exit(1);
}
const started = Date.now();
const minutes = (ms: number) => `${(ms / 60_000).toFixed(1)} min`;
const stamp = () => new Date().toTimeString().slice(0, 8);
const log = (line: string) => console.log(`[${stamp()}] ${line}`);

fs.mkdirSync(WORK_DIR, { recursive: true });
fs.mkdirSync(OUT_DIR, { recursive: true });
const logFile = path.join(OUT_DIR, "build-log.jsonl");

log(`plan: ${PLAN.length} shards, positions kept at >= ${MIN_POSITION_GAMES} games, budget ${REFERENCE_BUDGET_MB} MB`);
for (const s of PLAN) console.log(`  ${localName(s)}`);

let added = 0;
let exitCode = 0;
try {
  for (const [i, planned] of PLAN.entries()) {
    const name = localName(planned);
    const file = path.join(DATA_DIR, name);
    const label = `${i + 1}/${PLAN.length} ${name}`;

    const main = await openMain();
    const done = await isDone(main, file);
    closeMain(main);
    if (done) {
      log(`${label}: already in`);
      // A run that stopped right after the merge left the shard on disk.
      fs.rmSync(file, { force: true });
      continue;
    }
    if (added >= stopAfter) {
      log(`stopped after ${added} new shard(s), as asked`);
      break;
    }

    guard(WORK_DIR);
    const shardStarted = Date.now();
    const dl = await ensureShard(planned, (have, total) => log(`${label}: downloaded ${Math.round(have / 1024 ** 2)} of ${Math.round(total / 1024 ** 2)} MB`));
    log(`${label}: ${dl.downloaded ? `downloaded ${Math.round(dl.bytes / 1024 ** 2)} MB in ${dl.seconds} s` : "already on disk"}, checksum ok`);

    const r = await buildShard(file, {
      month: planned.month,
      at: (stage) => {
        log(`${label}: ${stage}`);
        if (stage !== "merging") guard(WORK_DIR);
      },
      onReplayProgress: (doneSeq, total) => {
        log(`${label}: replayed ${doneSeq.toLocaleString()} of ${total.toLocaleString()}`);
        guard(WORK_DIR);
      },
    });
    fs.rmSync(file, { force: true });
    added++;

    const main2 = await openMain();
    const t = await totals(main2);
    closeMain(main2);
    const status = {
      at: new Date().toISOString(),
      shard: name,
      games: r.games,
      kept: r.kept,
      sequences: r.sequences,
      refused: r.refused,
      totalKept: t.kept,
      mergedRows: r.rows,
      positions: r.positions,
      estimatedMb: +r.estimatedMb.toFixed(1),
      diskFreeGb: +freeDiskGb(WORK_DIR).toFixed(1),
      memoryFreeMb: Math.round(os.freemem() / 1024 ** 2),
      shardMinutes: +((Date.now() - shardStarted) / 60_000).toFixed(1),
      elapsedMinutes: +((Date.now() - started) / 60_000).toFixed(1),
    };
    fs.appendFileSync(logFile, JSON.stringify(status) + "\n");
    log(
      `== ${label} IN: ${r.kept.toLocaleString()} of ${r.games.toLocaleString()} games kept (total ${t.kept.toLocaleString()}) · ` +
        `positions >= ${MIN_POSITION_GAMES}: ${r.positions.toLocaleString()} · shape C ~${status.estimatedMb} MB of ${REFERENCE_BUDGET_MB} · ` +
        `disk free ${status.diskFreeGb} GB · memory free ${status.memoryFreeMb} MB · this shard ${minutes(Date.now() - shardStarted)} · elapsed ${minutes(Date.now() - started)}`,
    );
  }
} catch (err) {
  if (err instanceof Stop) {
    log(`STOPPED (${err.reason}): ${err.message}. Nothing is lost: start it again to continue.`);
    exitCode = 2;
  } else {
    throw err;
  }
}

const main = await openMain();
const t = await totals(main);
closeMain(main);
log(
  `in so far: ${t.shards} shards, ${t.games.toLocaleString()} games read, ${t.kept.toLocaleString()} kept, ${t.rows.toLocaleString()} rows, ` +
    `${t.positions.toLocaleString()} positions, shape C ~${t.estimatedMb.toFixed(1)} MB · elapsed ${minutes(Date.now() - started)}`,
);
process.exit(exitCode);
