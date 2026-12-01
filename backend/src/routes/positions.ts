import { Router } from "express";
import { z } from "zod";
import { BadFenError, type PositionStore } from "../lib/positions.js";
import { parseOr400 } from "../lib/validate.js";
import { HttpError } from "../middleware/errorHandler.js";

// Strict: an unknown key is a 400, like the summary's filters. A FEN is 4 to 6 fields; the
// longest legal one is well under 100 characters.
const statsQuery = z.strictObject({ fen: z.string().min(10).max(100) });

// GET /api/positions/stats?fen=<FEN>
//
// What players of each rating band played in this position (the game review's panel).
// - 200 { available: true, found: true, fen, bands: { "<band>": { total, moves: [{ uci, w, d, l }] } } }
//   All the bands of the position in one answer (they are one document), so the page switches
//   band without another request. w / d / l are from the side to move.
// - 200 { available: true, found: false, fen }: fewer than 20 games in every band.
// - 200 { available: false }: the published set can't be read right now (lib/positions.ts,
//   the hard rule). Not an error status: the page just shows no statistics.
// - 400 bad_fen.
export function positionsRouter({ positions }: { positions: PositionStore }): Router {
  const router = Router();

  router.get("/positions/stats", async (req, res) => {
    const { fen } = parseOr400(statsQuery, req.query, "Invalid query: expected ?fen=<FEN>");
    let answer;
    try {
      answer = await positions.lookup(fen);
    } catch (err) {
      if (err instanceof BadFenError) throw new HttpError(400, "That isn't a chess position (FEN) we can read.", "bad_fen");
      throw err;
    }
    // A published set never changes (a new one needs a new backend), so the browser may keep
    // an answer for an hour. "Not available" is never kept: it can change any minute.
    res.set("Cache-Control", answer.available ? "public, max-age=3600" : "no-store");
    res.json(answer);
  });

  return router;
}
