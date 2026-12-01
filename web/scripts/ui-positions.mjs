// How to run (Windows cmd, from web/, with the built site running: npm run build && npx next start -p 3000):
//   node scripts/ui-positions.mjs <output folder> [base URL] [--mock <answers.json>]
//
// The game review's "what players rated … play here" panel (Stage 4 chunk F), on the demo
// player's game: four screenshots and the checks a screenshot can't make.
//   1. desktop (1280 px), inside the first 8 moves: the rows
//   2. phone (390 px), the same move
//   3. the "not available" state (the API's answer replaced by { available: false })
//   4. past move 8
// Checks: the panel's box is the same height in every state and at every move stepped through
// (so the move list under it never moves), a picked band stays picked, the layout shift while
// stepping, and no sideways scroll at 390 px.
//
// --mock <file>: answer the route from a file (backend: npm run positions:lookup -- --json),
// for an API that doesn't have the route yet. Without it the real route answers (states 1, 2
// and 4); state 3 is always a stand-in, because a healthy API never says "not available".
// Safe on live: it only reads, and clicks nothing but the panel's chips and the move buttons.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { BASE as LOCAL, PAGES, launch, sleep, waitFor } from "./ui-cdp.mjs";

const args = process.argv.slice(2);
const mockAt = args.indexOf("--mock");
const mockFile = mockAt >= 0 ? args[mockAt + 1] : null;
const rest = args.filter((_, i) => mockAt < 0 || (i !== mockAt && i !== mockAt + 1));
const out = rest[0];
const base = rest[1] ?? LOCAL;
if (!out) throw new Error("usage: node scripts/ui-positions.mjs <output folder> [base URL] [--mock <answers.json>]");
mkdirSync(out, { recursive: true });

const opening = PAGES.find((p) => p.name === "review-opening");
const late = PAGES.find((p) => p.name === "review");
const PANEL = `document.querySelector('[data-position-panel]')`;
const state = `${PANEL}?.dataset.positionPanel`;
const box = (page) => page.evaluate(`(() => { const r = ${PANEL}.getBoundingClientRect(); return { height: Math.round(r.height), top: Math.round(r.top + scrollY) }; })()`);
const rows = (page) => page.evaluate(`[...document.querySelectorAll('[data-position-rows] > li')].map((li) => li.textContent.replace(/\\s+/g, ' ').trim()).join(' | ')`);
const title = (page) => page.evaluate(`document.querySelector('#position-panel-title').textContent`);
const failures = [];
const check = (ok, what) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures.push(what);
};

const page = await launch(9341);
await page.send("Page.addScriptToEvaluateOnNewDocument", {
  source: `window.__cls = 0; new PerformanceObserver((l) => { for (const e of l.getEntries()) if (!e.hadRecentInput) window.__cls += e.value; }).observe({ type: 'layout-shift', buffered: true });`,
});
if (mockFile) await page.mockPositions(mockFile);
const key = async (k, code) => {
  await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: k, code: k, windowsVirtualKeyCode: code });
  await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: k, code: k, windowsVirtualKeyCode: code });
};
const shoot = async (name) => {
  await page.evaluate(`${PANEL}.scrollIntoView({ block: 'center' })`);
  await sleep(500);
  await page.screenshot(join(out, name));
  await page.evaluate("window.scrollTo(0, 0)");
};

// 1. Desktop, move 3 (ply 5).
await page.viewport(1280, 900);
await page.navigate(base + opening.path);
await waitFor(page, `${state} === 'answer'`, 90_000, "the panel's answer");
await sleep(900);
console.log("title:", await title(page));
console.log("rows: ", await rows(page));
const desktop = await box(page);
await page.screenshot(join(out, "1-desktop.png"));
await shoot("1-desktop-panel.png");

// Step through every move of the opening and past it: the box never changes.
const heights = new Set([desktop.height]);
const tops = new Set([desktop.top]);
await page.evaluate("window.__cls = 0");
await key("Home", 36);
for (let ply = 0; ply <= 18; ply++) {
  await sleep(450);
  const b = await box(page);
  heights.add(b.height);
  tops.add(b.top);
  await key("ArrowRight", 39);
}
await sleep(600);
check(heights.size === 1 && tops.size === 1, `the panel's box is the same at every move from the start to move 10 (heights ${[...heights]}, tops ${[...tops]})`);
const cls = Number(await page.evaluate("window.__cls"));
check(cls < 0.01, `layout shift while stepping through 19 moves: ${cls.toFixed(4)}`);
check((await page.evaluate(state)) === "past", "past move 8 the panel says so");

// A picked band stays picked on the next moves.
await key("Home", 36);
await sleep(600);
const before = await title(page);
await page.evaluate(`[...document.querySelectorAll('[role=radiogroup][aria-label="Rating band"] button')].find((b) => b.textContent.trim() === '1200–1599').click()`);
await sleep(400);
const picked = await title(page);
await key("ArrowRight", 39);
await key("ArrowRight", 39);
await sleep(700);
check(picked.includes("1200–1599") && (await title(page)) === picked, `a picked band stays picked ("${before}" → "${picked}" → after two moves "${await title(page)}")`);
console.log("rows: ", await rows(page));
await shoot("1b-desktop-band-picked.png");

// 2. Phone.
await page.viewport(390, 844, true);
await page.navigate(base + opening.path);
await waitFor(page, `${state} === 'answer'`, 90_000, "the panel's answer (phone)");
await sleep(900);
check(await page.evaluate("document.documentElement.scrollWidth <= innerWidth"), "390 px: no sideways scroll");
const chip = await page.evaluate(`Math.round(document.querySelector('[role=radiogroup][aria-label="Rating band"] button').getBoundingClientRect().height)`);
check(chip >= 44, `390 px: the band chips are ${chip} px tall`);
const phone = await box(page);
await shoot("2-phone.png");

// 4. Past move 8 (before the stand-in for state 3 is switched on).
await page.viewport(1280, 900);
await page.navigate(base + late.path);
await waitFor(page, `${state} === 'past'`, 90_000, "the panel past move 8");
await sleep(900);
check((await box(page)).height === desktop.height, "past move 8: the same height as with rows");
await shoot("4-past-move-8.png");

// 3. Not available.
await page.mockPositions("unavailable");
await page.navigate(base + opening.path);
await waitFor(page, `${state} === 'unavailable'`, 90_000, "the panel's 'not available' line");
await sleep(900);
check((await box(page)).height === desktop.height, "not available: the same height as with rows");
check(await page.evaluate(`!!document.querySelector('[role=slider]') && !!document.querySelector('[aria-label="Moves"] button')`), "not available: the rest of the review page is there");
await shoot("3-not-available.png");
await page.viewport(390, 844, true);
await page.navigate(base + opening.path);
await waitFor(page, `${state} === 'unavailable'`, 90_000);
await sleep(600);
check((await box(page)).height === phone.height, "390 px, not available: the same height as with rows");

page.close();
console.log(failures.length ? `\n${failures.length} FAILED` : "\nall ok");
process.exit(failures.length ? 1 : 0);
