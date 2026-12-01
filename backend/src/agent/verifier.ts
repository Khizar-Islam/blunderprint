import { colourIn, COLOUR_RULE } from "./colour.js";
import { Types } from "mongoose";
import { FEATURES_VERSION } from "../chess/features.js";
import { Game } from "../db/models/game.js";
import type { AgentContext } from "./context.js";
import type { DraftReport } from "./schema.js";
import { isWithin, type Candidate, type Direction, type ExampleFilter, type Measure } from "./tools/candidates.js";
import { moveNumberOf, round1, uciToSan } from "./tools/format.js";
import { errorKindOfNoun, KIND_PLURAL, kindNounAfter, type ErrorKind } from "./slots.js";

// The verifier (CLAUDE.md §10): plain code, no AI. Code also FINDS the weaknesses
// (get_weakness_candidates); the model chooses among them and explains. A pattern only reaches
// the player if
//   1. it cites a candidate that really came back from get_weakness_candidates in this run.
//      Its statistic, baseline, direction and label are copied from that candidate: the model
//      never writes a number or a label, so it can't mislabel one;
//   2. it is DISTINCT: no two patterns where one candidate is the same group as the other or a
//      part of it ("endgame" and "endgame with under 10% of the clock left");
//   3. its evidence is real AND matches the candidate: it comes from a find_example_mistakes
//      result (evidenceStep) whose filters EQUAL the candidate's exampleFilter (not narrower: the
//      statistic and the examples must describe the same group); every {gameId, ply} is one of
//      that result's examples and this player's judged move; no position is evidence for two
//      patterns; and it spans at least 2 different games;
//   4. its explanation and drill use no unbacked numbers: a number in digits must be one of the
//      candidate's figures, its examples' match counts, or the move number, win % lost or clock
//      left of one of its evidence items (allowedProseNumbers); a number written as a word
//      ("ten", "twice", "half") is never allowed; and every move it names (Bd3, Rxf7+, exd5,
//      O-O) is a played or better move of its own evidence;
//   5. it has enough text to be useful: an explanation of at least 2 sentences and 120
//      characters, a drill of at least 60 characters (checked again after trimming).
// Each verified evidence item carries its situation (speed, phase, clock, opening) from the
// examples result, so the page shows those facts from code, not from the model's text.
// The model is told exactly what failed (prompts.ts repairPrompt) and gets one repair round.
// After that: bad evidence items and sentences with unbacked numbers or moves are removed
// ("trimmed"); a pattern with an unknown or overlapping candidate, fewer than 2 games of
// evidence left, or too little text after trimming is dropped.

export interface VerificationIssue {
  pattern: number; // index in the report
  title: string;
  problem: string;
}

// What every tool call in the run returned, by step number (1, 2, …). Failed calls are kept
// as errors so a citation of one can be told why it doesn't count.
export type ToolLog = Map<number, { ok: true; tool: string; data: unknown } | { ok: false; tool: string }>;

export interface VerifiedEvidence {
  gameId: string;
  ply: number;
  moveNumber: number;
  kind: string;
  played: string;
  betterMove: string | null;
  winPctLost: number;
  fen: string; // the position before the move (normalized FEN)
  // The situation, from the examples result (computed by code, not written by the model), so the
  // coach page can show it next to each position.
  facts: EvidenceFacts;
}

export interface EvidenceFacts {
  speed: string | null;
  phase: string | null;
  clockBucket: string | null; // null = the game had no clocks
  clockLeftSeconds: number | null;
  opening: { eco: string; name: string | null } | null;
}

// One example as find_example_mistakes returns it (tools/examples.ts).
export interface ExampleRow {
  gameId: string;
  ply: number;
  moveNumber?: number;
  speed?: string;
  phase?: string;
  clockBucket?: string | null;
  clockLeftSeconds?: number | null;
  winPctLost?: number;
  opening?: { eco: string; name: string | null } | null;
}

export const factsOf = (e: ExampleRow | undefined): EvidenceFacts => ({
  speed: e?.speed ?? null,
  phase: e?.phase ?? null,
  clockBucket: e?.clockBucket ?? null,
  clockLeftSeconds: e?.clockLeftSeconds ?? null,
  opening: e?.opening ? { eco: e.opening.eco, name: e.opening.name ?? null } : null,
});

export interface VerifiedPattern {
  candidateId: string;
  title: string; // the candidate's label, written by code
  explanation: string;
  drill: string;
  // "4.6 vs your 3.1": all copied from the candidate.
  stat: {
    measure: Measure;
    value: number;
    unit: Candidate["unit"];
    baseline: number;
    direction: Direction;
    gapPct: number;
    games: number;
    moves?: number;
    errors?: number;
  };
  evidence: VerifiedEvidence[];
}

