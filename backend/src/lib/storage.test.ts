import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { clearDb, startTestDb } from "../../scripts/testDb.js";
import { Game } from "../db/models/game.js";
import {
  OPENINGS_COLLECTION,
  POSITION_STATS_COLLECTION,
  REFERENCE_COLLECTIONS,
  REFERENCE_META_COLLECTION,
  collectionBytes,
  createStorageGate,
  readDbSizes,
  toStorageSizes,
} from "./storage.js";

const MB = 1024 * 1024;

test("dataSize + indexSize in MB (not storageSize), read at most once per cache window", async () => {
  let reads = 0;
  let t = 0;
  const gate = createStorageGate({
    limitMb: 120,
    cacheMs: 1_000,
    now: () => t,
    readStats: async () => {
      reads++;
      return { dataSize: 100 * MB, indexSize: 19.96 * MB };
    },
  });
  assert.deepEqual(await Promise.all([gate.usedMb(), gate.usedMb(), gate.full(), gate.sizes()]), [120, 120, true, { playersMb: 120, referenceMb: 0, totalMb: 120 }]);
  assert.equal(reads, 1, "simultaneous calls share one read");
  t = 999;
  await gate.usedMb();
  await gate.totalFull();
  assert.equal(reads, 1);
  t = 1_000;
  await gate.usedMb();
  assert.equal(reads, 2);
});

test("under the limit is not full", async () => {
  const gate = createStorageGate({ limitMb: 120, readStats: async () => ({ dataSize: 8.3 * MB, indexSize: 1.3 * MB }) });
  assert.equal(await gate.usedMb(), 9.6);
  assert.equal(await gate.full(), false);
});

test("an unreadable size is null, does not block imports, and is not cached", async () => {
  let fail = true;
  let reads = 0;
  const gate = createStorageGate({
    limitMb: 1,
    totalLimitMb: 1,
    readStats: async () => {
      reads++;
      if (fail) throw new Error("not connected");
      return { dataSize: 2 * MB, indexSize: 0 };
    },
  });
  assert.equal(await gate.usedMb(), null);
  assert.equal(await gate.sizes(), null);
  assert.equal(await gate.full(), false);
  assert.equal(await gate.totalFull(), false, "the total backstop fails open too");
  fail = false;
  assert.equal(await gate.full(), true);
  assert.equal(reads, 5);
});

test("reset forgets the cached reading: the next call reads again", async () => {
  let reads = 0;
  const gate = createStorageGate({
    limitMb: 120,
    readStats: async () => {
      reads++;
      return { dataSize: (reads === 1 ? 121 : 117) * MB, indexSize: 0 };
    },
  });
  assert.equal(await gate.full(), true);
  assert.equal(await gate.usedMb(), 121);
  gate.reset();
  assert.equal(await gate.usedMb(), 117);
  assert.equal(await gate.full(), false);
  assert.equal(reads, 2);
});

// ---- Stage 4: player data and reference data are measured apart -----------------------------

