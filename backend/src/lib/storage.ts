import mongoose from "mongoose";
import { errorMessage, logger } from "./logger.js";

// The storage gate (CLAUDE.md §7 "Storage budget"): new players stop being imported once the
// PLAYER data reaches STORAGE_NEW_PLAYER_LIMIT_MB. Players already stored can still refresh (a
// re-import replaces games, it doesn't add a player), and demo players are never affected.
//
// Two kinds of data share the database since Stage 4, and they have separate budgets:
// - player data: everything a visit creates (players, games, reports, answers, agentRuns, jobs,
//   usage). The gate and the storage eviction (lib/eviction.ts) are about this number only.
// - reference data: the position statistics and the opening names (REFERENCE_COLLECTIONS),
//   built offline and uploaded once. Its budget (REFERENCE_DATA_LIMIT_MB) is enforced by the
//   import script, which refuses to publish a bigger set; here it is only measured and shown.
// Without the split, ~300 MB of positions would hold the gate shut for good and make every new
// player evict real players, which frees nothing that matters.
//
// How the player number is read: the whole database (dbStats) MINUS the reference collections
// ($collStats each). Not a sum over a list of player collections: a collection added later
// then counts as player data by default, which is the safe direction for a gate.
//
// What we measure: dataSize + indexSize. That is what Atlas M0's 512 MB quota counts (the data
// uncompressed, plus the indexes), NOT storageSize (the compressed size on disk, which is
// smaller and would let us overshoot).
//
// A second, plain backstop: no new player once the WHOLE database reaches
// STORAGE_TOTAL_LIMIT_MB, whatever the split. Eviction is not tried for it: if the total is
// that high while the player data is under its own gate, the reference data is over budget,
// and deleting players is the wrong cure.
//
// The sizes are read at most once per cacheMs (5 minutes): imports and /api/health share the
// answer, and a cached promise means simultaneous requests share one read. One import adds
// ~1 MB (200 games × ~5.4 KB, measured 7 Nov 2026), and the new-player cap (40 a day) bounds
// how far five stale minutes can overshoot.

const MB = 1024 * 1024;

// Atlas M0's quota, in MB of dataSize + indexSize.
export const ATLAS_M0_MB = 512;

// The reference collections, by their names in MongoDB. The Stage 4 models and the import
// script use these constants, so a renamed collection can't silently count as player data.
export const POSITION_STATS_COLLECTION = "positionStats";
export const OPENINGS_COLLECTION = "openings";
// One small document: what was published (shards, games, parameters) and whether it is ready.
export const REFERENCE_META_COLLECTION = "referenceMeta";
export const REFERENCE_COLLECTIONS: readonly string[] = [POSITION_STATS_COLLECTION, OPENINGS_COLLECTION, REFERENCE_META_COLLECTION];

export interface DbSizes {
  // The whole database.
  dataSize: number;
  indexSize: number;
  // Data + indexes of the reference collections, in bytes (0 when there are none).
  referenceSize?: number;
}

// In MB, 1 decimal. playersMb + referenceMb = totalMb (before rounding).
export interface StorageSizes {
  playersMb: number;
  referenceMb: number;
  totalMb: number;
}

export interface StorageGateOptions {
  limitMb: number;
  // Shown next to the reference data's size; not enforced here.
  referenceLimitMb?: number;
  // The backstop on the whole database.
  totalLimitMb?: number;
  cacheMs?: number;
  // Tests pass a fake; by default dbStats and $collStats of the connected database.
  readStats?: () => Promise<DbSizes>;
  now?: () => number;
}

export interface StorageGate {
  // The gate on the player data.
  limitMb: number;
  referenceLimitMb: number;
  totalLimitMb: number;
  // The PLAYER data in MB (1 decimal), or null when it couldn't be read. This is the number
  // the gate compares and the eviction's estimate starts from.
  usedMb(): Promise<number | null>;
  // All three numbers from the same reading, or null when it couldn't be read.
  sizes(): Promise<StorageSizes | null>;
  // true only when a reading says the player data has reached its limit. An unreadable size
  // doesn't block imports: the import itself would fail anyway if the database were really
  // down, and Atlas's own quota is the hard backstop.
  full(): Promise<boolean>;
  // true only when a reading says the whole database has reached totalLimitMb.
  totalFull(): Promise<boolean>;
  // Forget the cached reading: the next call reads again. Used after an eviction
  // (lib/eviction.ts), when the cached number is known to be out of date.
  reset(): void;
}