export interface DroppedPattern {
  title: string;
  reasons: string[];
}

const MIN_GAMES = 2;
export const JUDGEMENTS = new Set(["inaccuracy", "mistake", "blunder"]);
const EXAMPLES_TOOL = "find_example_mistakes";
const CANDIDATES_TOOL = "get_weakness_candidates";
export const POSITION_STATS_TOOL = "get_position_stats";

// ---------------------------------------------------------------------------------------------
// Numbers

// Every number in a tool result, at any depth. Numbers inside strings don't count: "a 12-move
// game" isn't a statistic.
export function numbersIn(value: unknown, out: number[] = []): number[] {
  if (typeof value === "number" && Number.isFinite(value)) out.push(value);
  else if (Array.isArray(value)) for (const v of value) numbersIn(v, out);
  else if (value && typeof value === "object") for (const v of Object.values(value)) numbersIn(v, out);
  return out;
}

// How many decimals the model wrote: 12 → 0, 12.5 → 1, 0.25 → 2.
const decimalsOf = (n: number) => {
  const s = String(n);
  if (s.includes("e")) return 0;
  return s.includes(".") ? s.split(".")[1]!.length : 0;
};

// Does the model's number match a number from the data, allowing for the model rounding it?
// The tolerance is half a unit of the last digit the model wrote: "12" matches 12.04 (it's
// 12 rounded), "12.4" doesn't match 12.04, "12.5" matches 12.46. This only forgives the model
// for dropping digits, never for changing them.
export function matchesValue(claimed: number, actual: number): boolean {
  const tolerance = 0.5 * 10 ** -decimalsOf(claimed) + 1e-9;
  return Math.abs(actual - claimed) <= tolerance;
}

// Numbers written in digits in prose: "16.2", "70%" (70), "moves 21-30" (21 and 30), "5 games".
// Not the digits of a square or a move in notation: a digit right after a letter ("Nf3", "e4",
// "Qxf7", "B06") isn't a number.
// "per 100 moves" names the unit of a per100 rate, and "0-0" is castling written with zeros
// (checked as a move by sanMovesIn): neither is a figure, so both are skipped.
export function proseNumbers(text: string): number[] {
  const withoutUnit = text.replace(/\bper[\s-]+100\b/gi, "per hundred").replace(/(?<![\w-])0-0(?:-0)?(?![\w-])/g, "castles");
  return [...withoutUnit.matchAll(/(?<![A-Za-z0-9.])\d+(?:\.\d+)?/g)].map((m) => Number(m[0]));
}

// Number words in prose: "ten percent", "twice as many", "half your games". The prompt forbids
// them, and a word can't be checked against the data, so each one counts like an unbacked
// number. Two chess terms that only look like numbers are left alone: a double attack or
// double check, and a half-open file.
const NUMBER_WORDS =
  /\b(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundreds?|thousands?|twice|half|double|triple)\b/gi;
const CHESS_TERMS = /\bdouble[\s-]+(?:attacks?|checks?)\b|\bhalf[\s-]+open\b/gi;
export function numberWordsIn(text: string): string[] {
  return [...text.replace(CHESS_TERMS, " ").matchAll(NUMBER_WORDS)].map((m) => m[0].toLowerCase());
}

// The numbers inside bucket labels: "under10" → 10, "from25to50" → 25, 50, "21-30" → 21, 30,
// "41+" → 41. So "under 10% of your clock" or "moves 21-30" is backed by the bucket it
// describes. Only label-shaped strings count; other text (names) never does.
const BUCKET_LABEL = /^(?:(?:under|over|from)\d+(?:to\d+)?|\d+-\d+|\d+\+)$/;
export function labelNumbersIn(value: unknown, out: number[] = []): number[] {
  if (typeof value === "string" && BUCKET_LABEL.test(value)) for (const d of value.match(/\d+/g)!) out.push(Number(d));
  else if (Array.isArray(value)) for (const v of value) labelNumbersIn(v, out);
  else if (value && typeof value === "object") for (const v of Object.values(value)) labelNumbersIn(v, out);
  return out;
}

// ---------------------------------------------------------------------------------------------
// Candidates: every candidate any get_weakness_candidates call in this run returned, by id.
// Their numbers were computed by code (tools/candidates.ts), so they're trusted as they are.

