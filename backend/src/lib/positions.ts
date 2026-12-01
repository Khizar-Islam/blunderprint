import mongoose from "mongoose";
import { normalizeFen } from "../chess/fen.js";
import { PositionStat, ReferenceMeta, type BandStats, type PositionStatDoc, type ReferenceMetaDoc } from "../db/models/positionStat.js";
import { errorMessage, logger } from "./logger.js";

// Stage 4 chunk F: reading the position statistics (what players of a rating band played in
// a position, from millions of Lichess games; CLAUDE.md §7, §9).
//
// THE HARD RULE: positionStats is read only while the marker document
// referenceMeta { _id: "positionStats" } says status "ready" AND names the set and the
// document format this code was built for. The import script writes straight into
// positionStats, so the collection can be half-full; only the marker says it is whole and
// verified. In every other case (no marker, "uploading", another set, another format, the
// marker unreadable) the answer is "not available" and positionStats is not touched.
//
// A set published again gets a new id, so reading it needs a commit that changes this constant.
export const POSITION_SET_ID = "87f1fea69dd537dc";
export const POSITION_SET_FORMAT = 1;
export const POSITION_MARKER_ID = "positionStats";

export const BANDS = ["0-1199", "1200-1599", "1600-1999", "2000+"] as const;
export type Band = (typeof BANDS)[number];

export interface MoveStats {
  uci: string;
  // Games in which this move was played here, by how they ended for the player who made it.
  w: number;
  d: number;
  l: number;
}

export type PositionAnswer =
  | { available: false }
  // found: false = the position has fewer than 20 games in every band (it isn't in the set).
  | { available: true; found: false; fen: string }
  | { available: true; found: true; fen: string; bands: Partial<Record<Band, { total: number; moves: MoveStats[] }>> };

export interface PositionStore {
  // Whether the published set may be read right now (cached, never throws).
  ready(): Promise<boolean>;
  // Throws BadFenError for a FEN chess.js can't load; otherwise never throws for a missing
  // position or an unavailable set.
  lookup(fen: string): Promise<PositionAnswer>;
}

export class BadFenError extends Error {}

export interface PositionStoreOptions {
  // How long the marker's state is believed (5 minutes): every request isn't two reads.
  markerCacheMs?: number;
  // A failed marker read is "not available", but only for this long (30 s), then it's tried again.
  markerRetryMs?: number;
  // How many recent positions are kept in memory. A document is ~650 bytes, so 500 is under 1 MB.
  maxCached?: number;
  now?: () => number;
  // Tests replace the two reads.
  readMarker?: () => Promise<ReferenceMetaDoc | null>;
  readPosition?: (id: string) => Promise<PositionStatDoc | null>;
}

// Without a live connection Mongoose would queue a read for 10 seconds before failing it.
// The statistics are an extra: no connection is simply "not available", at once.
function connected<T>(read: () => Promise<T>): Promise<T> {
  if (mongoose.connection.readyState !== 1) return Promise.reject(new Error("no database connection"));
  return read();
}

const isReady = (m: ReferenceMetaDoc | null) => !!m && m.status === "ready" && m.setId === POSITION_SET_ID && m.format === POSITION_SET_FORMAT;

function toAnswer(fen: string, doc: PositionStatDoc | null): PositionAnswer {
  if (!doc) return { available: true, found: false, fen };
  const bands: Partial<Record<Band, { total: number; moves: MoveStats[] }>> = {};
  for (const band of BANDS) {
    const b: BandStats | undefined = doc.bands?.[band];
    if (b) bands[band] = { total: b.total, moves: b.moves.map(([uci, w, d, l]) => ({ uci, w, d, l })) };
  }
  return { available: true, found: true, fen, bands };
}

export function createPositionStore({
  markerCacheMs = 5 * 60_000,
  markerRetryMs = 30_000,
  maxCached = 500,
  now = Date.now,
  readMarker = () => connected(() => ReferenceMeta.findById(POSITION_MARKER_ID).lean<ReferenceMetaDoc>().exec()),
  readPosition = (id) => connected(() => PositionStat.findById(id).lean<PositionStatDoc>().exec()),
}: PositionStoreOptions = {}): PositionStore {
  // The marker's state as a cached promise: simultaneous requests share one read.
  let marker: { until: number; ready: Promise<boolean> } | null = null;
  // Recent answers by normalized FEN, "not in the set" included. A Map remembers insertion
  // order, so the first key is the least recently used one (a hit is deleted and set again).
  const recent = new Map<string, PositionAnswer>();
  let wasReady = false;

  function ready(): Promise<boolean> {
    const at = now();
    if (!marker || at >= marker.until) {
      const entry: { until: number; ready: Promise<boolean> } = {
        until: at + markerCacheMs,
        ready: readMarker()
          .then(isReady)
          .catch((err: unknown) => {
            logger.warn("position_set_unreadable", { error: errorMessage(err) });
            entry.until = at + markerRetryMs;
            return false;
          })
          .then((ok) => {
            // Another state than last time: whatever was remembered belongs to the old one.
            if (ok !== wasReady) {
              recent.clear();
              logger.info("position_set_state", { ready: ok, setId: POSITION_SET_ID });
            }
            wasReady = ok;
            return ok;
          }),
      };
      marker = entry;
    }
    return marker.ready;
  }

  async function lookup(fen: string): Promise<PositionAnswer> {
    let id: string;
    try {
      id = normalizeFen(fen);
    } catch {
      throw new BadFenError("Invalid FEN");
    }
    if (!(await ready())) return { available: false };
    const hit = recent.get(id);
    if (hit) {
      recent.delete(id);
      recent.set(id, hit);
      return hit;
    }
    const answer = toAnswer(id, await readPosition(id));
    // The marker may have changed while the document was being read: don't remember an
    // answer for a state that is gone.
    if (wasReady) {
      recent.set(id, answer);
      if (recent.size > maxCached) recent.delete(recent.keys().next().value!);
    }
    return answer;
  }

  return { ready, lookup };
}