// Data + indexes of one EXISTING collection in bytes. No "missing collection" handling here:
// readDbSizes only asks for collections that listCollections says exist, so any error is real.
export async function collectionBytes(db: mongoose.mongo.Db, name: string): Promise<number> {
  const [s] = await db
    .collection(name)
    .aggregate<{ storageStats: { size?: number; totalIndexSize?: number } }>([{ $collStats: { storageStats: {} } }])
    .toArray();
  return Number(s?.storageStats.size ?? 0) + Number(s?.storageStats.totalIndexSize ?? 0);
}

// One dbStats, one listCollections (which of the reference collections exist) and one
// $collStats per existing one. A reference collection that isn't there is simply 0: before
// Stage 4's upload, and in most tests, none of them is. It is asked, not inferred from an error
// ($collStats on a missing collection fails, and telling that failure from a real one by its
// code or wording would, on the day the check missed, fail every reading and leave the gate
// open for good). ops:status reads the collections the same way.
// listCollections is called with NO filter, and the names are picked out here: Atlas M0 refuses
// a `{ name: { $in: [...] } }` filter (error 8000 AtlasError "can't get regex from filter doc
// not a regex", read on live 28 Nov 2026), though a real mongod, and so the tests' in-memory
// one, accepts it. The first version used that filter and every live reading failed.
// A real failure (of dbStats, listCollections or a $collStats) fails the whole reading: a
// total without its reference part would be compared with the wrong limit. That includes a
// collection dropped between the two calls; the next reading is right again.
// db and sizeOf are parameters for the tests.
export async function readDbSizes(
  db: mongoose.mongo.Db | null | undefined = mongoose.connection.db,
  sizeOf: (db: mongoose.mongo.Db, name: string) => Promise<number> = collectionBytes,
): Promise<Required<DbSizes>> {
  if (!db) throw new Error("Not connected");
  const [stats, listed] = await Promise.all([db.stats(), db.listCollections({}, { nameOnly: true }).toArray()]);
  const existing = new Set(listed.map((c) => c.name));
  const reference = await Promise.all(REFERENCE_COLLECTIONS.filter((name) => existing.has(name)).map((name) => sizeOf(db, name)));
  return {
    dataSize: Number(stats.dataSize ?? 0),
    indexSize: Number(stats.indexSize ?? 0),
    referenceSize: reference.reduce((sum, bytes) => sum + bytes, 0),
  };
}

const round1 = (n: number) => Math.round(n * 10) / 10;

export function toStorageSizes({ dataSize, indexSize, referenceSize = 0 }: DbSizes): StorageSizes {
  const total = dataSize + indexSize;
  // Never negative: the two readings aren't taken at the same instant.
  const players = Math.max(0, total - referenceSize);
  return { playersMb: round1(players / MB), referenceMb: round1(referenceSize / MB), totalMb: round1(total / MB) };
}

export function createStorageGate({
  limitMb,
  referenceLimitMb = 300,
  totalLimitMb = 490,
  cacheMs = 5 * 60_000,
  readStats = readDbSizes,
  now = Date.now,
}: StorageGateOptions): StorageGate {
  let cached: { at: number; sizes: Promise<StorageSizes | null> } | null = null;

  function sizes(): Promise<StorageSizes | null> {
    if (!cached || now() - cached.at >= cacheMs) {
      const at = now();
      const reading = readStats()
        .then(toStorageSizes)
        .catch((err: unknown) => {
          logger.warn("dbstats_failed", { error: errorMessage(err) });
          // Don't keep a failure for 5 minutes: the next request tries again.
          if (cached?.at === at) cached = null;
          return null;
        });
      cached = { at, sizes: reading };
    }
    return cached.sizes;
  }

  const usedMb = async () => (await sizes())?.playersMb ?? null;

  return {
    limitMb,
    referenceLimitMb,
    totalLimitMb,
    usedMb,
    sizes,
    async full() {
      const used = await usedMb();
      return used !== null && used >= limitMb;
    },
    async totalFull() {
      const s = await sizes();
      return s !== null && s.totalMb >= totalLimitMb;
    },
    reset() {
      cached = null;
    },
  };
}
