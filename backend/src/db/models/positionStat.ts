import { Schema, model } from "mongoose";
import { POSITION_STATS_COLLECTION, REFERENCE_META_COLLECTION } from "../../lib/storage.js";

// The two collections scripts/import-positions publishes (CLAUDE.md §7, §9). The API only
// READS them, and only through lib/positions.ts, which enforces the hard rule (the marker
// must say "ready" for the set this code was built for).
//
// autoCreate / autoIndex off: Mongoose must never create these collections or an index on
// them. An empty positionStats made by the API would look like a half-finished upload to the
// import script, and the published set is checked to have exactly one index (_id).

// One position's statistics in one band: how often each move was played there and how those
// games ended, FROM THE SIDE TO MOVE (w = the mover won). moves: [uci, w, d, l], most played
// first, at most 8. total counts every move played there, also the ones not listed.
export interface BandStats {
  total: number;
  moves: [string, number, number, number][];
}

export interface PositionStatDoc {
  // The normalized FEN (chess/fen.ts): the lookup key, no other index.
  _id: string;
  // Only the bands with at least 20 games: "0-1199" | "1200-1599" | "1600-1999" | "2000+".
  bands: Record<string, BandStats>;
}

const positionStatSchema = new Schema<PositionStatDoc>(
  { _id: { type: String, required: true }, bands: { type: Schema.Types.Mixed, required: true } },
  { collection: POSITION_STATS_COLLECTION, versionKey: false, autoCreate: false, autoIndex: false },
);

export const PositionStat = model<PositionStatDoc>("PositionStat", positionStatSchema);

// The marker document { _id: "positionStats" }: what was published and whether it is whole.
// Only the three fields the hard rule reads are declared; the rest stays in the database.
export interface ReferenceMetaDoc {
  _id: string;
  status?: string;
  setId?: string;
  format?: number;
}

const referenceMetaSchema = new Schema<ReferenceMetaDoc>(
  { _id: { type: String, required: true }, status: String, setId: String, format: Number },
  { collection: REFERENCE_META_COLLECTION, versionKey: false, autoCreate: false, autoIndex: false },
);

export const ReferenceMeta = model<ReferenceMetaDoc>("ReferenceMeta", referenceMetaSchema);
