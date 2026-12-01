import crypto from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { BSON, MongoError, MongoServerError, type Collection, type Db } from "mongodb";
// The collections' names come from the API's own constants: a collection under any other name
// would be counted as PLAYER data by the storage gate (CLAUDE.md §7).
import { POSITION_STATS_COLLECTION, REFERENCE_META_COLLECTION } from "../../../backend/src/lib/storage.js";
import { BANDS, MIN_POSITION_GAMES, PLIES, REFERENCE_BUDGET_MB, TOP_MOVES, type Band } from "./config.js";
import { byPosition, shapeC, type PrunedRow } from "./shapes.js";

// Stage 4 chunk D: the finished local set → MongoDB (Atlas), safely repeatable.
//
// - The documents go straight into `positionStats`, in _id order, 1,000 per insertMany.
// - BEFORE the first document, one marker document in `referenceMeta` says status
//   "uploading" and which set it is (setId). It only becomes "ready" after the upload was
//   verified. THE RULE for every reader (the API's route, the coach's tool): positionStats is
//   read only while the marker says "ready" with the set id the reader was built for;
//   otherwise the answer is "not available".
// - Resuming: the largest _id in the collection is the last document that arrived (they are
//   inserted in order, and an ordered insertMany stops at its first failure), so the next
//   attempt continues with the document after it. That needs MongoDB's order of _id strings
//   to be the order the documents were sorted in locally: publish.test.ts checks DuckDB,
//   MongoDB and JavaScript agree.
// - Nothing here deletes anything except `dropSet`, which only the --reset and --trial modes
//   of upload.ts call.

const MB = 1024 * 1024;

// The document shape's version. A reader that doesn't know a marker's format must not read.
export const SET_FORMAT = 1;
export const MARKER_ID = "positionStats";
export const BATCH_SIZE = 1000;
// The _id index of the full set as Atlas reported it after the upload of 1 Dec 2026 (21.0 MB;
// the local MongoDB said 14.9 for the same documents). Only used to refuse an oversized set
// BEFORE sending it; afterwards the real size is read from the server.
export const INDEX_ESTIMATE_MB = 21;
// How long to wait before each new attempt after a network or other transient error.
export const RETRY_WAITS_MS = [15_000, 30_000, 60_000, 120_000, 240_000];

export type PositionDoc = ReturnType<typeof shapeC>;

// A refusal of our own (wrong set, over budget, gave up): never retried, shown as it is.
export class PublishError extends Error {}

// What is being published. Stored in the marker, so a later run (or a reader) can tell
// which set the collection holds.
export interface SetInfo {
  setId: string;
  format: number;
  documents: number;
  // Positions-in-a-band, and the games counted in them (every band's `total`, added up).
  positions: number;
  totalGames: number;
  // The documents as BSON, uncompressed: MongoDB's `size` of the collection.
  dataBytes: number;
  shards: string[];
  gamesRead: number;
  gamesKept: number;
  minGames: number;
  topMoves: number;
  plies: number;
  bands: readonly string[];
}

export interface Marker extends SetInfo {
  _id: typeof MARKER_ID;
  status: "uploading" | "ready";
  startedAt: Date;
  readyAt?: Date;
  // size + totalIndexSize of positionStats as the server reported it when it became ready.
  serverBytes?: number;
}

export const documentsOf = (rows: Iterable<PrunedRow>): PositionDoc[] => Array.from(byPosition(rows), shapeC);

