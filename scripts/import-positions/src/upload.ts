import { MongoClient, type Db } from "mongodb";
import { ArgError, hasFlag, rejectUnknownFlags } from "./args.js";
import { closeMain, openMain, prunedRows, totals } from "./build.js";
import { REFERENCE_BUDGET_MB } from "./config.js";
import { query } from "./pipeline.js";
import {
  PublishError,
  UPLOAD_SOCKET_TIMEOUT_MS,
  check,
  describeSet,
  docFromCounts,
  documentsOf,
  dropSet,
  markReady,
  publish,
  publishWithRetries,
  safeMessage,
  spotCheck,
  verify,
  type Found,
  type PositionDoc,
  type SetInfo,
  uploadTimeouts,
} from "./publish.js";

// Stage 4 chunk D: the finished local set (work\positions.duckdb) → positionStats in Atlas.
//
//   npm run upload                 the full upload: resumes by itself, retries by itself,
//                                  verifies, and only then marks the set "ready"
//   npm run upload -- --check      read-only: what positionStats and referenceMeta hold now
//   npm run upload -- --trial      ~10 MB of documents in and out again, with and without
//                                  network compression, timed
//   npm run upload -- --reset      DELETES positionStats and its marker (a half-finished
//                                  upload). A set marked "ready" also needs --even-if-ready
//   ... --zlib                     ask for network compression (the trial of 30 Nov 2026 found
//                                  it no faster: 48 s against 42 s for 10 MB, so it is off)
//
// The connection string is MONGODB_URI from backend\.env (npm passes it with --env-file).
// It is never printed, and error messages have anything that looks like one taken out.

const MB = 1024 * 1024;
const TRIAL_BYTES = 10 * MB;
const argv = process.argv.slice(2);
const started = Date.now();
const stamp = () => new Date().toTimeString().slice(0, 8);
const log = (line: string) => console.log(`[${stamp()}] ${line}`);
const minutes = (ms: number) => `${(ms / 60_000).toFixed(1)} min`;

// Verification runs one aggregation over every document: it may be silent for longer than a
// batch, so only the upload itself gets the short socket timeout.
const SLOW_READ_TIMEOUT_MS = 10 * 60_000;

function connector(zlib: boolean, socketTimeoutMs = SLOW_READ_TIMEOUT_MS) {
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new PublishError("MONGODB_URI is not set. Run this with `npm run upload` from scripts\\import-positions: it reads backend\\.env.");
  return async () => {
    // zlib: the driver offers to compress what it sends (built into Node, no extra package).
    // Whether the server took the offer isn't visible from here.
    const client = await MongoClient.connect(uri, { appName: "blunderprint-import-positions", ...uploadTimeouts(socketTimeoutMs), ...(zlib ? { compressors: ["zlib"] } : {}) });
    return { db: client.db(), close: () => client.close() };
  };
}

async function withDb<T>(zlib: boolean, fn: (db: Db) => Promise<T>): Promise<T> {
  const c = await connector(zlib)();
  try {
    return await fn(c.db);
  } finally {
    await c.close().catch(() => undefined);
  }
}

function describeFound(f: Found): string[] {
  const m = f.referenceMeta.marker;
  return [
    `positionStats: ${f.positionStats.exists ? `${f.positionStats.documents.toLocaleString()} documents` : "does not exist"}`,
    `referenceMeta: ${f.referenceMeta.exists ? `${f.referenceMeta.documents.toLocaleString()} documents` : "does not exist"}` +
      (m ? ` · marker: ${m.status}, set ${m.setId}, ${m.documents.toLocaleString()} documents expected, started ${m.startedAt.toISOString()}` : " · no marker"),
  ];
}

// The local set: every pruned position as its document, and what the set is.
async function loadSet(): Promise<{ docs: PositionDoc[]; info: SetInfo }> {
  const main = await openMain();
  try {
    const t = await totals(main);
    if (t.shards === 0) throw new PublishError("work\\positions.duckdb holds no shards: run `npm run positions` first.");
    const shards = (await query(main.conn, "select file from shards order by id")).map((r) => String(r.file));
    const docs = documentsOf(await prunedRows(main.conn));
    return { docs, info: describeSet(docs, { shards, gamesRead: t.games, gamesKept: t.kept }) };
  } finally {
    closeMain(main);
  }
}

