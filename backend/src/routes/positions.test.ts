import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { createApp } from "../app.js";
import { PositionStat, ReferenceMeta, type PositionStatDoc, type ReferenceMetaDoc } from "../db/models/positionStat.js";
import { createQueue } from "../jobs/queue.js";
import { POSITION_MARKER_ID, POSITION_SET_FORMAT, POSITION_SET_ID, createPositionStore, type PositionAnswer, type PositionStore } from "../lib/positions.js";
import { POSITION_STATS_COLLECTION, REFERENCE_META_COLLECTION } from "../lib/storage.js";
import { startTestDb } from "../../scripts/testDb.js";
import { startTestServer } from "../../scripts/testServer.js";

// The position statistics route against the tests' own MongoDB, with documents in the shape
// the import script publishes (scripts/import-positions, shape C).

const START = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -";
const AFTER_E4 = "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq -";
// After 1. e4 e5 2. Nf3: no pawn can capture en passant, whatever the FEN's writer put there.
const AFTER_NF3 = "rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R b KQkq -";
const DOCS: PositionStatDoc[] = [
  { _id: START, bands: { "1200-1599": { total: 100, moves: [["e2e4", 30, 5, 25], ["d2d4", 20, 2, 12]] }, "2000+": { total: 40, moves: [["g1f3", 20, 10, 10]] } } },
  { _id: AFTER_E4, bands: { "1200-1599": { total: 60, moves: [["e7e5", 14, 2, 20], ["c7c5", 9, 1, 8]] } } },
  { _id: AFTER_NF3, bands: { "0-1199": { total: 25, moves: [["b8c6", 10, 5, 10]] } } },
];
const READY: ReferenceMetaDoc = { _id: POSITION_MARKER_ID, status: "ready", setId: POSITION_SET_ID, format: POSITION_SET_FORMAT };

let db: Awaited<ReturnType<typeof startTestDb>>;
const raw = (name: string) => mongoose.connection.db!.collection<{ _id: string }>(name);
// What each test's store read from the database.
let reads: { marker: number; positions: string[] };
let clock: number;

before(async () => {
  db = await startTestDb();
});
after(async () => {
  await db.stop();
});
beforeEach(async () => {
  await raw(POSITION_STATS_COLLECTION).deleteMany({});
  await raw(REFERENCE_META_COLLECTION).deleteMany({});
  await raw(POSITION_STATS_COLLECTION).insertMany(DOCS);
  reads = { marker: 0, positions: [] };
  clock = 1_000_000;
});

// A store that reads through the real models and counts its reads.
function countingStore(options: Parameters<typeof createPositionStore>[0] = {}): PositionStore {
  return createPositionStore({
    now: () => clock,
    readMarker: () => {
      reads.marker++;
      return ReferenceMeta.findById(POSITION_MARKER_ID).lean<ReferenceMetaDoc>().exec();
    },
    readPosition: (id) => {
      reads.positions.push(id);
      return PositionStat.findById(id).lean<PositionStatDoc>().exec();
    },
    ...options,
  });
}

async function withServer<T>(positions: PositionStore | undefined, fn: (get: (query: string) => Promise<Response>, base: string) => Promise<T>): Promise<T> {
  const server = await startTestServer(createApp({ corsOrigins: [], trustProxyHops: 0, getDbStatus: () => true, queue: createQueue(), version: "test", positions }));
  try {
    return await fn((query) => fetch(`${server.baseUrl}/api/positions/stats${query}`), server.baseUrl);
  } finally {
    await server.close();
  }
}
const q = (fen: string) => `?fen=${encodeURIComponent(fen)}`;
const setMarker = (m: Partial<ReferenceMetaDoc> | null) =>
  m ? raw(REFERENCE_META_COLLECTION).replaceOne({ _id: POSITION_MARKER_ID }, { ...READY, ...m }, { upsert: true }) : raw(REFERENCE_META_COLLECTION).deleteMany({});