export function candidatesIn(log: ToolLog): Map<string, Candidate> {
  const out = new Map<string, Candidate>();
  for (const entry of log.values()) {
    if (!entry.ok || entry.tool !== CANDIDATES_TOOL) continue;
    for (const c of (entry.data as { candidates?: Candidate[] }).candidates ?? []) out.set(c.id, c);
  }
  return out;
}

// {phase: endgame, kind: blunder}
export const showFilter = (f: Record<string, unknown>) =>
  `{${Object.entries(f)
    .map(([k, v]) => `${k}: ${String(v)}`)
    .join(", ")}}`;

// Was a find_example_mistakes result fetched for exactly the candidate's group: the same
// conditions, no more and no fewer? Narrower isn't enough: "middlegame errors" (the statistic)
// shown with "middlegame inaccuracies" (the examples) would describe two different groups.
export function filtersEqual(stepFilters: Record<string, unknown>, exampleFilter: ExampleFilter): boolean {
  const want = Object.entries(exampleFilter);
  return Object.keys(stepFilters).length === want.length && want.every(([k, v]) => stepFilters[k] === v);
}

// ---------------------------------------------------------------------------------------------
// Position statistics (Stage 4 chunk G): what this run's get_position_stats results say, by the
// position they are about (gameId:ply). ANSWERS ONLY (agent/ask.ts): reports never get the tool
// (loop.ts runAgent), and their checks are unchanged. An answer may quote a result only for its
// OWN cited positions, so the lookup is by position, not by step: no step number has to be
// declared by the model, and a result for some other position backs nothing.
//   numbers:     positionGames, every playedSharePct in the result, and the band's bounds;
//   moves:       the mostPlayed moves (the played move is the evidence's own);
//   approximate: the result's bandApproximate (which wording about the rating is true).
// A result with tooFewGames (under 100 games in the band) backs nothing: no popularity claim
// can be made from it.
export interface PositionBacking {
  step: number;
  numbers: number[];
  moves: string[];
  approximate: boolean;
}
export function positionStatsIn(log: ToolLog): Map<string, PositionBacking> {
  const out = new Map<string, PositionBacking>();
  for (const [step, entry] of log) {
    if (!entry.ok || entry.tool !== POSITION_STATS_TOOL) continue;
    const d = entry.data as {
      available?: boolean;
      found?: boolean;
      tooFewGames?: boolean;
      bandApproximate?: boolean;
      gameId?: string;
      ply?: number;
      band?: string;
      positionGames?: number;
      played?: { playedSharePct?: number | null };
      mostPlayed?: { move: string; playedSharePct: number }[];
    };
    if (!d.available || !d.found || d.tooFewGames || !d.gameId || typeof d.ply !== "number") continue;
    const numbers = [d.positionGames, d.played?.playedSharePct, ...(d.mostPlayed ?? []).map((m) => m.playedSharePct)].filter(
      (n): n is number => typeof n === "number" && Number.isFinite(n),
    );
    out.set(`${d.gameId}:${d.ply}`, {
      step,
      numbers: [...numbers, ...labelNumbersIn(d.band)],
      moves: (d.mostPlayed ?? []).map((m) => normalizeSan(m.move)),
      approximate: d.bandApproximate === true,
    });
  }
  return out;
}

// What OTHER players do, said in prose: "players of your rating", "players around your rating",
// "players at your level", "other players", "most players". Only a get_position_stats result can
// back that, so in an answer without one for a cited position it is an unbacked claim, like a
// number nothing returned. Only phrases about other players: "As a player, you rush the opening"
// and "the move you most often played" are about the player and pass.
// Not caught: the same claim without the word ("e4 is the most popular move"). A piece move's
// name is still checked as a move; a bare pawn move isn't (SAN_MOVE below).
const POPULATION =
  /\bplayers?\s+(?:of|around|at|near|with)\s+(?:your|a\s+similar|the\s+same|this|that)\s+(?:rating|level|strength)\b|\b(?:other|most|many|some|few|stronger|weaker|better|higher-rated|lower-rated)\s+players\b/i;
export const populationIn = (text: string): boolean => POPULATION.test(text);
export const POPULATION_RULE =
  "but no get_position_stats result for a cited evidence position backs it: say what other players do only from such a result, otherwise remove it";

