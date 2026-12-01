import assert from "node:assert/strict";
import net from "node:net";
import { after, before, beforeEach, test } from "node:test";
import { DuckDBInstance } from "@duckdb/node-api";
import { MongoClient, MongoNetworkError, MongoNetworkTimeoutError, MongoServerError, MongoServerSelectionError, type Collection, type Db } from "mongodb";
import { MongoMemoryServer } from "mongodb-memory-server";
import { POSITION_STATS_COLLECTION, REFERENCE_COLLECTIONS, REFERENCE_META_COLLECTION } from "../../../backend/src/lib/storage.js";
import { prunedRows } from "./build.js";
import { query } from "./pipeline.js";
import {
  MARKER_ID,
  PublishError,
  RETRY_WAITS_MS,
  UPLOAD_SOCKET_TIMEOUT_MS,
  check,
  describeSet,
  docFromCounts,
  documentsOf,
  dropSet,
  isTransient,
  markReady,
  publish,
  publishWithRetries,
  safeMessage,
  spotCheck,
  uploadTimeouts,
  verify,
  type Marker,
  type PositionDoc,
} from "./publish.js";

// The upload, against the tests' local MongoDB (the same server and version the backend's
// tests use). Nothing here talks to Atlas.

let server: MongoMemoryServer;
let client: MongoClient;
let db: Db;
let n = 0;

before(async () => {
  server = await MongoMemoryServer.create();
  client = await MongoClient.connect(server.getUri());
});
after(async () => {
  await client.close();
  await server.stop();
});
// A fresh database per test.
beforeEach(() => {
  db = client.db(`publish${n++}`);
});

const source = { shards: ["a.parquet", "b.parquet"], gamesRead: 1000, gamesKept: 900 };
// 2,500 small documents, sorted by _id: positions that differ in one made-up field of the FEN.
function makeDocs(count = 2500, total = 20): PositionDoc[] {
  const ids = Array.from({ length: count }, (_, i) => `rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - ${String(i).padStart(5, "0")}`).sort();
  return ids.map((_id, i) => ({ _id, bands: { "1200-1599": { total: total + (i % 7), moves: [["e2e4", total - 5, 3, 2 + (i % 7)]] }, ...(i % 3 === 0 ? { "2000+": { total: 30, moves: [["d2d4", 10, 10, 10]] } } : {}) } }));
}
const connect = async () => ({ db, close: async () => undefined });
const positions = () => db.collection<PositionDoc>(POSITION_STATS_COLLECTION);
const marker = () => db.collection<Marker>(REFERENCE_META_COLLECTION).findOne({ _id: MARKER_ID });
const allIds = async () => (await positions().find({}, { projection: { _id: 1 } }).sort({ _id: 1 }).toArray()).map((d) => d._id);
// An insert that puts the first `arrive` documents of its `failAt`-th batch in and then loses
// the connection, `times` times.
function flaky(failAt: number, arrive: number, times = 1) {
  let call = 0;
  let failed = 0;
  return async (col: Collection<PositionDoc>, batch: PositionDoc[]) => {
    call++;
    if (call >= failAt && failed < times) {
      failed++;
      if (arrive > 0) await col.insertMany(batch.slice(0, arrive), { ordered: true });
      throw new MongoNetworkError("connection 3 to 10.0.0.1:27017 closed");
    }
    await col.insertMany(batch, { ordered: true });
  };
}

test("the names are the API's reference collections (anything else would count as player data)", () => {
  assert.ok(REFERENCE_COLLECTIONS.includes(POSITION_STATS_COLLECTION));
  assert.ok(REFERENCE_COLLECTIONS.includes(REFERENCE_META_COLLECTION));
});

