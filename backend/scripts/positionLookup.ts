// One position looked up in the published position statistics, through the API's own code
// (lib/positions.ts: the marker check, then one read by _id). READ-ONLY: it writes nothing.
//   npm run positions:lookup                       (the position after 1. e4, Black to move)
//   npm run positions:lookup -- "<FEN>"            (any position, 4 to 6 FEN fields)
//   npm run positions:lookup -- --json <fens.json> <out.json>   (answers as JSON, for the UI checks)
//
// It prints every band's moves with their win / draw / loss counts, which are from the side
// to move, and each read's round trip from this machine (the network to Atlas included).
import { readFileSync, writeFileSync } from "node:fs";
import { Chess } from "chess.js";
import mongoose from "mongoose";
import { loadEnv } from "../src/config/env.js";
import { BANDS, POSITION_SET_FORMAT, POSITION_SET_ID, createPositionStore } from "../src/lib/positions.js";

const AFTER_E4 = "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1";
const fen = process.argv[2] ?? AFTER_E4;
const pct = (n: number, of: number) => `${((100 * n) / of).toFixed(1)}%`.padStart(6);
const num = (n: number) => n.toLocaleString("en-US").padStart(11);

const env = loadEnv();
await mongoose.connect(env.MONGODB_URI, { serverSelectionTimeoutMS: 10_000 });
try {
  const store = createPositionStore();
  // --json <fens.json> <out.json>: the route's own answers for a list of FENs, keyed by the
  // normalized FEN. This is the file web/scripts/ui-cdp.mjs serves in place of the route
  // (UI_POSITIONS_MOCK) when the pages are checked against an API without it.
  if (process.argv[2] === "--json") {
    const [input, output] = [process.argv[3], process.argv[4]];
    if (!input || !output) throw new Error("usage: npm run positions:lookup -- --json <fens.json> <out.json>");
    const answers: Record<string, unknown> = {};
    for (const one of JSON.parse(readFileSync(input, "utf8")) as string[]) {
      const answer = await store.lookup(one);
      if (answer.available) answers[answer.fen] = answer;
    }
    writeFileSync(output, JSON.stringify(answers));
    console.log(`${Object.keys(answers).length} positions written to ${output}`);
    process.exit(0);
  }
  let t = Date.now();
  const ready = await store.ready();
  console.log(`marker: ${ready ? "ready" : "NOT ready"} for set ${POSITION_SET_ID}, format ${POSITION_SET_FORMAT} (${Date.now() - t} ms)`);
  t = Date.now();
  const answer = await store.lookup(fen);
  console.log(`lookup: ${Date.now() - t} ms`);
  t = Date.now();
  await store.lookup(fen);
  console.log(`the same again (from memory): ${Date.now() - t} ms`);
  if (!answer.available) console.log("not available");
  else if (!answer.found) console.log(`${answer.fen}\nnot in the set (fewer than 20 games in every band)`);
  else {
    const mover = answer.fen.split(" ")[1] === "w" ? "White" : "Black";
    console.log(`${answer.fen}\n${mover} to move: w / d / l are ${mover}'s results`);
    for (const band of BANDS) {
      const b = answer.bands[band];
      if (!b) {
        console.log(`\n${band}: not in the set`);
        continue;
      }
      const listed = b.moves.reduce((n, m) => n + m.w + m.d + m.l, 0);
      console.log(`\n${band}: ${b.total.toLocaleString("en-US")} games (${(b.total - listed).toLocaleString("en-US")} in moves not listed)`);
      console.log(`  move    uci        games  share     win    draw    loss`);
      for (const m of b.moves) {
        const n = m.w + m.d + m.l;
        // SAN the way the page works it out: from the FEN and the UCI move, nothing stored.
        const san = new Chess(`${answer.fen} 0 1`).move({ from: m.uci.slice(0, 2), to: m.uci.slice(2, 4), promotion: m.uci[4] }).san;
        console.log(`  ${san.padEnd(7)} ${m.uci.padEnd(5)} ${num(n)} ${pct(n, b.total)}  ${pct(m.w, n)}  ${pct(m.d, n)}  ${pct(m.l, n)}   (${m.w.toLocaleString("en-US")} / ${m.d.toLocaleString("en-US")} / ${m.l.toLocaleString("en-US")})`);
      }
    }
  }
} finally {
  await mongoose.disconnect();
}