// Counts, the exact BSON size and the set's id: a SHA-1 over every document's bytes and the
// parameters, so two sets with the same id hold the same documents.
// It also refuses a list that isn't strictly ascending by _id (resuming depends on it) or
// that holds a count that isn't a whole number (DuckDB hands big integers over as text).
export function describeSet(docs: readonly PositionDoc[], source: { shards: string[]; gamesRead: number; gamesKept: number }): SetInfo {
  const hash = crypto.createHash("sha1");
  let positions = 0;
  let totalGames = 0;
  let dataBytes = 0;
  let previous: string | null = null;
  for (const doc of docs) {
    if (previous !== null && !(previous < doc._id)) throw new PublishError(`the documents are not sorted by _id ("${previous}" comes before "${doc._id}")`);
    previous = doc._id;
    for (const band of Object.values(doc.bands)) {
      if (!Number.isInteger(band.total) || band.moves.some((m) => m.slice(1).some((n) => !Number.isInteger(n)))) throw new PublishError(`a count of "${doc._id}" is not a whole number`);
      positions++;
      totalGames += band.total;
    }
    const bytes = BSON.serialize(doc);
    dataBytes += bytes.length;
    hash.update(bytes);
  }
  const parameters = { format: SET_FORMAT, minGames: MIN_POSITION_GAMES, topMoves: TOP_MOVES, plies: PLIES, bands: BANDS };
  hash.update(JSON.stringify({ ...parameters, shards: source.shards }));
  return { setId: hash.digest("hex").slice(0, 16), documents: docs.length, positions, totalGames, dataBytes, ...source, ...parameters };
}

const collections = (db: Db) => ({
  positions: db.collection<PositionDoc>(POSITION_STATS_COLLECTION),
  meta: db.collection<Marker>(REFERENCE_META_COLLECTION),
});

export interface Found {
  positionStats: { exists: boolean; documents: number };
  referenceMeta: { exists: boolean; documents: number; marker: Marker | null };
}

// Read-only: what the two collections hold right now. listCollections with NO filter (Atlas
// M0 refuses a $in filter on it, CLAUDE.md §7).
export async function check(db: Db): Promise<Found> {
  const names = new Set((await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name));
  const { positions, meta } = collections(db);
  const hasPositions = names.has(POSITION_STATS_COLLECTION);
  const hasMeta = names.has(REFERENCE_META_COLLECTION);
  return {
    positionStats: { exists: hasPositions, documents: hasPositions ? await positions.countDocuments({}) : 0 },
    referenceMeta: { exists: hasMeta, documents: hasMeta ? await meta.countDocuments({}) : 0, marker: hasMeta ? await meta.findOne({ _id: MARKER_ID }) : null },
  };
}

// The index of the first document whose _id is greater than `id` (binary search).
function firstAfter(docs: readonly PositionDoc[], id: string): number {
  let low = 0;
  let high = docs.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (docs[mid]!._id <= id) low = mid + 1;
    else high = mid;
  }
  return low;
}

export interface PublishOptions {
  budgetMb?: number;
  batchSize?: number;
  // Once per attempt, before its first batch: how many documents were already there.
  onStart?: (from: number) => void;
  // After every batch: documents in so far, and how long that insertMany took.
  onBatch?: (done: number, total: number, ms: number) => void;
  // Tests replace the insert to make it fail part-way.
  insert?: (col: Collection<PositionDoc>, batch: PositionDoc[]) => Promise<unknown>;
}

export interface Published {
  inserted: number;
  // Documents that were already there (a resumed upload).
  skipped: number;
  alreadyReady: boolean;
}