test("DuckDB, MongoDB and JavaScript put _id strings in the same order", async () => {
  // Resuming continues after the LARGEST _id on the server, so the server's order must be the
  // order the documents were sorted in locally (DuckDB's ORDER BY) and compared in (JS <).
  const tricky = [
    "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -",
    "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR b KQkq -",
    "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq -",
    "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3",
    "rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq -",
    "RNBQKBNR/pppppppp/8/8/8/8/PPPPPPPP/rnbqkbnr w KQkq -",
    "Rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/rNBQKBNR w - -",
    "r1bqkbnr/pppppppp/2n5/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -",
    "r1bqkbnr/pppppppp/2n5/8/8/8/PPPPPPPP/RNBQKBNR w Kq -",
    "r1bqkbnr/pppppppp/2n5/8/8/8/PPPPPPPP/RNBQKBNR w kq -",
    "r1bqkbnr/pppppppp/2n5/8/8/8/PPPPPPPP/RNBQKBNR w - -",
    "1nbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w Kk -",
    "8/8/8/8/8/8/8/8 w - -",
    "8/8/8/8/8/8/8/8 w - - ",
    "8/8/8/8/8/8/8/8 w - a3",
    "8/8/8/8/8/8/8/8 w - A3",
    "8/8/8/8/8/8/8/8 w -",
    "8/8/8/8/8/8/8/7K w - -",
    "8/8/8/8/8/8/8/7k w - -",
    "8/8/8/8/8/8/8/71 w - -",
    "8-8", "8/8", "8 8", "88", "8", "80", "8A", "8a", "8Z", "8z", "8_", "-", "/", " ", "a", "A", "b", "B", "aa", "aA", "Aa", "AA", "a/", "a-", "a ", "a0", "0", "9", "10", "2",
  ];
  assert.equal(new Set(tricky).size, tricky.length);
  const duck = await DuckDBInstance.create(":memory:");
  const conn = await duck.connect();
  await conn.run("create table t (fen varchar)");
  await conn.run(`insert into t values ${tricky.map((s) => `('${s}')`).join(", ")}`);
  const byDuck = (await query(conn, "select fen from t order by fen")).map((r) => String(r.fen));
  conn.closeSync();
  duck.closeSync();
  const col = db.collection<{ _id: string }>("order");
  await col.insertMany(tricky.map((_id) => ({ _id })));
  const byMongo = (await col.find().sort({ _id: 1 }).toArray()).map((d) => d._id);
  const byJs = [...tricky].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  assert.deepEqual(byDuck, byJs, "DuckDB's ORDER BY = JavaScript's <");
  assert.deepEqual(byMongo, byJs, "MongoDB's sort on _id = JavaScript's <");
  // And the largest, which is what a resume asks the server for.
  assert.equal((await col.find().sort({ _id: -1 }).limit(1).next())!._id, byJs.at(-1));
});

test("a full upload: every document, one marker, verified, then ready", async () => {
  const docs = makeDocs();
  const info = describeSet(docs, source);
  assert.deepEqual([info.documents, info.positions], [2500, 2500 + 834]);
  const seen: number[] = [];
  const r = await publish(db, docs, info, { onBatch: (done) => seen.push(done) });
  assert.deepEqual(r, { inserted: 2500, skipped: 0, alreadyReady: false });
  assert.deepEqual(seen, [1000, 2000, 2500]);
  assert.deepEqual(await allIds(), docs.map((d) => d._id));
  assert.equal((await marker())!.status, "uploading");

  const v = await verify(db, info);
  assert.deepEqual(v.problems, []);
  assert.deepEqual([v.documents, v.positions, v.totalGames, v.indexes, v.dataBytes], [2500, info.positions, info.totalGames, ["_id_"], info.dataBytes]);
  assert.deepEqual(await spotCheck(db, [docs[0]!, docs[1234]!, docs.at(-1)!]), []);
  assert.equal(await markReady(db, info, v.dataBytes + v.indexBytes), true);
  const m = (await marker())!;
  assert.deepEqual([m.status, m.setId, m.documents, m.shards, m.minGames, m.format], ["ready", info.setId, 2500, source.shards, 20, 1]);
  assert.ok(m.readyAt instanceof Date && m.serverBytes! > info.dataBytes);
  // Running it again changes nothing.
  assert.deepEqual(await publish(db, docs, info), { inserted: 0, skipped: 2500, alreadyReady: true });
  assert.equal(await markReady(db, info, 1), false);
  const found = await check(db);
  assert.deepEqual([found.positionStats, found.referenceMeta.documents, found.referenceMeta.marker!.status], [{ exists: true, documents: 2500 }, 1, "ready"]);
});