// Which rating wording is true (decided 1 Dec 2026): "players of your rating" when the band is
// the player's own Lichess rating in that game, "players around your rating" when the band is
// approximate (a Chess.com player, or a game without a rating: bandApproximate). The tool says
// which; a sentence using the other one is a repair issue, and is removed if it stays.
const SAYS_AROUND = /\bplayers?\s+(?:around|near)\s+your\s+(?:rating|level|strength)\b/i;
const SAYS_OF = /\bplayers?\s+(?:of|at|with)\s+your\s+(?:rating|level|strength)\b/i;
export function ratingWordingProblem(text: string, backing: Pick<PositionBacking, "approximate">[]): string | null {
  if (backing.length === 0) return null; // nothing backs the claim at all: POPULATION_RULE says so
  if (SAYS_AROUND.test(text) && !backing.some((b) => b.approximate)) {
    return 'says "players around your rating", but bandApproximate is false for the cited position: write "players of your rating"';
  }
  if (SAYS_OF.test(text) && !backing.some((b) => !b.approximate)) {
    return 'says "players of your rating", but bandApproximate is true for the cited position: write "players around your rating"';
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Evidence step: the find_example_mistakes result the pattern's evidence must come from.

export interface ExamplesStep {
  keys: Set<string>;
  examples: Map<string, ExampleRow>; // by gameId:ply
  filters: Record<string, unknown>;
  matchingErrors?: number;
  matchingGames?: number;
}

export function examplesIn(log: ToolLog, step: number): ExamplesStep | { problem: string } {
  const entry = log.get(step);
  if (!entry) return { problem: `evidenceStep ${step} doesn't exist` };
  if (!entry.ok) return { problem: `evidenceStep ${step} was a failed ${entry.tool} call` };
  if (entry.tool !== EXAMPLES_TOOL) return { problem: `evidenceStep ${step} is a ${entry.tool} result, not ${EXAMPLES_TOOL}` };
  const data = entry.data as { filters?: Record<string, unknown>; matchingErrors?: number; matchingGames?: number; examples?: ExampleRow[] };
  const examples = new Map((data.examples ?? []).map((e) => [`${e.gameId}:${e.ply}`, e]));
  return { keys: new Set(examples.keys()), examples, filters: data.filters ?? {}, matchingErrors: data.matchingErrors, matchingGames: data.matchingGames };
}

// ---------------------------------------------------------------------------------------------
// Prose: every number must be backed by the pattern's own candidate or evidence.

export interface ProseProblem {
  field: "explanation" | "drill";
  value?: number; // a number in digits that isn't backed
  word?: string; // a number written as a word
  move?: string; // a chess move that isn't one of the evidence's moves
  phrase?: string; // an outcome or intensity claim nothing backs (agent/colour.ts)
  fieldName?: string; // a tool field's name written into the prose ("winPctLost")
  miscount?: Miscount; // an error count called by a kind it doesn't count ("23 blunders")
}

// What a pattern's prose may cite: numbers (allowedProseNumbers) and moves (allowedProseMoves).
export interface ProseAllowance {
  numbers: number[];
  moves: string[];
  // The pattern's error counts and the kind they count (miscountsIn); absent = not checked.
  errorCounts?: ErrorCounts;
}

// Chess moves written in prose, in SAN: piece moves (Bd3, Nbd7, Rxf7+, Qh8#), pawn captures
// (exd5), promotions (e8=Q, bxa1=Q) and castling (O-O, O-O-O). A bare square ("the e4 square",
// even when it was a pawn push) isn't treated as a move, and neither is an opening code (B06:
// no file letter after the piece letter).
const SAN_MOVE =
  /(?<![A-Za-z0-9])(?:O-O(?:-O)?|0-0(?:-0)?|[KQRBN][a-h]?[1-8]?x?[a-h][1-8](?:=[QRBN])?|[a-h]x[a-h][1-8](?:=[QRBN])?|[a-h][18]=[QRBN])[+#]?(?![A-Za-z0-9])/g;
// "Rxf7+" and "Rxf7" are the same move; "0-0" is castling written with zeros.
export const normalizeSan = (san: string) => san.replace(/[+#!?]+$/, "").replace(/0/g, "O");
export function sanMovesIn(text: string): string[] {
  return [...text.matchAll(SAN_MOVE)].map((m) => m[0]);
}

// Field names in prose (Stage 8 chunk H1.1). The v7 report wrote the tools' own identifiers into
// its sentences: "result in a winPctLost of 10 or 9.9", "surrender 60.3 or 58.7 winPctLost". A
// reader has never seen those names. Caught here:
//   - any camelCase word (a lowercase start, then a capital: winPctLost, per100Moves,
//     clockBucket). No ordinary English word and no SAN move has that shape ("exd5", "Nf3" and
//     "McDonnell" don't match); moves are taken out first all the same;
//   - a clock bucket's label (under10, from25to50, over50), which is a field VALUE.
// Field names that are also plain words (games, moves, errors, phase) can't be told apart from
// prose and aren't flagged.
const CAMEL_CASE = /\b[a-z]+[0-9]*[A-Z][A-Za-z0-9]*\b/g;
const BUCKET_WORD = /\b(?:under|over|from)\d+(?:to\d+)?\b/g;
export function fieldNamesIn(text: string): string[] {
  const prose = text.replace(SAN_MOVE, " ");
  return [...new Set([...prose.matchAll(CAMEL_CASE), ...prose.matchAll(BUCKET_WORD)].map((m) => m[0]))];
}

// How to say it instead, for the repair round. `slots`: an answer's figures are slots that
// already carry their unit, so there the fix is to drop the name.
export function fieldNameAdvice(name: string, { slots = false }: { slots?: boolean } = {}): string {
  const n = name.toLowerCase();
  const say = (words: string) => (slots ? `the slot already says "${words}": remove the field name` : `write "${words}"`);
  if (n === "winpctlost") return say(slots ? "18.4 win-chance points" : "N win-chance points");
  if (n.includes("per100")) return say(slots ? "7.9 errors per 100 moves" : "per 100 moves");
  if (n.includes("pergame")) return say(slots ? "1.25 errors per game" : "per game");
  if (n === "clockleftseconds") return say(slots ? "12 seconds" : "N seconds left on the clock");
  if (n === "clockbucket" || /^(?:under|over|from)\d/.test(n)) return `describe the clock in words ("short on time", "with plenty of time")`;
  if (n === "movenumber") return say(slots ? "move 23" : "move N");
  if (n === "scorepct") return say(slots ? "54.2% of the points" : "N% of the points");
  if (n === "playedsharepct") return say(slots ? "41.3% of games" : "N% of games");
  if (n === "positiongames") return say(slots ? "1,336,070 games" : "N games");
  if (n === "mostplayed") return "say \"the move most often played there\"";
  if (n === "bandapproximate") return "say \"players around your rating\"";
  if (n.endsWith("pct")) return say(slots ? "54.2%" : "N%");
  return "say it in plain words";
}
export const fieldNameIssue = (where: string, name: string, opts: { slots?: boolean } = {}) =>
  `${where} writes the field name "${name}", which a reader has never seen: ${fieldNameAdvice(name, opts)}`;

// The moves a pattern's prose may name: the played and better moves of its own evidence.
export function allowedProseMoves(evidence: { played: string; betterMove: string | null }[]): string[] {
  return evidence
    .flatMap((e) => [e.played, e.betterMove])
    .filter((m): m is string => !!m)
    .map(normalizeSan);
}

const unbackedMove = (move: string, allowed: string[]) => !allowed.includes(normalizeSan(move));

// The numbers a pattern's prose may use, field by field (never "any number anywhere in a
// result": that let "5 seconds per move" through because some unrelated 5 was in the examples):
//   - the candidate's own figures: value, baseline, gapPct, games, moves, errors;
//   - the examples result's match counts: matchingErrors, matchingGames;
//   - for each of the pattern's own evidence items: its move number, win % lost and clock left
//     (seconds);
//   - the bounds in bucket labels of the candidate's filter and the evidence step's filter and
//     examples ("under10" → 10, "21-30" → 21, 30).
export function allowedProseNumbers(
  candidate: Candidate | undefined,
  step: Pick<ExamplesStep, "filters" | "matchingErrors" | "matchingGames"> | undefined,
  evidence: { moveNumber: number; winPctLost: number; facts: Pick<EvidenceFacts, "clockLeftSeconds" | "clockBucket"> }[],
): number[] {
  const nums = [
    ...(candidate ? [candidate.value, candidate.baseline, candidate.gapPct, candidate.games, candidate.moves, candidate.errors] : []),
    step?.matchingErrors,
    step?.matchingGames,
    ...evidence.flatMap((e) => [e.moveNumber, e.winPctLost, e.facts.clockLeftSeconds]),
  ];
  const labels = [candidate?.exampleFilter, step?.filters, evidence.map((e) => e.facts.clockBucket)].flatMap((v) => labelNumbersIn(v));
  return [...nums.filter((n): n is number => typeof n === "number" && Number.isFinite(n)), ...labels];
}

// A number of errors called by a kind's name (Stage 4, 1 Dec 2026; the same gap as in answers,
// slots.ts countNounProblems). A pattern's prose may quote its candidate's `errors` and its
// evidence step's `matchingErrors`. Both count the errors of the candidate's group: of ONE kind
// when the candidate's exampleFilter has a kind, of every kind otherwise. So "23 blunders" is
// only true for a blunder candidate; for a candidate with no kind it must be "23 errors"
// ("mistakes" is a kind too). Only a number directly followed by the kind noun is read, only
// when it is one of those two counts, and not a rate ("3 blunders per 100 moves").
export interface ErrorCounts {
  values: number[];
  kind: ErrorKind | null;
}
export interface Miscount {
  value: number;
  noun: string; // as written
  say: string; // the noun that is true: "errors", or the candidate's kind
}
const NUMBER_IN_PROSE = /(?<![A-Za-z0-9.])\d+(?:\.\d+)?/g;
export function miscountsIn(text: string, counts: ErrorCounts | undefined): Miscount[] {
  if (!counts || counts.values.length === 0) return [];
  const found: Miscount[] = [];
  for (const m of text.matchAll(NUMBER_IN_PROSE)) {
    const after = text.slice(m.index + m[0].length);
    const noun = kindNounAfter(after);
    // "3 blunders per 100 moves" is a rate, not a count.
    if (!noun || /^\s+per\b/i.test(after.slice(after.toLowerCase().indexOf(noun.toLowerCase()) + noun.length))) continue;
    const value = Number(m[0]);
    if (!counts.values.some((v) => matchesValue(value, v))) continue;
    if (errorKindOfNoun(noun) === counts.kind) continue;
    found.push({ value, noun, say: counts.kind ? KIND_PLURAL[counts.kind] : "errors" });
  }
  return found;
}
export function errorCountsOf(candidate: Candidate | undefined, step: Pick<ExamplesStep, "matchingErrors"> | undefined): ErrorCounts | undefined {
  if (!candidate) return undefined;
  const kind = candidate.exampleFilter.kind;
  return {
    values: [candidate.errors, step?.matchingErrors].filter((n): n is number => typeof n === "number" && Number.isFinite(n)),
    kind: kind === "inaccuracy" || kind === "mistake" || kind === "blunder" ? kind : null,
  };
}

export function checkProse(p: { explanation: string; drill: string }, allowed: ProseAllowance): ProseProblem[] {
  const problems: ProseProblem[] = [];
  for (const field of ["explanation", "drill"] as const) {
    for (const value of proseNumbers(p[field])) {
      if (!allowed.numbers.some((a) => matchesValue(value, a))) problems.push({ field, value });
    }
    for (const word of numberWordsIn(p[field])) problems.push({ field, word });
    for (const move of sanMovesIn(p[field])) if (unbackedMove(move, allowed.moves)) problems.push({ field, move });
    for (const phrase of colourIn(p[field])) problems.push({ field, phrase });
    for (const fieldName of fieldNamesIn(p[field])) problems.push({ field, fieldName });
    for (const miscount of miscountsIn(p[field], allowed.errorCounts)) problems.push({ field, miscount });
  }
  return problems;
}

export const sentencesOf = (text: string) => text.split(/(?<=[.!?])\s+/).filter((s) => s.trim() !== "");

// The text without the sentences that contain an unbacked number, a number word, a move that
// isn't one of the evidence's, an outcome/intensity claim (agent/colour.ts), a field name, or an
// error count called by a kind it doesn't count.
export function withoutUnbackedSentences(text: string, allowed: ProseAllowance): string {
  return sentencesOf(text)
    .filter(
      (sentence) =>
        proseNumbers(sentence).every((n) => allowed.numbers.some((a) => matchesValue(n, a))) &&
        numberWordsIn(sentence).length === 0 &&
        colourIn(sentence).length === 0 &&
        fieldNamesIn(sentence).length === 0 &&
        miscountsIn(sentence, allowed.errorCounts).length === 0 &&
        sanMovesIn(sentence).every((m) => !unbackedMove(m, allowed.moves)),
    )
    .join(" ")
    .trim();
}

// Enough text to be useful. An explanation that's one short sentence (often what's left after
// trimming) says nothing the title doesn't, and a drill needs to be a full instruction.
export const MIN_EXPLANATION_SENTENCES = 2;
export const MIN_EXPLANATION_CHARS = 120;
export const MIN_DRILL_CHARS = 60;
export function textTooShort(p: { explanation: string; drill: string }): string[] {
  const out: string[] = [];
  const sentences = sentencesOf(p.explanation).length;
  if (sentences < MIN_EXPLANATION_SENTENCES || p.explanation.length < MIN_EXPLANATION_CHARS) {
    out.push(
      `the explanation is too short (${sentences} sentence${sentences === 1 ? "" : "s"}, ${p.explanation.length} characters): it needs at least ${MIN_EXPLANATION_SENTENCES} sentences and ${MIN_EXPLANATION_CHARS} characters`,
    );
  }
  if (p.drill.length < MIN_DRILL_CHARS) out.push(`the drill is too short (${p.drill.length} characters): it needs at least ${MIN_DRILL_CHARS}`);
  return out;
}

// ---------------------------------------------------------------------------------------------
// Evidence in the database (a final safety net: examples come from the database already)

export type MistakeDoc = { ply: number; kind: string; san: string; best?: string; fen: string; winDrop: number };
export type GameMistakes = Map<string, Map<number, MistakeDoc>>;

// The player's analysed games among the cited ids, with their mistakes by ply: one query for
// the whole report. Another player's game simply isn't found.
export async function loadMistakes(ctx: AgentContext, gameIds: string[]): Promise<GameMistakes> {
  const ids = [...new Set(gameIds)].filter((id) => Types.ObjectId.isValid(id) && /^[0-9a-f]{24}$/i.test(id));
  const games = await Game.find(
    { _id: { $in: ids }, playerId: ctx.playerId, "features.version": FEATURES_VERSION, "features.error": { $exists: false } },
    { "features.mistakes": 1 },
  ).lean<{ _id: Types.ObjectId; features?: { mistakes?: MistakeDoc[] } }[]>();
  return new Map(games.map((g) => [String(g._id), new Map((g.features?.mistakes ?? []).map((m) => [m.ply, m]))]));
}

// ---------------------------------------------------------------------------------------------
// The whole report

export interface Verification {
  issues: VerificationIssue[];
  // Patterns that passed (with final=true: after trimming).
  passed: VerifiedPattern[];
  // final=true only: patterns removed, and why.
  dropped: DroppedPattern[];
  // final=true only: patterns kept after evidence items or sentences were removed, and why.
  trimmed: DroppedPattern[];
}

// final = false: report every problem (for the repair round); nothing is removed yet.
// final = true: the last word. Bad evidence items and unbacked sentences are removed; a pattern
// is dropped if its candidate is unknown or overlaps an earlier pattern's, fewer than 2 games of
// evidence remain, or trimming empties its explanation or drill.
export async function verifyReport(ctx: AgentContext, report: DraftReport, log: ToolLog, { final }: { final: boolean }): Promise<Verification> {
  const games = await loadMistakes(ctx, report.patterns.flatMap((p) => p.evidence.map((e) => e.gameId)));
  const candidates = candidatesIn(log);
  const issues: VerificationIssue[] = [];
  const passed: VerifiedPattern[] = [];
  const dropped: DroppedPattern[] = [];
  const trimmed: DroppedPattern[] = [];
  // Evidence already used by an earlier pattern: position → pattern number (1-based).
  const used = new Map<string, number>();
  // Candidates of earlier patterns, for the distinctness check.
  const taken: { pattern: number; candidate: Candidate }[] = [];

  report.patterns.forEach((p, index) => {
    const problems: string[] = [];
    const candidate = candidates.get(p.candidateId);
    const title = candidate?.label ?? p.candidateId;

    // The candidate: real, and not the same group as (or part of) an earlier pattern's.
    // Either failure drops the pattern after the repair round.
    let fatal = false;
    if (!candidate) {
      problems.push(`candidateId "${p.candidateId}" isn't one of the get_weakness_candidates results; copy an id exactly`);
      fatal = true;
    } else {
      const overlap = taken.find((t) => isWithin(candidate.exampleFilter, t.candidate.exampleFilter) || isWithin(t.candidate.exampleFilter, candidate.exampleFilter));
      if (overlap) {
        problems.push(
          `candidate "${candidate.id}" overlaps pattern ${overlap.pattern}'s candidate "${overlap.candidate.id}" (one is the same group as the other or part of it): keep only one of them`,
        );
        fatal = true;
      }
    }

    // Evidence: from a result with the candidate's filters, one of its examples, not reused, real.
    let step = examplesIn(log, p.evidenceStep);
    if (!("problem" in step) && candidate && !filtersEqual(step.filters, candidate.exampleFilter)) {
      step = {
        problem: `evidenceStep ${p.evidenceStep}'s filters ${showFilter(step.filters)} aren't candidate "${candidate.id}"'s exampleFilter ${showFilter(candidate.exampleFilter)}: the evidence must come from find_example_mistakes called with exactly that filter`,
      };
    }
    if ("problem" in step) problems.push(step.problem);
    const valid: VerifiedEvidence[] = [];
    const seen = new Set<string>();
    for (const e of p.evidence) {
      const key = `${e.gameId}:${e.ply}`;
      if (seen.has(key)) continue; // a repeat inside one pattern is ignored, not a fabrication
      seen.add(key);
      if ("problem" in step) continue; // already reported once for the whole pattern
      if (!step.keys.has(key)) {
        problems.push(`evidence ${e.gameId} ply ${e.ply} isn't one of step ${p.evidenceStep}'s examples`);
        continue;
      }
      const earlier = used.get(key);
      if (earlier !== undefined) {
        problems.push(`evidence ${e.gameId} ply ${e.ply} is already evidence for pattern ${earlier}`);
        continue;
      }
      const m = games.get(e.gameId)?.get(e.ply);
      if (!m || !JUDGEMENTS.has(m.kind)) {
        problems.push(`evidence ${e.gameId} ply ${e.ply} isn't one of this player's inaccuracies, mistakes or blunders`);
        continue;
      }
      valid.push({
        gameId: e.gameId,
        ply: e.ply,
        moveNumber: moveNumberOf(e.ply),
        kind: m.kind,
        played: m.san,
        betterMove: uciToSan(m.fen, m.best),
        winPctLost: round1(m.winDrop),
        fen: m.fen,
        facts: factsOf(step.examples.get(key)),
      });
    }
    const distinctGames = new Set(valid.map((v) => v.gameId)).size;
    const enough = distinctGames >= MIN_GAMES;
    if (!enough) {
      problems.push(`the valid evidence comes from ${distinctGames} game${distinctGames === 1 ? "" : "s"}; a recurring pattern needs at least ${MIN_GAMES}`);
    }

    // Numbers and moves in the prose, and enough of it.
    const allowed: ProseAllowance = {
      numbers: allowedProseNumbers(candidate, "problem" in step ? undefined : step, valid),
      moves: allowedProseMoves(valid),
      errorCounts: errorCountsOf(candidate, "problem" in step ? undefined : step),
    };
    for (const { field, value, word, move, phrase, fieldName, miscount } of checkProse(p, allowed)) {
      problems.push(
        miscount !== undefined
          ? `the ${field} says "${miscount.value} ${miscount.noun}", but ${miscount.value} is this group's count of ${miscount.say === "errors" ? "errors of every kind" : miscount.say}: write "${miscount.value} ${miscount.say}"`
          : fieldName !== undefined
          ? fieldNameIssue(`the ${field}`, fieldName)
          : phrase !== undefined
          ? `the ${field} says "${phrase}", ${COLOUR_RULE}`
          : move !== undefined
          ? `the ${field} names the move ${move}, which isn't a played or better move of this pattern's evidence`
          : word !== undefined
            ? `the ${field} spells out a number ("${word}"); numbers must be in digits and come from the candidate or its examples`
            : `the ${field} mentions ${value}, which isn't one of the candidate's figures, step ${p.evidenceStep}'s match counts, or a move number, win % lost or clock time of this pattern's evidence`,
      );
    }
    problems.push(...textTooShort(p));

    for (const problem of problems) issues.push({ pattern: index, title, problem });
    const verified: VerifiedPattern | null = candidate
      ? {
          candidateId: candidate.id,
          title: candidate.label,
          explanation: p.explanation,
          drill: p.drill,
          stat: {
            measure: candidate.measure,
            value: candidate.value,
            unit: candidate.unit,
            baseline: candidate.baseline,
            direction: candidate.direction,
            gapPct: candidate.gapPct,
            games: candidate.games,
            ...(candidate.moves !== undefined ? { moves: candidate.moves } : {}),
            ...(candidate.errors !== undefined ? { errors: candidate.errors } : {}),
          },
          evidence: valid.slice(0, 4),
        }
      : null;
    // Marks this pattern's positions and candidate as taken, for the patterns after it.
    const claim = () => {
      for (const v of verified?.evidence ?? []) used.set(`${v.gameId}:${v.ply}`, index + 1);
      if (candidate && !fatal) taken.push({ pattern: index + 1, candidate });
    };

    if (problems.length === 0) {
      passed.push(verified!);
      claim();
    } else if (!final) {
      claim(); // so the repair round also hears about repeats in later patterns
    } else if (fatal || !enough || !verified) {
      dropped.push({ title, reasons: problems });
    } else {
      verified.explanation = withoutUnbackedSentences(p.explanation, allowed);
      verified.drill = withoutUnbackedSentences(p.drill, allowed);
      const short = textTooShort(verified);
      if (short.length > 0) {
        dropped.push({ title, reasons: [...problems, ...short.map((s) => `after trimming, ${s}`)] });
      } else {
        passed.push(verified);
        trimmed.push({ title, reasons: problems });
        claim();
      }
    }
  });

  return { issues, passed, dropped, trimmed };
}
