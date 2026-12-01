import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Chess } from "chess.js";
import { sanMovesFromText } from "../importers/normalize.js";
import { normalizedFenOf, normalizeFen } from "./fen.js";
import { OPENING_PLIES, OPENING_ROWS, openingAt, openingOf } from "./openings.js";

// The committed openings.json (Stage 4 chunk E) against our own FEN rule: every row's moves
// are played again here, and the position they reach must be the one stored in the row. If
// fen.ts ever changes its rule, or the file is edited by hand, this fails; without it, opening
// lookups would silently miss (the names would just stop matching).

describe("openings.json", () => {
  it("has the rows of the pinned commit", () => {
    assert.equal(OPENING_ROWS.length, 3865);
  });

  it("every row's moves reach exactly the position stored with it", () => {
    let deepest = 0;
    for (const [eco, name, pgn, epd] of OPENING_ROWS) {
      assert.match(eco, /^[A-E]\d\d$/, name);
      assert.ok(name.length > 0 && name.length <= 120, `name length: ${name}`);
      const sans = sanMovesFromText(pgn);
      assert.ok(sans && sans.length > 0, `readable moves: ${name}`);
      const chess = new Chess();
      for (const san of sans) chess.move(san);
      assert.equal(normalizedFenOf(chess), epd, `${eco} ${name}: ${pgn}`);
      deepest = Math.max(deepest, sans.length);
    }
    // A row deeper than the lookup would never be found: raise OPENING_PLIES with the file.
    assert.ok(deepest <= OPENING_PLIES, `deepest row ${deepest} plies, lookup ${OPENING_PLIES}`);
  });

  it("names each position once, and the stored text is already normalized", () => {
    const seen = new Set<string>();
    for (const [, name, , epd] of OPENING_ROWS) {
      assert.ok(!seen.has(epd), `two rows for one position: ${name}`);
      seen.add(epd);
    }
    // Spot check through the other normalizer (it loads the FEN in chess.js again).
    for (const row of [OPENING_ROWS[0]!, OPENING_ROWS[1932]!, OPENING_ROWS.at(-1)!]) assert.equal(normalizeFen(row[3]), row[3]);
  });

  it("names every legal first move, so a game always has an opening", () => {
    for (const san of new Chess().moves()) {
      const chess = new Chess();
      chess.move(san);
      assert.ok(openingAt(normalizedFenOf(chess)), `1. ${san}`);
    }
  });
});

describe("openingAt", () => {
  it("finds a position by any move order, and nothing for an unnamed one", () => {
    const after = (moves: string) => {
      const chess = new Chess();
      for (const san of moves.split(" ")) chess.move(san);
      return normalizedFenOf(chess);
    };
    assert.deepEqual(openingAt(after("e4 c5")), { eco: "B20", name: "Sicilian Defense" });
    // Two move orders, one position, one name.
    assert.deepEqual(openingAt(after("Nf3 d5 g3")), openingAt(after("g3 d5 Nf3")));
    assert.ok(openingAt(after("Nf3 d5 g3")));
    assert.equal(openingAt(after("a4 h5 Ra3 Rh6")), undefined);
    assert.equal(openingAt("rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -"), undefined);
  });
});

describe("openingOf", () => {
  const platform = { eco: "A04", name: "Zukertort Opening" };
  const byPosition = { eco: "A05", name: "King's Indian Attack", ply: 5 };

  it("prefers the opening named by position, and falls back to the platform's", () => {
    assert.deepEqual(openingOf({ opening: platform, features: { opening: byPosition } }), byPosition);
    // Not analysed yet / the PGN didn't replay / nothing matched: the platform's name.
    assert.deepEqual(openingOf({ opening: platform }), platform);
    assert.deepEqual(openingOf({ opening: platform, features: {} }), platform);
    assert.deepEqual(openingOf({ opening: platform, features: null }), platform);
    assert.equal(openingOf({}), undefined);
  });
});