// One attempt: insert every document that isn't in yet. Safe to call again after any failure.
export async function publish(db: Db, docs: readonly PositionDoc[], info: SetInfo, options: PublishOptions = {}): Promise<Published> {
  const { budgetMb = REFERENCE_BUDGET_MB, batchSize = BATCH_SIZE, insert = (col, batch) => col.insertMany(batch, { ordered: true }) } = options;
  const estimateMb = info.dataBytes / MB + INDEX_ESTIMATE_MB;
  if (estimateMb > budgetMb) throw new PublishError(`this set is about ${estimateMb.toFixed(1)} MB (documents + index): over the ${budgetMb} MB budget. Nothing was sent.`);

  const { positions, meta } = collections(db);
  const marker = await meta.findOne({ _id: MARKER_ID });
  if (marker && marker.setId !== info.setId) {
    throw new PublishError(`positionStats holds another set (${marker.setId}, ${marker.status}); this one is ${info.setId}. Nothing was changed. Remove the old one first (--reset).`);
  }
  if (marker?.status === "ready") return { inserted: 0, skipped: docs.length, alreadyReady: true };
  const last = await positions.find({}, { projection: { _id: 1 } }).sort({ _id: -1 }).limit(1).next();
  if (!marker) {
    if (last) throw new PublishError("positionStats has documents but no marker says which set they are. Nothing was changed. Remove them first (--reset).");
    await meta.insertOne({ _id: MARKER_ID, status: "uploading", startedAt: new Date(), ...info });
  }
  let from = 0;
  if (last) {
    from = firstAfter(docs, last._id);
    if (from === 0 || docs[from - 1]!._id !== last._id) throw new PublishError(`the largest _id in positionStats ("${last._id}") is not a document of this set. Nothing was changed.`);
  }
  options.onStart?.(from);
  for (let i = from; i < docs.length; i += batchSize) {
    const batch = docs.slice(i, i + batchSize);
    const started = Date.now();
    await insert(positions, batch);
    options.onBatch?.(i + batch.length, docs.length, Date.now() - started);
  }
  return { inserted: docs.length - from, skipped: from, alreadyReady: false };
}

// Errors worth another attempt: anything the driver or the server reports (a closed or
// timed-out connection, no server found, a primary stepping down), and Node's own network and
// DNS errors, EXCEPT what a retry can't cure: a duplicate key (11000), not allowed (13), wrong
// password (18), and Atlas's own refusals such as "over your space quota" (8000).
const NOT_TRANSIENT = new Set([11000, 13, 18, 8000]);
// Node's codes for "the network or the name lookup failed". A DNS failure while connecting
// (the SRV lookup of a mongodb+srv:// address, or the host's own lookup) is a plain Error
// from Node, not a MongoError: the first full upload ended on "querySrv ECONNREFUSED" for
// exactly that reason (1 Dec 2026).
const NETWORK_CODES = new Set(["ENOTFOUND", "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EAI_AGAIN", "ENETUNREACH"]);
const DNS_CALL = /\b(querySrv|queryTxt|getaddrinfo)\b/;
function isNetworkError(err: unknown, depth = 0): boolean {
  if (!(err instanceof Error) || depth > 5) return false;
  const e = err as Error & { code?: unknown; syscall?: unknown };
  if (typeof e.code === "string" && NETWORK_CODES.has(e.code)) return true;
  if ((typeof e.syscall === "string" && DNS_CALL.test(e.syscall)) || DNS_CALL.test(e.message)) return true;
  // The driver and Node wrap the first error: look at what it was caused by too.
  return isNetworkError(e.cause, depth + 1);
}
export function isTransient(err: unknown): boolean {
  if (err instanceof PublishError) return false;
  if (err instanceof MongoServerError && NOT_TRANSIENT.has(Number(err.code))) return false;
  return err instanceof MongoError || isNetworkError(err);
}

// The upload's connection gives up on a silent socket. Without this the driver waits for as
// long as the operating system keeps the connection: in the first full upload one batch
// "took" 308,861 ms and 8,000 documents took 16 minutes, with nothing failing and so nothing
// retried. A batch normally takes about 3 s, so 60 s of silence means the connection is dead;
// the insert then fails with a timeout (a MongoError: transient) and the upload resumes on a
// fresh connection.
export const UPLOAD_SOCKET_TIMEOUT_MS = 60_000;
// How long to look for a usable server, and to open one connection, before failing (the
// driver's defaults are 30 s each).
export const SERVER_SELECTION_TIMEOUT_MS = 20_000;
export const CONNECT_TIMEOUT_MS = 20_000;
export const uploadTimeouts = (socketTimeoutMS = UPLOAD_SOCKET_TIMEOUT_MS) => ({ socketTimeoutMS, serverSelectionTimeoutMS: SERVER_SELECTION_TIMEOUT_MS, connectTimeoutMS: CONNECT_TIMEOUT_MS });