test("verify and the spot check notice what is wrong", async () => {
  const docs = makeDocs();
  const info = describeSet(docs, source);
  await publish(db, docs, info);
  await positions().deleteOne({ _id: docs[7]!._id });
  await positions().updateOne({ _id: docs[8]!._id }, { $set: { "bands.1200-1599.total": 999 } });
  await positions().createIndex({ "bands.2000+.total": 1 });
  const v = await verify(db, info, 0.0001);
  assert.equal(v.problems.length, 6, v.problems.join(" | "));
  assert.match(v.problems.join(" | "), /2,499 documents, expected 2,500.*positions in a band.*totals add up.*indexes are \[_id_, .+\].*bytes on the server.*over the 0.0001 MB budget/);
  assert.deepEqual(await spotCheck(db, [docs[6]!, docs[7]!, docs[8]!]), [`"${docs[7]!._id}" is missing`, `"${docs[8]!._id}" differs from the local one`]);
});

test("a lost connection in the middle of a batch: the next attempt continues after the largest _id", async () => {
  const docs = makeDocs();
  const info = describeSet(docs, source);
  const waits: number[] = [];
  const starts: number[] = [];
  // The second batch gets 300 documents in, then the connection is gone.
  const r = await publishWithRetries(connect, docs, info, {
    insert: flaky(2, 300),
    sleep: async (ms) => void waits.push(ms),
    onStart: (from) => starts.push(from),
  });
  assert.deepEqual(r, { inserted: 2500, skipped: 0, alreadyReady: false, retries: 1 });
  assert.deepEqual(starts, [0, 1300], "the second attempt starts after the 1,300 that arrived");
  assert.deepEqual(waits, [RETRY_WAITS_MS[0]]);
  assert.deepEqual(await allIds(), docs.map((d) => d._id), "every document once, none missing");
  assert.deepEqual((await verify(db, info)).problems, []);
});

test("five waits, growing; a sixth failure in a row gives up and keeps what arrived", async () => {
  const docs = makeDocs();
  const info = describeSet(docs, source);
  const waits: number[] = [];
  const retries: string[] = [];
  // Every attempt fails at once, with nothing arriving.
  await assert.rejects(
    publishWithRetries(connect, docs, info, { insert: flaky(1, 0, 99), sleep: async (ms) => void waits.push(ms), onRetry: (a, of, ms) => retries.push(`${a}/${of}:${ms}`) }),
    (err: unknown) => err instanceof PublishError && /failed 6 times in a row .*run the same command again/.test(err.message),
  );
  assert.deepEqual(waits, [15_000, 30_000, 60_000, 120_000, 240_000]);
  assert.deepEqual(retries, ["1/5:15000", "2/5:30000", "3/5:60000", "4/5:120000", "5/5:240000"]);
  assert.equal((await marker())!.status, "uploading");
  // The same command again, with the network back: it completes.
  assert.deepEqual(await publishWithRetries(connect, docs, info, { sleep: async () => undefined }), { inserted: 2500, skipped: 0, alreadyReady: false, retries: 0 });

  // An attempt that got documents in starts the count of failures again: 8 failures in all,
  // but never 6 in a row without progress.
  db = client.db(`publish${n++}`);
  const waits2: number[] = [];
  let call = 0;
  const r = await publishWithRetries(connect, docs, info, {
    batchSize: 250,
    insert: async (col, batch) => {
      call++;
      // Each attempt: one good batch, then a failure, 8 times over.
      if (call % 2 === 0 && call <= 16) throw new MongoNetworkError("socket hang up");
      await col.insertMany(batch, { ordered: true });
    },
    sleep: async (ms) => void waits2.push(ms),
  });
  assert.equal(r.retries, 8);
  assert.deepEqual(waits2, Array(8).fill(15_000));
  assert.deepEqual(await allIds(), docs.map((d) => d._id));
});

test("what is not retried", async () => {
  assert.equal(isTransient(new MongoNetworkError("x")), true);
  assert.equal(isTransient(new MongoServerError({ code: 189, errmsg: "PrimarySteppedDown" })), true);
  for (const code of [11000, 13, 18, 8000]) assert.equal(isTransient(new MongoServerError({ code, errmsg: "x" })), false, String(code));
  assert.equal(isTransient(new PublishError("x")), false);
  assert.equal(isTransient(new TypeError("a bug of ours")), false);

  const docs = makeDocs();
  const info = describeSet(docs, source);
  const waits: number[] = [];
  await assert.rejects(
    publishWithRetries(connect, docs, info, {
      insert: async () => {
        throw new MongoServerError({ code: 8000, errmsg: "you are over your space quota" });
      },
      sleep: async (ms) => void waits.push(ms),
    }),
    /over your space quota/,
  );
  assert.deepEqual(waits, []);
});

