import { BANDS, type Band } from "./config.js";

// Three ways to store the same pruned statistics, measured against each other in chunk B.
// Atlas M0 counts the documents UNCOMPRESSED plus the indexes, so every repeated field name
// and every repeated FEN is paid for in full.

export interface PrunedMove {
  uci: string;
  // Only chunk B's measurement carries it (shape A). The full build stores no SAN: it is
  // worked out from the position and the UCI move when a position is read.
  san?: string;
  w: number;
  d: number;
  l: number;
}

// One position in one band, as the local pipeline gives it.
export interface PrunedRow {
  fen: string;
  band: number; // index in BANDS
  total: number;
  moves: PrunedMove[];
}

// The lookup key of shapes A and B: the position and the band.
export const positionId = (fen: string, band: Band) => `${fen}|${band}`;

// A: CLAUDE.md §7 as first written. fen and band are in _id AND as fields; every move repeats
// five field names.
export function shapeA(r: PrunedRow) {
  const band = BANDS[r.band]!;
  return { _id: positionId(r.fen, band), fen: r.fen, band, total: r.total, moves: r.moves.map(({ uci, san = "", w, d, l }) => ({ uci, san, w, d, l })) };
}

// B: nothing stored twice. fen and band are read back from _id; san is left out (the route
// can write it from the FEN and the UCI move with chess.js); a move is [uci, w, d, l].
export function shapeB(r: PrunedRow) {
  return { _id: positionId(r.fen, BANDS[r.band]!), total: r.total, moves: r.moves.map(({ uci, w, d, l }) => [uci, w, d, l] as const) };
}

// C: one document per POSITION with its bands inside, moves as in B. One _id and one index
// entry where A and B have up to four.
export function shapeC(rows: PrunedRow[]) {
  const bands: Partial<Record<Band, { total: number; moves: (readonly [string, number, number, number])[] }>> = {};
  for (const r of rows) bands[BANDS[r.band]!] = { total: r.total, moves: r.moves.map(({ uci, w, d, l }) => [uci, w, d, l] as const) };
  return { _id: rows[0]!.fen, bands };
}

// Rows sorted by fen → one group per position.
export function* byPosition(rows: Iterable<PrunedRow>): Generator<PrunedRow[]> {
  let group: PrunedRow[] = [];
  for (const r of rows) {
    if (group.length > 0 && group[0]!.fen !== r.fen) {
      yield group;
      group = [];
    }
    group.push(r);
  }
  if (group.length > 0) yield group;
}