test("a ready set: the position's bands in one answer, moves as objects, cacheable for an hour", async () => {
  await setMarker({});
  await withServer(countingStore(), async (get) => {
    const res = await get(q(`${START} 0 1`));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "public, max-age=3600");
    assert.deepEqual(await res.json(), {
      available: true,
      found: true,
      fen: START,
      bands: {
        "1200-1599": { total: 100, moves: [{ uci: "e2e4", w: 30, d: 5, l: 25 }, { uci: "d2d4", w: 20, d: 2, l: 12 }] },
        "2000+": { total: 40, moves: [{ uci: "g1f3", w: 20, d: 10, l: 10 }] },
      },
    });
    assert.deepEqual(reads, { marker: 1, positions: [START] });
  });
});

test("the numbers are served as stored: a black-to-move position keeps Black's w / d / l", async () => {
  await setMarker({});
  await withServer(countingStore(), async (get) => {
    const body = (await (await get(q(AFTER_E4))).json()) as Extract<PositionAnswer, { found: true }>;
    assert.deepEqual(body.bands["1200-1599"]!.moves[0], { uci: "e7e5", w: 14, d: 2, l: 20 });
  });
});

test("the FEN is normalized before the lookup: 4, 5 or 6 fields, extra spaces, an en-passant square nobody can use", async () => {
  await setMarker({});
  await withServer(countingStore(), async (get) => {
    for (const fen of [
      AFTER_NF3,
      `${AFTER_NF3} 1`,
      `${AFTER_NF3} 1 2`,
      `  ${AFTER_NF3.replaceAll(" ", "  ")}  37 99 `,
      // Some writers name the square behind every double pawn push: e4 was one, two moves ago
      // it could not be captured either, but the point is that an unusable square is dropped.
      AFTER_E4.replace(" -", " e3"),
    ]) {
      const res = await get(q(fen));
      const body = (await res.json()) as Extract<PositionAnswer, { found: true }>;
      assert.equal(res.status, 200, fen);
      assert.equal(body.found, true, fen);
    }
    assert.deepEqual([...new Set(reads.positions)], [AFTER_NF3, AFTER_E4], "one _id per position, read once each (the rest came from memory)");
    assert.equal(reads.positions.length, 2);
  });
});

test("a position that isn't in the set: available, not found, and remembered too", async () => {
  await setMarker({});
  const rare = "rnbqkbnr/pppppppp/8/8/8/7N/PPPPPPPP/RNBQKB1R b KQkq -";
  await withServer(countingStore(), async (get) => {
    for (let i = 0; i < 2; i++) {
      const res = await get(q(rare));
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { available: true, found: false, fen: rare });
    }
    assert.deepEqual(reads.positions, [rare]);
  });
});

test("THE HARD RULE: without a ready marker for this exact set and format, positionStats is never read", async () => {
  const cases: [string, Partial<ReferenceMetaDoc> | null][] = [
    ["no marker", null],
    ["still uploading", { status: "uploading" }],
    ["another set", { setId: "0000000000000000" }],
    ["another format", { format: 2 }],
    ["no format", { format: undefined }],
    ["an unknown status", { status: "done" }],
  ];
  for (const [name, marker] of cases) {
    await setMarker(marker);
    reads = { marker: 0, positions: [] };
    await withServer(countingStore(), async (get, base) => {
      const res = await get(q(START));
      assert.equal(res.status, 200, name);
      assert.equal(res.headers.get("cache-control"), "no-store", name);
      assert.deepEqual(await res.json(), { available: false }, name);
      assert.deepEqual(reads, { marker: 1, positions: [] }, name);
      assert.equal(((await (await fetch(`${base}/api/health`)).json()) as { positions: string }).positions, "not_available", name);
    });
  }
  // The marker can't be read at all: the same answer, and it is tried again after 30 seconds.
  await setMarker({});
  let fail = true;
  const store = countingStore({
    readMarker: async () => {
      reads.marker++;
      if (fail) throw new Error("connection lost");
      return READY;
    },
  });
  reads = { marker: 0, positions: [] };
  await withServer(store, async (get) => {
    assert.deepEqual(await (await get(q(START))).json(), { available: false });
    fail = false;
    clock += 29_000;
    assert.deepEqual(await (await get(q(START))).json(), { available: false }, "a failed read is believed for 30 s");
    assert.deepEqual(reads, { marker: 1, positions: [] });
    clock += 1_000;
    assert.equal(((await (await get(q(START))).json()) as PositionAnswer).available, true);
    assert.deepEqual(reads, { marker: 2, positions: [START] });
  });
});