// A network or DNS failure as Node reports it: a plain Error with a code and the failed call.
function nodeError(message: string, code: string, syscall?: string): Error {
  return Object.assign(new Error(message), { code, ...(syscall ? { syscall } : {}) });
}

test("network and DNS errors from Node itself are retried, one case each", async () => {
  // The two the first full upload met (1 Dec 2026): the second one ended the run.
  assert.equal(isTransient(nodeError("getaddrinfo ENOTFOUND ac-abc-shard-00-00.example.mongodb.net", "ENOTFOUND", "getaddrinfo")), true, "getaddrinfo ENOTFOUND");
  assert.equal(isTransient(nodeError("querySrv ECONNREFUSED _mongodb._tcp.cluster0.example.mongodb.net", "ECONNREFUSED", "querySrv")), true, "querySrv ECONNREFUSED");
  // Each code on its own, with no call named.
  for (const code of ["ENOTFOUND", "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EAI_AGAIN", "ENETUNREACH"]) {
    assert.equal(isTransient(nodeError(`connect ${code} 10.0.0.1:27017`, code)), true, code);
  }
  // A DNS call that failed with a code not on the list, and one known only by its message.
  assert.equal(isTransient(nodeError("querySrv ESERVFAIL _mongodb._tcp.cluster0.example.mongodb.net", "ESERVFAIL", "querySrv")), true, "querySrv, another code");
  assert.equal(isTransient(nodeError("queryTxt ETIMEOUT cluster0.example.mongodb.net", "ETIMEOUT", "queryTxt")), true, "queryTxt");
  assert.equal(isTransient(new Error("getaddrinfo failed")), true, "getaddrinfo in the message only");
  // Wrapped: the network error is the cause of another error.
  assert.equal(isTransient(new Error("could not connect", { cause: nodeError("read ECONNRESET", "ECONNRESET", "read") })), true, "as a cause");
  // The driver's own timeout and "no server found" errors.
  assert.equal(isTransient(new MongoNetworkTimeoutError("connection 5 to 10.0.0.1:27017 timed out")), true, "socket timeout");
  assert.equal(isTransient(new MongoServerSelectionError("Server selection timed out after 20000 ms", { servers: new Map() } as never)), true, "server selection");

  // Still never retried, whatever they are wrapped around or carry.
  for (const code of [11000, 13, 18, 8000]) assert.equal(isTransient(new MongoServerError({ code, errmsg: "x" })), false, String(code));
  assert.equal(isTransient(new PublishError("the upload failed 6 times in a row", { cause: nodeError("read ECONNRESET", "ECONNRESET") })), false, "our own refusal, with a network cause");
  assert.equal(isTransient(new PublishError("getaddrinfo is named in our own refusal")), false);
  assert.equal(isTransient(new TypeError("a bug of ours")), false);
  assert.equal(isTransient(nodeError("ENOENT: no such file", "ENOENT", "open")), false, "a file error");
  assert.equal(isTransient("ECONNRESET"), false, "not an Error");

  // In the loop: a connection that can't even be made (DNS down) is waited out, then it works.
  const docs = makeDocs();
  const info = describeSet(docs, source);
  const waits: number[] = [];
  const said: string[] = [];
  let attempts = 0;
  const r = await publishWithRetries(
    async () => {
      attempts++;
      if (attempts === 1) throw nodeError("getaddrinfo ENOTFOUND ac-abc-shard-00-00.example.mongodb.net", "ENOTFOUND", "getaddrinfo");
      if (attempts === 2) throw nodeError("querySrv ECONNREFUSED _mongodb._tcp.cluster0.example.mongodb.net", "ECONNREFUSED", "querySrv");
      return connect();
    },
    docs,
    info,
    { sleep: async (ms) => void waits.push(ms), onRetry: (_a, _of, _ms, error) => said.push(error) },
  );
  assert.deepEqual(r, { inserted: 2500, skipped: 0, alreadyReady: false, retries: 2 });
  assert.deepEqual(waits, [15_000, 30_000]);
  assert.equal(said.length, 2);
  assert.match(said[0]!, /getaddrinfo ENOTFOUND/);
  assert.match(said[1]!, /querySrv ECONNREFUSED/);
  assert.deepEqual((await verify(db, info)).problems, []);
});