// An error's message with anything that looks like a connection string taken out.
export function safeMessage(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).replace(/mongodb(\+srv)?:\/\/\S+/gi, "mongodb://<hidden>");
}

export interface RetryOptions extends PublishOptions {
  waitsMs?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
  onRetry?: (attempt: number, of: number, waitMs: number, error: string) => void;
}

// publish(), with a fresh connection per attempt. A transient failure waits and tries again,
// continuing after the largest _id that arrived. Five failures IN A ROW (waits of 15 s, 30 s,
// 60 s, 120 s, 240 s) and it gives up; an attempt that got documents in starts the count again.
export async function publishWithRetries(
  connect: () => Promise<{ db: Db; close: () => Promise<void> }>,
  docs: readonly PositionDoc[],
  info: SetInfo,
  options: RetryOptions = {},
): Promise<Published & { retries: number }> {
  const { waitsMs = RETRY_WAITS_MS, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = options;
  let failures = 0;
  let retries = 0;
  // What the FIRST attempt found already there: the rest is what this run put in.
  let skipped: number | null = null;
  for (;;) {
    let progressed = false;
    let connection: { db: Db; close: () => Promise<void> } | null = null;
    try {
      connection = await connect();
      const r = await publish(connection.db, docs, info, {
        ...options,
        onBatch: (done, total, ms) => {
          progressed = true;
          options.onBatch?.(done, total, ms);
        },
        onStart: (from) => {
          skipped ??= from;
          options.onStart?.(from);
        },
      });
      const before = skipped ?? r.skipped;
      return { inserted: docs.length - before, skipped: before, alreadyReady: r.alreadyReady, retries };
    } catch (err) {
      if (!isTransient(err)) throw err;
      if (progressed) failures = 0;
      if (failures >= waitsMs.length) {
        throw new PublishError(`the upload failed ${waitsMs.length + 1} times in a row (last: ${safeMessage(err)}). What arrived is kept: run the same command again to continue.`, { cause: err });
      }
      const wait = waitsMs[failures]!;
      failures++;
      retries++;
      options.onRetry?.(failures, waitsMs.length, wait, safeMessage(err));
      await sleep(wait);
    } finally {
      await connection?.close().catch(() => undefined);
    }
  }
}

export interface Verified {
  documents: number;
  positions: number;
  totalGames: number;
  indexes: string[];
  dataBytes: number;
  indexBytes: number;
  countedMb: number;
  problems: string[];
}

// After the upload, from the server: the document count, the positions and games added up
// over every document (one aggregation), the indexes (exactly one: _id) and the size the
// storage gate will see (size + totalIndexSize, as backend/src/lib/storage.ts reads it).
export async function verify(db: Db, info: SetInfo, budgetMb = REFERENCE_BUDGET_MB): Promise<Verified> {
  const { positions } = collections(db);
  const documents = await positions.countDocuments({});
  const [sum] = await positions
    .aggregate<{ positions: number; games: number }>([
      { $project: { _id: 0, band: { $objectToArray: "$bands" } } },
      { $unwind: "$band" },
      { $group: { _id: null, positions: { $sum: 1 }, games: { $sum: "$band.v.total" } } },
    ])
    .toArray();
  const indexes = (await positions.indexes()).map((i) => String(i.name));
  await db.admin().command({ fsync: 1 }).catch(() => undefined); // a local server only knows its index size after a checkpoint; Atlas M0 may refuse this, and doesn't need it
  const [stats] = await positions.aggregate<{ storageStats: { size: number; totalIndexSize: number } }>([{ $collStats: { storageStats: {} } }]).toArray();
  const dataBytes = Number(stats?.storageStats.size ?? 0);
  const indexBytes = Number(stats?.storageStats.totalIndexSize ?? 0);
  const countedMb = (dataBytes + indexBytes) / MB;
  const problems: string[] = [];
  if (documents !== info.documents) problems.push(`${documents.toLocaleString()} documents, expected ${info.documents.toLocaleString()}`);
  if (Number(sum?.positions ?? 0) !== info.positions) problems.push(`${Number(sum?.positions ?? 0).toLocaleString()} positions in a band, expected ${info.positions.toLocaleString()}`);
  if (Number(sum?.games ?? 0) !== info.totalGames) problems.push(`the totals add up to ${Number(sum?.games ?? 0).toLocaleString()}, expected ${info.totalGames.toLocaleString()}`);
  if (indexes.length !== 1 || indexes[0] !== "_id_") problems.push(`indexes are [${indexes.join(", ")}], expected only _id_`);
  if (dataBytes !== info.dataBytes) problems.push(`the documents are ${dataBytes.toLocaleString()} bytes on the server, ${info.dataBytes.toLocaleString()} locally`);
  if (countedMb > budgetMb) problems.push(`${countedMb.toFixed(1)} MB on the server: over the ${budgetMb} MB budget`);
  return { documents, positions: Number(sum?.positions ?? 0), totalGames: Number(sum?.games ?? 0), indexes, dataBytes, indexBytes, countedMb, problems };
}

// Named documents on the server against what they should be. Returns the problems found.
export async function spotCheck(db: Db, expected: readonly PositionDoc[]): Promise<string[]> {
  const { positions } = collections(db);
  const problems: string[] = [];
  for (const want of expected) {
    const got = await positions.findOne({ _id: want._id });
    if (!got) problems.push(`"${want._id}" is missing`);
    else if (!isDeepStrictEqual(JSON.parse(JSON.stringify(got)), JSON.parse(JSON.stringify(want)))) problems.push(`"${want._id}" differs from the local one`);
  }
  return problems;
}

// "uploading" → "ready", only for this set. False when the marker wasn't this set's or was
// no longer "uploading" (someone else changed it).
export async function markReady(db: Db, info: SetInfo, serverBytes: number): Promise<boolean> {
  const r = await collections(db).meta.updateOne({ _id: MARKER_ID, setId: info.setId, status: "uploading" }, { $set: { status: "ready", readyAt: new Date(), serverBytes } });
  return r.modifiedCount === 1;
}

// Deletes the positions and the marker. Only the marker document is removed from
// referenceMeta; the collection itself goes only when that leaves it empty.
export async function dropSet(db: Db): Promise<void> {
  const { positions, meta } = collections(db);
  const names = new Set((await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name));
  if (names.has(POSITION_STATS_COLLECTION)) await positions.drop();
  if (names.has(REFERENCE_META_COLLECTION)) {
    await meta.deleteOne({ _id: MARKER_ID });
    if ((await meta.countDocuments({})) === 0) await meta.drop();
  }
}

// One position's document built straight from rows of the local `merged` table, WITHOUT the
// pruning query: an independent second way to the same document, for the spot checks.
// Null when no band has enough games.
export function docFromCounts(fen: string, rows: readonly { band: number; uci: string; w: number; d: number; l: number }[], min = MIN_POSITION_GAMES, top = TOP_MOVES): PositionDoc | null {
  const bands: PositionDoc["bands"] = {};
  for (const [index, name] of BANDS.entries()) {
    const moves = rows.filter((r) => Number(r.band) === index).map((r) => [r.uci, Number(r.w), Number(r.d), Number(r.l)] as const);
    const total = moves.reduce((n, m) => n + m[1] + m[2] + m[3], 0);
    if (total < min) continue;
    const n = (m: (typeof moves)[number]) => m[1] + m[2] + m[3];
    bands[name as Band] = { total, moves: [...moves].sort((a, b) => n(b) - n(a) || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).slice(0, top) };
  }
  return Object.keys(bands).length > 0 ? { _id: fen, bands } : null;
}