test("the marker is read once per 5 minutes, and remembered positions are dropped when its state changes", async () => {
  await setMarker({});
  await withServer(countingStore(), async (get, base) => {
    for (let i = 0; i < 3; i++) await get(q(START));
    assert.deepEqual(reads, { marker: 1, positions: [START] });
    assert.equal(((await (await fetch(`${base}/api/health`)).json()) as { positions: string }).positions, "ready");
    assert.equal(reads.marker, 1, "health shares the cached marker");

    // The set is taken down (a new upload has started). Within the 5 minutes nothing notices...
    await setMarker({ status: "uploading" });
    clock += 5 * 60_000 - 1;
    assert.equal(((await (await get(q(START))).json()) as PositionAnswer).available, true);
    // ... after them the route stops answering, without reading a position.
    clock += 1;
    assert.deepEqual(await (await get(q(START))).json(), { available: false });
    assert.deepEqual(reads, { marker: 2, positions: [START] });

    // Ready again: what was remembered before is gone, the position is read afresh.
    await setMarker({});
    clock += 5 * 60_000;
    assert.equal(((await (await get(q(START))).json()) as PositionAnswer).available, true);
    assert.deepEqual(reads, { marker: 3, positions: [START, START] });
  });
});

test("only the most recent positions are remembered", async () => {
  await setMarker({});
  const store = countingStore({ maxCached: 2 });
  await store.lookup(START);
  await store.lookup(AFTER_E4);
  await store.lookup(START); // START is now the most recent
  await store.lookup(AFTER_NF3); // pushes AFTER_E4 out
  await store.lookup(START);
  await store.lookup(AFTER_E4);
  assert.deepEqual(reads.positions, [START, AFTER_E4, AFTER_NF3, AFTER_E4]);
});

test("simultaneous first requests share one marker read", async () => {
  await setMarker({});
  const store = countingStore();
  await Promise.all([store.lookup(START), store.lookup(AFTER_E4), store.ready()]);
  assert.equal(reads.marker, 1);
});

test("bad input is a 400 and reads nothing", async () => {
  await setMarker({});
  await withServer(countingStore(), async (get) => {
    const bad = [
      "", // no query at all
      "?fen=",
      q("not a position"),
      q("rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR"), // one field
      q("rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNX w KQkq -"), // an X
      q("8/8/8/8/8/8/8/8 w - -"), // no kings
      q(`${START} ${"0".repeat(120)}`), // too long
      `${q(START)}&band=2000%2B`, // an unknown key
      `${q(START)}&fen=${encodeURIComponent(AFTER_E4)}`, // fen twice
    ];
    for (const query of bad) {
      const res = await get(query);
      assert.equal(res.status, 400, query);
      const body = (await res.json()) as { error: string; code?: string };
      assert.ok(!body.error.includes("not a position") && !body.error.includes("RNBQKBNX"), "the input isn't echoed back");
    }
    assert.equal(((await (await get(q("not a position"))).json()) as { code: string }).code, "bad_fen");
    assert.deepEqual(reads.positions, []);
  });
});

test("the models never create the collections or an index on them", async () => {
  await raw(POSITION_STATS_COLLECTION).drop();
  await raw(REFERENCE_META_COLLECTION).drop().catch(() => undefined);
  // The app's own store (the default readers), against a database without either collection.
  await withServer(undefined, async (get) => {
    assert.deepEqual(await (await get(q(START))).json(), { available: false });
  });
  const names = (await mongoose.connection.db!.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name);
  assert.ok(!names.includes(POSITION_STATS_COLLECTION) && !names.includes(REFERENCE_META_COLLECTION), names.join(", "));
  await raw(POSITION_STATS_COLLECTION).insertMany(DOCS);
  await setMarker({});
  await withServer(undefined, async (get) => {
    assert.equal(((await (await get(q(START))).json()) as PositionAnswer).available, true);
  });
  assert.deepEqual((await raw(POSITION_STATS_COLLECTION).indexes()).map((i) => i.name), ["_id_"]);
});