test("a stalled connection: the batch times out, counts as transient, and the upload resumes", async () => {
  assert.deepEqual(uploadTimeouts(), { socketTimeoutMS: UPLOAD_SOCKET_TIMEOUT_MS, serverSelectionTimeoutMS: 20_000, connectTimeoutMS: 20_000 });
  assert.equal(UPLOAD_SOCKET_TIMEOUT_MS, 60_000);

  // A real stall: a small relay between the driver and the tests' MongoDB that, once told to,
  // keeps every connection open but passes nothing on (what a dead route looks like).
  const target = new URL(server.getUri());
  let stalled = false;
  const sockets = new Set<net.Socket>();
  const relay = net.createServer((near) => {
    const far = net.connect(Number(target.port), target.hostname);
    for (const s of [near, far]) {
      sockets.add(s);
      s.on("error", () => undefined);
      s.on("close", () => sockets.delete(s));
    }
    near.on("data", (chunk) => void (stalled || far.write(chunk)));
    far.on("data", (chunk) => void (stalled || near.write(chunk)));
    near.on("close", () => far.destroy());
    far.on("close", () => near.destroy());
  });
  await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));
  const port = (relay.address() as net.AddressInfo).port;
  const clients: MongoClient[] = [];
  try {
    const docs = makeDocs();
    const info = describeSet(docs, source);
    const said: string[] = [];
    const starts: number[] = [];
    const batchMs: number[] = [];
    let calls = 0;
    const r = await publishWithRetries(
      async () => {
        // The upload's own options, with the 60 s shortened to half a second.
        const c = await MongoClient.connect(`mongodb://127.0.0.1:${port}/?directConnection=true`, uploadTimeouts(500));
        clients.push(c);
        return { db: c.db(db.databaseName), close: () => c.close() };
      },
      docs,
      info,
      {
        insert: async (col, batch) => {
          calls++;
          if (calls === 2) stalled = true; // the second batch goes into the void
          await col.insertMany(batch, { ordered: true });
        },
        // The route comes back while the upload waits before its next attempt.
        sleep: async () => void (stalled = false),
        onStart: (from) => starts.push(from),
        onBatch: (_done, _total, ms) => batchMs.push(ms),
        onRetry: (_a, _of, _ms, error) => said.push(error),
      },
    );
    assert.deepEqual(r, { inserted: 2500, skipped: 0, alreadyReady: false, retries: 1 });
    assert.equal(said.length, 1);
    assert.match(said[0]!, /timed out/);
    assert.deepEqual(starts, [0, 1000], "the stalled batch never arrived; the next attempt starts after the first 1,000");
    assert.ok(Math.max(...batchMs) < 5000, "no batch waited on the dead connection");
    assert.deepEqual(await allIds(), docs.map((d) => d._id), "every document once, none missing");
    assert.deepEqual((await verify(db, info)).problems, []);
  } finally {
    await Promise.all(clients.map((c) => c.close().catch(() => undefined)));
    for (const s of sockets) s.destroy();
    await new Promise<void>((resolve) => relay.close(() => resolve()));
  }
});

test("refusals: another set, documents nobody vouches for, a foreign largest _id, over budget", async () => {
  const docs = makeDocs();
  const info = describeSet(docs, source);
  await assert.rejects(publish(db, docs, info, { budgetMb: 1 }), /over the 1 MB budget\. Nothing was sent/);
  assert.equal((await check(db)).positionStats.exists, false);

  await publish(db, docs, info);
  // Another set: one count changed.
  const other = makeDocs(2500, 21);
  const otherInfo = describeSet(other, source);
  assert.notEqual(otherInfo.setId, info.setId);
  await assert.rejects(publish(db, other, otherInfo), /holds another set .*--reset/);
  assert.deepEqual(await allIds(), docs.map((d) => d._id));

  // Documents but no marker.
  db = client.db(`publish${n++}`);
  await positions().insertOne(docs[0]!);
  await assert.rejects(publish(db, docs, info), /no marker says which set/);

  // The marker is ours, but the largest _id on the server isn't one of our documents.
  db = client.db(`publish${n++}`);
  await publish(db, docs.slice(0, 1000), info, { insert: async (col, batch) => void (await col.insertMany(batch)) });
  await positions().insertOne({ _id: "zzz", bands: {} });
  await assert.rejects(publish(db, docs, info), /largest _id in positionStats \("zzz"\) is not a document of this set/);
});

