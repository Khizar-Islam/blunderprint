import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { checkUnique, rowsOfTsv, toJson, type OpeningRow } from "./openings.js";

// The openings generator (chunk E). The committed JSON itself is checked in the backend
// (chess/openings.test.ts replays every row); here, the functions that make it.

const HEADER = "eco\tname\tpgn";

describe("rowsOfTsv", () => {
  it("plays each row's moves and adds the position, normalized as the app does", () => {
    const rows = rowsOfTsv([HEADER, "B00\tKing's Pawn\t1. e4", "B20\tSicilian Defense\t1. e4 c5", ""].join("\n"));
    assert.deepEqual(rows, [
      // No en-passant square: after 1. e4 no black pawn can take on e3.
      ["B00", "King's Pawn", "1. e4", "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq -"],
      ["B20", "Sicilian Defense", "1. e4 c5", "rnbqkbnr/pp1ppppp/8/2p5/4P3/8/PPPP1PPP/RNBQKBNR w KQkq -"],
    ]);
  });

  it("keeps the en-passant square only when the capture is legal", () => {
    const [row] = rowsOfTsv([HEADER, "B00\tTest\t1. e4 a6 2. e5 d5"].join("\n"));
    assert.equal(row![3], "rnbqkbnr/1pp1pppp/p7/3pP3/8/8/PPPP1PPP/RNBQKBNR w KQkq d6");
  });

  it("reads Windows line endings", () => {
    assert.equal(rowsOfTsv(`${HEADER}\r\nA00\tAmar Opening\t1. Nh3\r\n`).length, 1);
  });

  it("refuses another header, a short row, a bad ECO code, and an illegal move", () => {
    assert.throws(() => rowsOfTsv("eco\tname\tpgn\tuci\nA00\tx\t1. Nh3\tg1h3"), /unexpected header/);
    assert.throws(() => rowsOfTsv(`${HEADER}\nA00\tAmar Opening`), /row 2: not "eco, name, pgn"/);
    assert.throws(() => rowsOfTsv(`${HEADER}\nZ99\tNope\t1. e4`), /row 2/);
    assert.throws(() => rowsOfTsv(`${HEADER}\nA00\tok\t1. Nh3\nA00\tbad\t1. e4 e5 2. Ke3`), /row 3: illegal move Ke3/);
    assert.throws(() => rowsOfTsv(`${HEADER}\nA00\tbad\t1. hello`), /row 2: unreadable moves/);
  });
});

describe("checkUnique", () => {
  it("refuses two names for one position (two move orders)", () => {
    const rows = rowsOfTsv([HEADER, "A00\tOne\t1. Nf3 d5 2. g3", "A00\tTwo\t1. g3 d5 2. Nf3"].join("\n"));
    assert.throws(() => checkUnique(rows), /two openings reach one position: "One" and "Two"/);
    assert.doesNotThrow(() => checkUnique(rows.slice(0, 1)));
  });
});

describe("toJson", () => {
  it("writes one row per line and reads back the same", () => {
    const rows: OpeningRow[] = [
      ["A00", "Amar Opening", "1. Nh3", "x"],
      ["C20", "King's Pawn Game: \"Quoted\"", "1. e4 e5", "y"],
    ];
    const json = toJson(rows);
    assert.equal(json.split("\n").length, 5);
    assert.deepEqual(JSON.parse(json), rows);
  });
});
