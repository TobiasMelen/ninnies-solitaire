import { mulberry32 } from '../../core/cards';

/**
 * Shape Escape: a tray full of coloured shapes, with coloured gates in its walls. Slide the
 * shapes about (one cell at a time, around each other, never through) and a shape leaves the
 * moment it reaches a gate of its own colour that it fits through. Empty the tray.
 *
 * Pure and deterministic. x goes across, y goes down, both in cells from the top-left.
 *
 * Every tray is built backwards: each shape is put down only where it could still get out past
 * the ones already there, so taking them out in the reverse order always works. And since every
 * slide can be slid back, no tray can ever get stuck.
 */

export type Size = 'small' | 'medium' | 'large';
export const SIZES: Record<Size, { w: number; h: number; colours: number; pieces: number; stones: number }> = {
  small: { w: 5, h: 6, colours: 4, pieces: 8, stones: 0 },
  medium: { w: 6, h: 7, colours: 5, pieces: 12, stones: 1 },
  large: { w: 7, h: 8, colours: 6, pieces: 17, stones: 2 },
};

export type Side = 'top' | 'right' | 'bottom' | 'left';
export const DIR: Record<Side, [number, number]> = { top: [0, -1], right: [1, 0], bottom: [0, 1], left: [-1, 0] };

export interface Gate {
  side: Side;
  /** First cell along the wall it opens (x for top and bottom, y for left and right). */
  at: number;
  len: number;
  colour: number;
}

export interface Piece {
  id: number;
  colour: number;
  /** Its cells, from its own top-left. */
  cells: [number, number][];
  x: number;
  y: number;
  out: boolean;
}

export interface EscapeState {
  seed: number;
  size: Size;
  w: number;
  h: number;
  pieces: Piece[];
  gates: Gate[];
  /** Cells nothing can pass, as y * w + x. */
  stones: number[];
  /** Where each piece started, and an order that gets them all out from there. */
  start: [number, number][];
  order: number[];
  moves: number;
  /** Each move as the piece moved and where it was before, for undo. */
  history: { id: number; x: number; y: number }[];
  over: boolean;
}

export type Pos = [number, number];

// ───────────────────────── shapes ─────────────────────────

const BASE: [number, number][][] = [
  [[0, 0]],
  [[0, 0], [1, 0]],
  [[0, 0], [1, 0], [2, 0]],
  [[0, 0], [0, 1], [1, 1]],
  [[0, 0], [1, 0], [0, 1], [1, 1]],
  [[0, 0], [1, 0], [2, 0], [3, 0]],
  [[0, 0], [0, 1], [0, 2], [1, 2]],
  [[0, 0], [1, 0], [2, 0], [1, 1]],
  [[0, 0], [1, 0], [1, 1], [2, 1]],
  [[0, 0], [0, 1], [1, 1], [2, 1], [2, 0]],
];
/** How often each base shape is dealt: the little ones are only filler. */
const WEIGHT = [1, 4, 4, 4, 3, 2, 3, 3, 3, 1];

function normal(cells: [number, number][]): [number, number][] {
  const mx = Math.min(...cells.map((c) => c[0]));
  const my = Math.min(...cells.map((c) => c[1]));
  return cells.map(([x, y]) => [x - mx, y - my] as [number, number]).sort((a, b) => a[1] - b[1] || a[0] - b[0]);
}

/** Every way round a shape can lie (turned and flipped), without repeats. */
function turns(cells: [number, number][]) {
  const out: [number, number][][] = [];
  const seen = new Set<string>();
  let c = cells;
  for (let flip = 0; flip < 2; flip++) {
    for (let r = 0; r < 4; r++) {
      c = normal(c.map(([x, y]) => [-y, x]));
      const k = JSON.stringify(c);
      if (!seen.has(k)) {
        seen.add(k);
        out.push(c);
      }
    }
    c = c.map(([x, y]) => [-x, y]);
  }
  return out;
}
const SHAPES = BASE.map(turns);

export const extent = (cells: [number, number][]) => [Math.max(...cells.map((c) => c[0])) + 1, Math.max(...cells.map((c) => c[1])) + 1];

// ───────────────────────── the tray ─────────────────────────

const EMPTY = -1;
const STONE = -2;

/** What fills each cell (a piece's id, STONE or EMPTY), leaving out one piece. */
export function occupancy(s: EscapeState, except = -1): Int16Array {
  const g = new Int16Array(s.w * s.h).fill(EMPTY);
  for (const i of s.stones) g[i] = STONE;
  for (const p of s.pieces) {
    if (p.out || p.id === except) continue;
    for (const [cx, cy] of p.cells) g[(p.y + cy) * s.w + p.x + cx] = p.id;
  }
  return g;
}