describe("the gate measures the player data only", () => {
  // The whole database, with the reference collections' share of it.
  const reading = (playersMb: number, referenceMb: number) => async () => ({
    dataSize: (playersMb + referenceMb) * MB * 0.9,
    indexSize: (playersMb + referenceMb) * MB * 0.1,
    referenceSize: referenceMb * MB,
  });

  test("300 MB of positions beside 9.4 MB of players: not full, and the three numbers add up", async () => {
    const gate = createStorageGate({ limitMb: 120, readStats: reading(9.4, 300) });
    assert.equal(await gate.usedMb(), 9.4, "the gate's number is the player data, not the 309.4 MB total");
    assert.equal(await gate.full(), false);
    assert.equal(await gate.totalFull(), false);
    assert.deepEqual(await gate.sizes(), { playersMb: 9.4, referenceMb: 300, totalMb: 309.4 });
  });

  test("players at 121 MB beside 300 MB of positions: full by the player gate, and usedMb is 121, not 421", async () => {
    const gate = createStorageGate({ limitMb: 120, readStats: reading(121, 300) });
    assert.equal(await gate.usedMb(), 121);
    assert.equal(await gate.full(), true);
    assert.equal(await gate.totalFull(), false, "421 MB is under the 490 MB backstop");
  });

  test("the whole database at the total limit: totalFull, while the player gate is not", async () => {
    const gate = createStorageGate({ limitMb: 120, readStats: reading(100, 390) });
    assert.equal(await gate.full(), false);
    assert.equal(await gate.totalFull(), true);
    const under = createStorageGate({ limitMb: 120, readStats: reading(100, 389.9) });
    assert.equal(await under.totalFull(), false);
  });

  test("the limits are the caller's; the defaults are 300 MB of reference data and a 490 MB total", () => {
    const d = createStorageGate({ limitMb: 120 });
    assert.deepEqual([d.limitMb, d.referenceLimitMb, d.totalLimitMb], [120, 300, 490]);
    const c = createStorageGate({ limitMb: 50, referenceLimitMb: 10, totalLimitMb: 70 });
    assert.deepEqual([c.limitMb, c.referenceLimitMb, c.totalLimitMb], [50, 10, 70]);
  });

  test("a reference reading larger than the total (the two aren't read at one instant) is 0 players, never negative", () => {
    assert.deepEqual(toStorageSizes({ dataSize: 10 * MB, indexSize: 0, referenceSize: 11 * MB }), { playersMb: 0, referenceMb: 11, totalMb: 10 });
  });

  test("no reference size in the reading means none: everything is player data", () => {
    assert.deepEqual(toStorageSizes({ dataSize: 8 * MB, indexSize: 2 * MB }), { playersMb: 10, referenceMb: 0, totalMb: 10 });
  });
});

