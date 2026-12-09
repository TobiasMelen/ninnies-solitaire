/**
 * Builds Shape Escape's level pack: `npm run escape:levels`.
 *
 * Each level tries seeds until a tray lands in its band of shifts, keeping the best one found.
 * The levels are shared out between worker processes (one per core), each writing its levels to
 * a scratch folder; then they are gathered into levels.json.
 */
import { spawn } from 'node:child_process';
import { availableParallelism } from 'node:os';
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { generate, spec } from '../src/games/escape/generate';
import { encode } from '../src/games/escape/rules';

const FILE = new URL('../src/games/escape/levels.json', import.meta.url);
const PARTS = new URL('./.escape-levels/', import.meta.url);
const COUNT = 100;

function make(level: number) {
  const want = spec(level);
  const [lo, hi] = want.shifts;
  const off = (x: ReturnType<typeof generate>) => (x.shifts < lo ? lo - x.shifts : x.shifts > hi ? x.shifts - hi : 0);
  const t0 = Date.now();
  let best: ReturnType<typeof generate> | null = null;
  for (let k = 0; k < 12; k++) {
    const r = generate(level, level * 7919 + k * 104729);
    const oneWay = (x: typeof r) => Math.min(x.tray.pieces.filter((p) => p.axis).length, want.oneWay ? 1 : 0);
    const rank = (x: typeof r) => -off(x) * 1000 + oneWay(x) * 100 + x.tray.pieces.length;
    if (!best || rank(r) > rank(best)) best = r;
    if (off(best) === 0 && oneWay(best) === (want.oneWay ? 1 : 0) && best.tray.pieces.length >= want.pieces - 1) break;
  }
  writeFileSync(new URL(`${level}.json`, PARTS), JSON.stringify(encode(best!.tray, best!.shifts)));
  console.log(`level ${level}: ${best!.tray.pieces.length} shapes, ${best!.shifts} shifts (wanted ${lo}–${hi}) in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

const [mode, ...levels] = process.argv.slice(2);
if (mode === 'work') levels.map(Number).forEach(make);
else {
  rmSync(PARTS, { recursive: true, force: true });
  mkdirSync(PARTS, { recursive: true });
  // Hard levels last in the list, dealt round so each worker gets its share of them.
  const workers = Math.max(1, availableParallelism() - 1);
  const shares: number[][] = Array.from({ length: workers }, () => []);
  for (let l = COUNT; l >= 1; l--) shares[(COUNT - l) % workers].push(l);
  await Promise.all(
    shares.map(
      (share) =>
        new Promise<void>((done, fail) =>
          spawn('npx', ['vite-node', 'scripts/escape-levels.ts', 'work', ...share.map(String)], { stdio: 'inherit' }).on('exit', (code) =>
            code ? fail(new Error(`worker failed (${code})`)) : done(),
          ),
        ),
    ),
  );
  const pack = readdirSync(PARTS)
    .map((f) => [Number(f.split('.')[0]), readFileSync(new URL(f, PARTS), 'utf8')] as const)
    .sort((a, b) => a[0] - b[0])
    .map(([, l]) => l);
  writeFileSync(FILE, `[\n${pack.join(',\n')}\n]\n`);
  rmSync(PARTS, { recursive: true, force: true });
  console.log(`${pack.length} levels written`);
}