function fits(s: EscapeState, cells: [number, number][], x: number, y: number, occ: Int16Array) {
  for (const [cx, cy] of cells) {
    const ax = x + cx;
    const ay = y + cy;
    if (ax < 0 || ay < 0 || ax >= s.w || ay >= s.h || occ[ay * s.w + ax] !== EMPTY) return false;
  }
  return true;
}

/** The gate a piece at (x, y) leaves by, if any: one of its colour, along a wall it touches, wide enough, nothing in the way. */
export function exitAt(s: EscapeState, p: Pick<Piece, 'colour' | 'cells'>, x: number, y: number, occ: Int16Array): Gate | null {
  const [pw, ph] = extent(p.cells);
  for (const g of s.gates) {
    if (g.colour !== p.colour) continue;
    const across = g.side === 'top' || g.side === 'bottom';
    const touches = g.side === 'top' ? y === 0 : g.side === 'bottom' ? y + ph === s.h : g.side === 'left' ? x === 0 : x + pw === s.w;
    if (!touches) continue;
    const from = across ? x : y;
    if (from < g.at || from + (across ? pw : ph) > g.at + g.len) continue;
    // Every cell slides straight out past whatever's between it and the wall.
    const [dx, dy] = DIR[g.side];
    let clear = true;
    for (const [cx, cy] of p.cells) {
      for (let ax = x + cx + dx, ay = y + cy + dy; ax >= 0 && ay >= 0 && ax < s.w && ay < s.h; ax += dx, ay += dy) {
        const v = occ[ay * s.w + ax];
        if (v === EMPTY) continue;
        if (!p.cells.some(([ox, oy]) => x + ox === ax && y + oy === ay)) clear = false;
      }
    }
    if (clear) return g;
  }
  return null;
}

/** Everywhere a piece can slide to from (x, y), nearest first, with everything else where it is. */
export function reachable(s: EscapeState, cells: [number, number][], x: number, y: number, occ: Int16Array): Pos[] {
  const seen = new Set<number>([y * s.w + x]);
  const out: Pos[] = [[x, y]];
  for (let i = 0; i < out.length; i++) {
    const [px, py] = out[i];
    for (const [dx, dy] of Object.values(DIR)) {
      const nx = px + dx;
      const ny = py + dy;
      const k = ny * s.w + nx;
      if (nx < 0 || ny < 0 || nx >= s.w || ny >= s.h || seen.has(k)) continue;
      seen.add(k);
      if (fits(s, cells, nx, ny, occ)) out.push([nx, ny]);
    }
  }
  return out;
}

/** Where a piece can get out from (the nearest such place), or null if it's boxed in for now. */
export function wayOut(s: EscapeState, p: Piece, occ = occupancy(s, p.id)): Pos | null {
  for (const [x, y] of reachable(s, p.cells, p.x, p.y, occ)) if (exitAt(s, p, x, y, occ)) return [x, y];
  return null;
}

export const left = (s: EscapeState) => s.pieces.filter((p) => !p.out).length;

// ───────────────────────── a new tray ─────────────────────────

export function newGame(size: Size, seed: number): EscapeState {
  // Build a few and keep the best: the fullest tray with the fewest shapes free from the start.
  let best: EscapeState | null = null;
  let bestScore = -Infinity;
  for (let k = 0; k < 10; k++) {
    const s = build(size, (seed + k * 0x9e3779b1) >>> 0);
    s.seed = seed;
    const cells = s.pieces.reduce((n, p) => n + p.cells.length, 0);
    const free = s.pieces.filter((p) => exitAt(s, p, p.x, p.y, occupancy(s, p.id))).length;
    const score = (cells / (s.w * s.h)) * 10 + s.pieces.length * 0.4 - free * 2 + s.gates.length * 3;
    if (score > bestScore) [best, bestScore] = [s, score];
  }
  return best!;
}