describe("the real reading, against MongoDB", () => {
  let db: Awaited<ReturnType<typeof startTestDb>>;
  before(async () => {
    db = await startTestDb();
  });
  after(async () => {
    for (const name of REFERENCE_COLLECTIONS) await mongoose.connection.db!.collection(name).drop().catch(() => {});
    await db.stop();
  });
  beforeEach(async () => {
    await clearDb();
    for (const name of REFERENCE_COLLECTIONS) await mongoose.connection.db!.collection(name).drop().catch(() => {});
  });

  const raw = (name: string) => mongoose.connection.db!.collection<{ _id: string; pad?: string }>(name);
  const games = (n: number, bytes: number) =>
    Game.collection.insertMany(
      Array.from({ length: n }, (_, i) => ({ playerId: new mongoose.Types.ObjectId(), platform: "lichess", sourceId: `g${i}`, playedAt: new Date(), pgn: "x".repeat(bytes) })),
    );

  test("no reference collections yet (today's database): they count as 0, not as a failed reading", async () => {
    await games(4, MB / 4);
    const sizes = await readDbSizes();
    assert.equal(sizes.referenceSize, 0);
    assert.ok(sizes.dataSize > MB, "the games are in the total");
    // A missing collection is never asked for its size: there is no error to interpret.
    const asked: string[] = [];
    const again = await readDbSizes(mongoose.connection.db, async (_db, name) => (asked.push(name), 0));
    assert.equal(again.referenceSize, 0);
    assert.deepEqual(asked, []);
    const gate = createStorageGate({ limitMb: 120 });
    const s = await gate.sizes();
    assert.ok(s && s.referenceMb === 0 && s.playersMb === s.totalMb && s.playersMb >= 1, JSON.stringify(s));
  });

  test("positions, openings and the marker are reference data; the games beside them are the player data", async () => {
    await games(4, MB / 4); // ~1 MB of player data
    await raw(POSITION_STATS_COLLECTION).insertMany(Array.from({ length: 30 }, (_, i) => ({ _id: `fen${i}|1`, pad: "p".repeat(MB / 10) }))); // ~3 MB
    await raw(OPENINGS_COLLECTION).insertMany(Array.from({ length: 10 }, (_, i) => ({ _id: `o${i}`, pad: "o".repeat(MB / 10) }))); // ~1 MB
    await raw(REFERENCE_META_COLLECTION).insertOne({ _id: "positionStats" });

    const sizes = await readDbSizes();
    const db = mongoose.connection.db!;
    const [positions, openings, meta] = await Promise.all(REFERENCE_COLLECTIONS.map((name) => collectionBytes(db, name)));
    assert.ok(positions! > 3 * MB && openings! > MB && meta! > 0, "each collection's data and indexes are read");
    assert.equal(sizes.referenceSize, positions! + openings! + meta!, "the reference size is exactly those three");

    const s = toStorageSizes(sizes);
    assert.ok(s.referenceMb >= 4 && s.referenceMb < 4.5, `reference ${s.referenceMb}`);
    assert.ok(s.playersMb >= 1 && s.playersMb < 1.5, `players ${s.playersMb}: the games and the empty collections' indexes, without the positions`);
    assert.ok(Math.abs(s.playersMb + s.referenceMb - s.totalMb) <= 0.1);

    // A gate that 5 MB in total would shut stays open: the player data is ~1 MB.
    const gate = createStorageGate({ limitMb: 3 });
    assert.equal(await gate.full(), false);
    // And it shuts on the player data alone.
    await games(8, MB / 4);
    gate.reset();
    assert.equal(await gate.full(), true);
  });

  test("only the reference collections that exist are measured: one of the three here", async () => {
    await raw(OPENINGS_COLLECTION).insertOne({ _id: "o", pad: "o".repeat(MB) });
    const asked: string[] = [];
    const sizes = await readDbSizes(mongoose.connection.db, (d, name) => (asked.push(name), collectionBytes(d, name)));
    assert.deepEqual(asked, [OPENINGS_COLLECTION]);
    assert.ok(sizes.referenceSize > MB && sizes.referenceSize < 1.2 * MB, `reference ${sizes.referenceSize}`);
  });

  test("a $collStats that really fails fails the whole reading: the gate has no number, stays open, and reads again next time", async () => {
    await raw(POSITION_STATS_COLLECTION).insertOne({ _id: "fen|1", pad: "p".repeat(MB) });
    await games(8, MB / 4); // 2 MB of player data: over the 1 MB gate below
    const boom = async () => {
      throw new Error("not authorized to run $collStats");
    };
    await assert.rejects(readDbSizes(mongoose.connection.db, boom), /not authorized/);

    let fail = true;
    const gate = createStorageGate({ limitMb: 1, totalLimitMb: 2, readStats: () => readDbSizes(mongoose.connection.db, fail ? boom : collectionBytes) });
    assert.equal(await gate.sizes(), null, "no half reading: the total without its reference part is not used");
    assert.equal(await gate.usedMb(), null);
    assert.equal(await gate.full(), false);
    assert.equal(await gate.totalFull(), false);
    fail = false; // the failure wasn't cached
    assert.equal(await gate.full(), true);
    assert.equal(await gate.totalFull(), true);
  });

  test("$collStats on a collection that isn't there is an error, which is why existence is asked first", async () => {
    await assert.rejects(collectionBytes(mongoose.connection.db!, "noSuchCollection"));
  });

  test("not connected: the reading fails", async () => {
    await assert.rejects(readDbSizes(null), /Not connected/);
  });

  test("a collection nobody listed counts as player data (the safe side for a gate)", async () => {
    await raw("somethingNew").insertOne({ _id: "a", pad: "n".repeat(2 * MB) });
    try {
      const s = toStorageSizes(await readDbSizes());
      assert.equal(s.referenceMb, 0);
      assert.ok(s.playersMb >= 2, `players ${s.playersMb}`);
    } finally {
      await raw("somethingNew").drop();
    }
  });
});