// Five documents built a second way, straight from the rows of `merged` (not through the
// pruning query): the start position, the position after 1. e4, the first and last _id, and
// one position that has exactly the minimum number of games in a band.
async function spotDocuments(docs: readonly PositionDoc[]): Promise<{ expected: PositionDoc[]; problems: string[] }> {
  const start = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -";
  const afterE4 = "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq -";
  let smallest = Infinity;
  for (const d of docs) for (const b of Object.values(d.bands)) smallest = Math.min(smallest, b.total);
  const edge = docs.find((d) => Object.values(d.bands).some((b) => b.total === smallest));
  const ids = [...new Set([start, afterE4, docs[0]!._id, docs.at(-1)!._id, edge!._id])];
  const main = await openMain();
  try {
    const rows = (await query(main.conn, `select fen, band, uci, w, d, l from merged where fen in (${ids.map((id) => `'${id.replaceAll("'", "''")}'`).join(", ")})`)) as unknown as {
      fen: string;
      band: number;
      uci: string;
      w: number;
      d: number;
      l: number;
    }[];
    const expected: PositionDoc[] = [];
    const problems: string[] = [];
    for (const id of ids) {
      const doc = docFromCounts(
        id,
        rows.filter((r) => r.fen === id),
      );
      if (!doc) problems.push(`"${id}" is not a kept position locally`);
      else expected.push(doc);
    }
    return { expected, problems };
  } finally {
    closeMain(main);
  }
}

const median = (ms: number[]) => [...ms].sort((a, b) => a - b)[Math.floor(ms.length / 2)] ?? 0;
// A batch that took over 3× the median and over a second: what Atlas's throttle (a one-second
// cooldown) would look like.
const slowBatches = (ms: number[]) => ms.filter((t) => t > 1000 && t > 3 * median(ms)).length;

async function runCheck(): Promise<void> {
  for (const line of describeFound(await withDb(false, check))) log(line);
}

async function runReset(): Promise<void> {
  await withDb(false, async (db) => {
    const found = await check(db);
    for (const line of describeFound(found)) log(line);
    if (found.referenceMeta.marker?.status === "ready" && !hasFlag(argv, "even-if-ready")) {
      throw new PublishError("this set is marked ready: the site may be reading it. Add --even-if-ready to delete it anyway.");
    }
    await dropSet(db);
    log("deleted. Now:");
    for (const line of describeFound(await check(db))) log(line);
  });
}

async function runTrial(): Promise<void> {
  const { docs } = await loadSet();
  const part: PositionDoc[] = [];
  let bytes = 0;
  // An even spread over the set, so the trial's documents are typical ones.
  const step = Math.max(1, Math.floor(docs.length / 15_000));
  for (let i = 0; i < docs.length && bytes < TRIAL_BYTES; i += step) {
    part.push(docs[i]!);
    bytes += JSON.stringify(docs[i]).length;
  }
  const info = describeSet(part, { shards: ["trial"], gamesRead: 0, gamesKept: 0 });
  log(`trial set: ${part.length.toLocaleString()} documents, ${(info.dataBytes / MB).toFixed(1)} MB of BSON (set ${info.setId}); the full set has ${docs.length.toLocaleString()} documents`);

  for (const zlib of [true, false]) {
    await withDb(zlib, async (db) => {
      const before = await check(db);
      if (before.positionStats.documents > 0 || before.referenceMeta.marker) {
        for (const line of describeFound(before)) log(line);
        throw new PublishError("positionStats or its marker is not empty: the trial only runs against an empty one, and deletes nothing it didn't write.");
      }
      const batches: number[] = [];
      const t0 = Date.now();
      try {
        await publish(db, part, info, { onBatch: (_done, _total, ms) => batches.push(ms) });
        const ms = Date.now() - t0;
        const v = await verify(db, info);
        const perSecond = part.length / (ms / 1000);
        log(
          `${zlib ? "zlib asked for" : "no compression"}: ${part.length.toLocaleString()} documents in ${(ms / 1000).toFixed(1)} s · ` +
            `${Math.round(perSecond).toLocaleString()} documents/s · ${(info.dataBytes / MB / (ms / 1000)).toFixed(2)} MB/s · batch median ${median(batches)} ms, slowest ${Math.max(...batches)} ms, ` +
            `slow batches ${slowBatches(batches)} of ${batches.length} · full set at this speed: ${minutes((docs.length / perSecond) * 1000)}`,
        );
        log(`  on the server: ${v.documents.toLocaleString()} documents, ${(v.dataBytes / MB).toFixed(2)} + ${(v.indexBytes / MB).toFixed(2)} MB, indexes [${v.indexes.join(", ")}]${v.problems.length ? ` · PROBLEMS: ${v.problems.join("; ")}` : " · all as expected"}`);
      } finally {
        // Only what this trial wrote: the marker must be the trial's own.
        const now = await check(db);
        if (now.referenceMeta.marker?.setId === info.setId) await dropSet(db);
      }
      for (const line of describeFound(await check(db))) log(`  after: ${line}`);
    });
  }
}

async function runUpload(): Promise<void> {
  const zlib = hasFlag(argv, "zlib");
  log("reading the local set (about 2 minutes)...");
  const { docs, info } = await loadSet();
  log(
    `set ${info.setId}: ${info.documents.toLocaleString()} documents, ${info.positions.toLocaleString()} positions, ${(info.dataBytes / MB).toFixed(1)} MB of BSON, ` +
      `from ${info.shards.length} shards (${info.gamesKept.toLocaleString()} games)`,
  );
  const connect = connector(zlib, UPLOAD_SOCKET_TIMEOUT_MS);
  for (const line of describeFound(await withDb(zlib, check))) log(line);

  const batches: number[] = [];
  let nextReport = 0;
  const r = await publishWithRetries(connect, docs, info, {
    onStart: (from) => {
      log(from > 0 ? `continuing after the ${from.toLocaleString()} documents already there` : "starting");
      nextReport = (Math.floor(from / 10_000) + 1) * 10_000;
    },
    onBatch: (done, total, ms) => {
      batches.push(ms);
      if (done >= nextReport || done === total) {
        log(`${done.toLocaleString()} of ${total.toLocaleString()} documents · last batch ${ms} ms · elapsed ${minutes(Date.now() - started)}`);
        nextReport = (Math.floor(done / 10_000) + 1) * 10_000;
      }
    },
    onRetry: (attempt, of, waitMs, error) => log(`attempt failed (${error}). Retry ${attempt} of ${of} in ${waitMs / 1000} s; what arrived is kept.`),
  });
  log(
    r.alreadyReady
      ? "this set is already there and marked ready; checking it again"
      : `all in: ${r.inserted.toLocaleString()} inserted now, ${r.skipped.toLocaleString()} were there · ${r.retries} retries · batch median ${median(batches)} ms, slowest ${Math.max(0, ...batches)} ms, slow batches ${slowBatches(batches)} of ${batches.length}`,
  );

  log("verifying on the server...");
  const spots = await spotDocuments(docs);
  const { v, spotProblems, ready } = await withDb(zlib, async (db) => {
    const v = await verify(db, info);
    const spotProblems = [...spots.problems, ...(await spotCheck(db, spots.expected))];
    const ok = v.problems.length === 0 && spotProblems.length === 0;
    const ready = ok && (r.alreadyReady || (await markReady(db, info, v.dataBytes + v.indexBytes)));
    return { v, spotProblems, ready };
  });
  log(`documents ${v.documents.toLocaleString()} · positions ${v.positions.toLocaleString()} · games counted ${v.totalGames.toLocaleString()} · indexes [${v.indexes.join(", ")}]`);
  log(`size on the server: documents ${(v.dataBytes / MB).toFixed(1)} MB + index ${(v.indexBytes / MB).toFixed(1)} MB = ${v.countedMb.toFixed(1)} MB of ${REFERENCE_BUDGET_MB}`);
  log(`spot checks: ${spots.expected.length} positions compared with the local table, ${spotProblems.length} problems`);
  const problems = [...v.problems, ...spotProblems];
  if (!ready) {
    for (const p of problems) log(`PROBLEM: ${p}`);
    log(`NOT READY: the marker still says "uploading", so nothing reads this set.${problems.length === 0 ? " The marker could not be changed (was it changed by someone else?)." : ""}`);
    process.exitCode = 3;
    return;
  }
  log(`done: ${v.documents.toLocaleString()} documents in positionStats · ${v.countedMb.toFixed(1)} MB of ${REFERENCE_BUDGET_MB} on Atlas · marker: ready · ${minutes(Date.now() - started)}`);
}

try {
  rejectUnknownFlags(argv, ["check", "trial", "reset", "even-if-ready", "zlib"]);
  if (argv.some((a) => !a.startsWith("--"))) throw new ArgError(`unexpected argument "${argv.find((a) => !a.startsWith("--"))}"`);
  const modes = ["check", "trial", "reset"].filter((m) => hasFlag(argv, m));
  if (modes.length > 1) throw new ArgError(`only one of --${modes.join(", --")} at a time`);
  if (hasFlag(argv, "even-if-ready") && modes[0] !== "reset") throw new ArgError("--even-if-ready only goes with --reset");
  if (modes[0] === "check") await runCheck();
  else if (modes[0] === "trial") await runTrial();
  else if (modes[0] === "reset") await runReset();
  else await runUpload();
} catch (err) {
  if (err instanceof ArgError) {
    console.error(err.message);
    process.exitCode = 1;
  } else {
    log(`${err instanceof PublishError ? "STOPPED" : "FAILED"}: ${safeMessage(err)}`);
    process.exitCode = 2;
  }
}
// The MongoDB driver and DuckDB can keep the process alive after everything is closed.
process.exit(process.exitCode ?? 0);