function build(size: Size, seed: number): EscapeState {
  const rand = mulberry32(seed);
  const pick = <T>(a: T[]) => a[Math.floor(rand() * a.length)];
  const { w, h, colours, pieces: want, stones } = SIZES[size];
  const s: EscapeState = { seed, size, w, h, pieces: [], gates: [], stones: [], start: [], order: [], moves: 0, history: [], over: false };

  // One gate per colour, two or three cells wide, none overlapping.
  const hues = shuffled([0, 1, 2, 3, 4, 5, 6, 7], rand).slice(0, colours);
  const sides: Side[] = shuffled(['top', 'right', 'bottom', 'left', ...shuffled<Side>(['top', 'right', 'bottom', 'left'], rand)], rand);
  for (const colour of hues) {
    for (let tries = 0; tries < 50; tries++) {
      const side = tries < 10 ? sides[s.gates.length % sides.length] : pick<Side>(['top', 'right', 'bottom', 'left']);
      const wall = side === 'top' || side === 'bottom' ? w : h;
      const len = rand() < 0.35 ? 3 : 2;
      const at = Math.floor(rand() * (wall - len + 1));
      if (s.gates.some((g) => g.side === side && at < g.at + g.len + 1 && g.at < at + len + 1)) continue;
      s.gates.push({ side, at, len, colour });
      break;
    }
  }
  // Stones stay off the edges, so they never sit in a gate's mouth.
  while (s.stones.length < stones) {
    const i = (1 + Math.floor(rand() * (h - 2))) * w + 1 + Math.floor(rand() * (w - 2));
    if (!s.stones.includes(i)) s.stones.push(i);
  }

  const total = WEIGHT.reduce((a, b) => a + b, 0);
  const shape = () => {
    let r = rand() * total;
    let i = 0;
    while ((r -= WEIGHT[i]) > 0) i++;
    return pick(SHAPES[i]);
  };
  for (let tries = 0, miss = 0; tries < 4000 && s.pieces.length < want; tries++, miss++) {
    // Colours take turns, so every gate gets used, unless one keeps finding no room.
    const gate = miss < 60 ? s.gates[s.pieces.length % s.gates.length] : pick(s.gates);
    const cells = shape();
    const [pw, ph] = extent(cells);
    if ((gate.side === 'top' || gate.side === 'bottom' ? pw : ph) > gate.len) continue;
    if (s.pieces.length < 2 && cells.length < 3) continue;
    const x = Math.floor(rand() * (w - pw + 1));
    const y = Math.floor(rand() * (h - ph + 1));
    const occ = occupancy(s);
    if (!fits(s, cells, x, y, occ)) continue;
    const p: Piece = { id: s.pieces.length, colour: gate.colour, cells, x, y, out: false };
    if (!wayOut(s, p, occ)) continue;
    s.pieces.push(p);
    miss = 0;
  }
  // A gate no shape came out for would only puzzle.
  s.gates = s.gates.filter((g) => s.pieces.some((p) => p.colour === g.colour));
  s.start = s.pieces.map((p) => [p.x, p.y]);
  s.order = s.pieces.map((p) => p.id).reverse();
  return s;
}

function shuffled<T>(a: T[], rand: () => number): T[] {
  const out = [...a];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

// ───────────────────────── play ─────────────────────────

/** Slide a piece to (x, y), which must be somewhere it can reach. Returns the gate it left by, if it did. */
export function move(s: EscapeState, id: number, x: number, y: number): Gate | null {
  const p = s.pieces[id];
  const occ = occupancy(s, id);
  const gate = exitAt(s, p, x, y, occ);
  if (p.x === x && p.y === y && !gate) return null;
  s.history.push({ id, x: p.x, y: p.y });
  p.x = x;
  p.y = y;
  s.moves++;
  if (gate) {
    p.out = true;
    s.over = left(s) === 0;
  }
  return gate;
}

/** Take back the last move (and bring the piece back in, if it left). */
export function undo(s: EscapeState): number | null {
  const m = s.history.pop();
  if (!m || s.over) {
    if (m) s.history.push(m);
    return null;
  }
  const p = s.pieces[m.id];
  p.x = m.x;
  p.y = m.y;
  p.out = false;
  s.moves--;
  return m.id;
}

export interface Hint {
  id: number;
  to: Pos;
  /** It goes out from there. */
  exits: boolean;
}

/**
 * A good next move: a shape that can get out now; else one that, moved, lets another out; else
 * the next step back to how the tray started, from which the planned order always works.
 */
export function hint(s: EscapeState): Hint | null {
  const live = s.pieces.filter((p) => !p.out);
  const next = s.order.map((id) => s.pieces[id]).filter((p) => !p.out);
  for (const p of next) {
    const to = wayOut(s, p);
    if (to) return { id: p.id, to, exits: true };
  }
  for (const p of next) {
    const occ = occupancy(s, p.id);
    for (const [x, y] of reachable(s, p.cells, p.x, p.y, occ).slice(1)) {
      const [ox, oy] = [p.x, p.y];
      [p.x, p.y] = [x, y];
      const frees = live.some((q) => q !== p && wayOut(s, q));
      [p.x, p.y] = [ox, oy];
      if (frees) return { id: p.id, to: [x, y], exits: false };
    }
  }
  for (const p of live) {
    const [sx, sy] = s.start[p.id];
    if (p.x === sx && p.y === sy) continue;
    const spots = reachable(s, p.cells, p.x, p.y, occupancy(s, p.id));
    const best = spots.reduce((a, b) => (Math.abs(b[0] - sx) + Math.abs(b[1] - sy) < Math.abs(a[0] - sx) + Math.abs(a[1] - sy) ? b : a));
    if (best[0] !== p.x || best[1] !== p.y) return { id: p.id, to: best, exits: false };
  }
  return null;
}