test("describeSet: the id follows the content, unsorted documents and non-integer counts are refused", () => {
  const docs = makeDocs(50);
  const info = describeSet(docs, source);
  assert.match(info.setId, /^[0-9a-f]{16}$/);
  assert.equal(describeSet(makeDocs(50), source).setId, info.setId);
  assert.notEqual(describeSet(docs.slice(0, 49), source).setId, info.setId);
  assert.notEqual(describeSet(docs, { ...source, shards: ["a.parquet"] }).setId, info.setId);
  assert.throws(() => describeSet([docs[1]!, docs[0]!], source), /not sorted by _id/);
  assert.throws(() => describeSet([docs[0]!, docs[0]!], source), /not sorted by _id/);
  const text = structuredClone(docs.slice(0, 1)) as unknown as { bands: Record<string, { total: unknown }> }[];
  text[0]!.bands["1200-1599"]!.total = "20";
  assert.throws(() => describeSet(text as unknown as PositionDoc[], source), /not a whole number/);
});

test("dropSet removes the positions and only OUR marker", async () => {
  const docs = makeDocs(100);
  await publish(db, docs, describeSet(docs, source));
  await db.collection<{ _id: string }>(REFERENCE_META_COLLECTION).insertOne({ _id: "openings" });
  await dropSet(db);
  let found = await check(db);
  assert.deepEqual([found.positionStats, found.referenceMeta.documents, found.referenceMeta.marker], [{ exists: false, documents: 0 }, 1, null]);
  // With nothing else in referenceMeta, the collection goes too; and dropping nothing is fine.
  await db.collection(REFERENCE_META_COLLECTION).deleteMany({});
  await publish(db, docs, describeSet(docs, source));
  await dropSet(db);
  await dropSet(db);
  found = await check(db);
  assert.deepEqual([found.positionStats.exists, found.referenceMeta.exists], [false, false]);
});

test("a connection string never survives in an error message", () => {
  assert.equal(safeMessage(new Error("failed to connect to mongodb+srv://user:secret@cluster0.abc.mongodb.net/app?x=1 after 3 tries")), "failed to connect to mongodb://<hidden> after 3 tries");
  assert.equal(safeMessage("plain"), "plain");
});

test("docFromCounts builds the same documents as the pruning query, by another road", async () => {
  const duck = await DuckDBInstance.create(":memory:");
  const conn = await duck.connect();
  await conn.run("create table merged (fen varchar, band utinyint, uci varchar, w uinteger, d uinteger, l uinteger)");
  // Position A: band 1 has 23 games over 4 moves (two of them tied: the uci decides), band 2
  // has 19 (dropped), band 3 exactly 20. Position B: nowhere enough games.
  const rows: [string, number, string, number, number, number][] = [
    ["A w - -", 1, "e2e4", 5, 2, 3], ["A w - -", 1, "d2d4", 4, 1, 1], ["A w - -", 1, "c2c4", 3, 2, 1], ["A w - -", 1, "g1f3", 1, 0, 0],
    ["A w - -", 2, "e2e4", 10, 5, 4],
    ["A w - -", 3, "e2e4", 0, 20, 0],
    ["B w - -", 0, "e2e4", 6, 6, 7],
  ];
  await conn.run(`insert into merged values ${rows.map(([fen, band, uci, w, d, l]) => `('${fen}', ${band}, '${uci}', ${w}, ${d}, ${l})`).join(", ")}`);
  const docs = documentsOf(await prunedRows(conn, 20, 2));
  const raw = (await query(conn, "select fen, band, uci, w, d, l from merged")) as unknown as { fen: string; band: number; uci: string; w: number; d: number; l: number }[];
  conn.closeSync();
  duck.closeSync();
  const expected: PositionDoc = { _id: "A w - -", bands: { "1200-1599": { total: 23, moves: [["e2e4", 5, 2, 3], ["c2c4", 3, 2, 1]] }, "2000+": { total: 20, moves: [["e2e4", 0, 20, 0]] } } };
  assert.deepEqual(docs, [expected]);
  assert.deepEqual(docFromCounts("A w - -", raw.filter((r) => r.fen === "A w - -"), 20, 2), expected);
  assert.equal(docFromCounts("B w - -", raw.filter((r) => r.fen === "B w - -"), 20, 2), null);
  // No SAN is carried any more.
  assert.equal(JSON.stringify(docs).includes("san"), false);
});
