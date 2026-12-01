import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { Chess } from "chess.js";
import { normalizedFenOf } from "../../../backend/src/chess/fen.js";
import { sanMovesFromText } from "../../../backend/src/importers/normalize.js";
import { ROOT } from "./paths.js";

// Stage 4 chunk E: the opening names, by position (CLAUDE.md §7 "openings").
//
//   npm run openings        (from scripts/import-positions; by hand, only for a new pinned commit)
//
// Lichess's chess-openings (CC0) is five TSV files, a.tsv to e.tsv, with one row per named
// opening: its ECO code, its name, and the moves that reach it ("1. e4 c5 2. Nf3"). This script
// plays every row's moves with chess.js and writes the position they reach, as text, next to the
// row: backend/src/chess/openings.json. The API loads that file into memory and names a game by
// the deepest position of its first moves that is in it.
//
// The position text is made by the backend's own normalizedFenOf (imported, not copied), so the
// keys follow exactly the rule the app uses for its own games (§8.4). Upstream also publishes
// files with an "epd" column, but those are made by a Python script with its own rule for the
// en-passant square: not used.
//
// PINNED: the files are fetched at one exact commit and each file's SHA-256 is checked, so a
// rerun gives the same JSON byte for byte, and a new upstream version is a deliberate change
// (new commit + new checksums here, then a commit of the new JSON).
export const OPENINGS_COMMIT = "48a8c0e733facfdc9a3723fe882e51ec28014074"; // 20 Nov 2026
export const OPENINGS_FILES: Record<string, string> = {
  "a.tsv": "3282e4c9155289a29224f9a85fba0decb46efa35c2fa5e39662d2ac48fb0f793",
  "b.tsv": "2744a3890879bd9dce79093147fe5b6c3a9d9d42a3388af698e67b6829be1c48",
  "c.tsv": "447bbd4b15d68067b150faf12bf66aa14b18582cf80d736aaa7c0081131806ef",
  "d.tsv": "1cf4057a8aece94f27bb3f278ad410ee2844831a642364eeceaafa091dbcceda",
  "e.tsv": "48c6f6645b031a5937c8386839debab0e2e48837251687ba1afb6369677f8546",
};
export const OPENINGS_JSON = path.resolve(ROOT, "../../backend/src/chess/openings.json");

// One row of the JSON: [eco, name, pgn, epd]. epd = the position after the moves, normalized.
export type OpeningRow = [eco: string, name: string, pgn: string, epd: string];

// fen.ts takes the backend's copy of chess.js's Chess class; this package has its own copy of
// the same version (see replay.ts for why that needs a cast).
const fenOf = (chess: Chess) => normalizedFenOf(chess as unknown as Parameters<typeof normalizedFenOf>[0]);

// The rows of one TSV file (header "eco\tname\tpgn"). Throws on anything it can't use: a row
// with a missing column, moves chess.js refuses. A generated file with holes would silently
// name games wrong.
export function rowsOfTsv(text: string, file = "tsv"): OpeningRow[] {
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== "");
  if (lines[0] !== "eco\tname\tpgn") throw new Error(`${file}: unexpected header "${lines[0]}"`);
  return lines.slice(1).map((line, i) => {
    const [eco, name, pgn, ...extra] = line.split("\t");
    if (!eco || !name || !pgn || extra.length > 0 || !/^[A-E]\d\d$/.test(eco)) throw new Error(`${file} row ${i + 2}: not "eco, name, pgn"`);
    const sans = sanMovesFromText(pgn);
    if (!sans || sans.length === 0) throw new Error(`${file} row ${i + 2}: unreadable moves "${pgn}"`);
    const chess = new Chess();
    for (const san of sans) {
      try {
        chess.move(san);
      } catch {
        throw new Error(`${file} row ${i + 2}: illegal move ${san} in "${pgn}"`);
      }
    }
    return [eco, name, pgn, fenOf(chess)];
  });
}

// All files together. One position must have ONE name: two rows reaching the same position
// would make the name depend on the order of the rows.
export function checkUnique(rows: OpeningRow[]): void {
  const seen = new Map<string, string>();
  for (const [, name, , epd] of rows) {
    const other = seen.get(epd);
    if (other !== undefined) throw new Error(`two openings reach one position: "${other}" and "${name}"`);
    seen.set(epd, name);
  }
}

// One row per line, so a new pinned commit shows up as a readable diff.
export const toJson = (rows: OpeningRow[]) => `[\n${rows.map((r) => JSON.stringify(r)).join(",\n")}\n]\n`;

async function main() {
  const rows: OpeningRow[] = [];
  for (const [file, sha256] of Object.entries(OPENINGS_FILES)) {
    const url = `https://raw.githubusercontent.com/lichess-org/chess-openings/${OPENINGS_COMMIT}/${file}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(60_000) });
    if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
    const bytes = Buffer.from(await res.arrayBuffer());
    const got = createHash("sha256").update(bytes).digest("hex");
    if (got !== sha256) throw new Error(`${file}: checksum ${got}, expected ${sha256} (the pinned commit's file changed?)`);
    const fileRows = rowsOfTsv(bytes.toString("utf8"), file);
    console.log(`${file}: ${fileRows.length} openings`);
    rows.push(...fileRows);
  }
  checkUnique(rows);
  const json = toJson(rows);
  writeFileSync(OPENINGS_JSON, json);
  const deepest = Math.max(...rows.map((r) => sanMovesFromText(r[2])!.length));
  console.log(`${rows.length} openings, the deepest ${deepest} plies, ${(json.length / 1024).toFixed(0)} KB → ${OPENINGS_JSON}`);
}

// Only when run as a script (the tests import the functions above).
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(ROOT, "src/openings.ts")) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
