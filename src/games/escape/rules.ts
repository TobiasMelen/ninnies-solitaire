import META from './levels/meta.json';

/**
 * Shape Escape: a tray full of coloured shapes, with coloured gates in its walls. Slide the
 * shapes about (around each other, never through) and a shape leaves the moment it reaches a
 * gate of its own colour that it fits through. Empty the tray.
 *
 * Pure and deterministic. x goes across, y goes down, both in cells from the top-left.
 *
 * A move is one drag: a shape slides as far as you like, round corners too. Taking a shape out
 * never hurts, so the only real choices are the moves that set a shape aside to make room for
 * another. How many of those a tray needs at the least (its "shifts") is what makes it hard;
 * `solve` finds them, and the levels climb in shifts. The levels are made by tools/escape-gen
 * (Rust, same rules) and stored in chunks that are only fetched when they're about to be played.
 */

export type Side = 'top' | 'right' | 'bottom' | 'left';
export const DIR: Record<Side, [number, number]> = { top: [0, -1], right: [1, 0], bottom: [0, 1], left: [-1, 0] };
/** Shapes that only slide one way: across ('x') or up and down ('y'). */
export type Axis = 'x' | 'y';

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
  axis?: Axis;
}

export interface Tray {
  w: number;
  h: number;
  pieces: Piece[];
  gates: Gate[];
  /** Cells nothing can pass, as y * w + x. */
  stones: number[];
}

export interface EscapeState extends Tray {
  level: number;
  /** The fewest moves it can be done in. */
  par: number;
  /** Where each piece started: the hints head back here when they've lost the thread. */
  start: Pos[];
  /** A fewest-moves way to empty the tray from the start (older saves may not have one). */
  plan?: Move[];
  moves: number;
  /** Each move as the piece moved and where it was before, for undo. */
  history: { id: number; x: number; y: number }[];
  over: boolean;
}

export type Pos = [number, number];

export const extent = (cells: [number, number][]) => [Math.max(...cells.map((c) => c[0])) + 1, Math.max(...cells.map((c) => c[1])) + 1];

// ───────────────────────── the tray ─────────────────────────

const EMPTY = -1;
const STONE = -2;

/** What fills each cell (a piece's id, STONE or EMPTY), leaving out one piece. */
export function occupancy(s: Tray, except = -1): Int16Array {
  const g = new Int16Array(s.w * s.h).fill(EMPTY);
  for (const i of s.stones) g[i] = STONE;
  for (const p of s.pieces) {
    if (p.out || p.id === except) continue;
    for (const [cx, cy] of p.cells) g[(p.y + cy) * s.w + p.x + cx] = p.id;
  }
  return g;
}

export function fits(s: Tray, cells: [number, number][], x: number, y: number, occ: Int16Array) {
  for (const [cx, cy] of cells) {
    const ax = x + cx;
    const ay = y + cy;
    if (ax < 0 || ay < 0 || ax >= s.w || ay >= s.h || occ[ay * s.w + ax] !== EMPTY) return false;
  }
  return true;
}

const across = (side: Side) => side === 'top' || side === 'bottom';

/**
 * The gate a piece at (x, y) leaves by, if any: one of its colour, along a wall it touches, wide
 * enough, nothing in the way. `occ` is the tray without this piece.
 */
export function exitAt(s: Tray, p: Pick<Piece, 'colour' | 'cells' | 'axis'>, x: number, y: number, occ: Int16Array): Gate | null {
  const [pw, ph] = extent(p.cells);
  for (const g of s.gates) {
    if (g.colour !== p.colour) continue;
    // A one-way shape only leaves the way it slides.
    if (p.axis && (p.axis === 'x') === across(g.side)) continue;
    const touches = g.side === 'top' ? y === 0 : g.side === 'bottom' ? y + ph === s.h : g.side === 'left' ? x === 0 : x + pw === s.w;
    if (!touches) continue;
    const from = across(g.side) ? x : y;
    if (from < g.at || from + (across(g.side) ? pw : ph) > g.at + g.len) continue;
    // Every cell slides straight out past whatever's between it and the wall.
    const [dx, dy] = DIR[g.side];
    let clear = true;
    for (const [cx, cy] of p.cells) {
      for (let ax = x + cx + dx, ay = y + cy + dy; ax >= 0 && ay >= 0 && ax < s.w && ay < s.h; ax += dx, ay += dy) {
        if (occ[ay * s.w + ax] !== EMPTY) clear = false;
      }
    }
    if (clear) return g;
  }
  return null;
}

const ALL_DIRS = Object.values(DIR);
const AXIS_DIRS: Record<Axis, [number, number][]> = { x: [DIR.left, DIR.right], y: [DIR.top, DIR.bottom] };

/** Everywhere a piece can slide to from (x, y), nearest first, with everything else where it is. */
export function reachable(s: Tray, p: Pick<Piece, 'cells' | 'axis'>, x: number, y: number, occ: Int16Array): Pos[] {
  const dirs = p.axis ? AXIS_DIRS[p.axis] : ALL_DIRS;
  const seen = new Uint8Array(s.w * s.h);
  seen[y * s.w + x] = 1;
  const out: Pos[] = [[x, y]];
  for (let i = 0; i < out.length; i++) {
    const [px, py] = out[i];
    for (const [dx, dy] of dirs) {
      const nx = px + dx;
      const ny = py + dy;
      const k = ny * s.w + nx;
      if (nx < 0 || ny < 0 || nx >= s.w || ny >= s.h || seen[k]) continue;
      seen[k] = 1;
      if (fits(s, p.cells, nx, ny, occ)) out.push([nx, ny]);
    }
  }
  return out;
}

/** Where a piece can get out from (the nearest such place), or null if it's boxed in for now. */
export function wayOut(s: Tray, p: Piece, occ = occupancy(s, p.id)): Pos | null {
  for (const [x, y] of reachable(s, p, p.x, p.y, occ)) if (exitAt(s, p, x, y, occ)) return [x, y];
  return null;
}

export const left = (s: Tray) => s.pieces.filter((p) => !p.out).length;

// ───────────────────────── solving ─────────────────────────

export interface Move {
  id: number;
  x: number;
  y: number;
}
export interface Solution {
  /** Moves that only make room (the rest each take a shape out). */
  shifts: number;
  moves: Move[];
}

/** Take out every shape that can get out, as long as any can. */
function clearOut(s: Tray, moves: Move[]) {
  const occ = occupancy(s);
  const lift = (p: Piece, v: number) => p.cells.forEach(([cx, cy]) => (occ[(p.y + cy) * s.w + p.x + cx] = v));
  for (let again = true; again; ) {
    again = false;
    for (const p of s.pieces) {
      if (p.out) continue;
      lift(p, EMPTY);
      const to = wayOut(s, p, occ);
      if (!to) {
        lift(p, p.id);
        continue;
      }
      [p.x, p.y, p.out] = [to[0], to[1], true];
      moves.push({ id: p.id, x: to[0], y: to[1] });
      again = true;
    }
  }
}

/**
 * The fewest shifts that empty the tray, and the moves that do it: a breadth-first search over
 * the shifts, taking out whatever can get out after each one. Null when the tray can't be
 * emptied, or not without looking at more than `budget` trays.
 */
export function solve(tray: Tray, budget = 20000): Solution | null {
  const s: Tray = { ...tray, pieces: tray.pieces.map((p) => ({ ...p })) };
  const n = s.pieces.length;
  const snap = () => s.pieces.flatMap((p) => (p.out ? [-1, -1] : [p.x, p.y]));
  const put = (at: number[]) => s.pieces.forEach((p, i) => ([p.x, p.y, p.out] = at[i * 2] < 0 ? [p.x, p.y, true] : [at[i * 2], at[i * 2 + 1], false]));
  const done = () => s.pieces.every((p) => p.out);

  const first: Move[] = [];
  clearOut(s, first);
  if (done()) return { shifts: 0, moves: first };
  const nodes: { at: number[]; parent: number; moves: Move[] }[] = [{ at: snap(), parent: -1, moves: first }];
  const depth = [0];
  const seen = new Set([nodes[0].at.join()]);
  const path = (i: number) => {
    const out: Move[] = [];
    for (; i >= 0; i = nodes[i].parent) out.unshift(...nodes[i].moves);
    return out;
  };
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    for (let id = 0; id < n; id++) {
      if (node.at[id * 2] < 0) continue;
      put(node.at);
      const p = s.pieces[id];
      const spots = reachable(s, p, p.x, p.y, occupancy(s, id));
      for (let k = 1; k < spots.length; k++) {
        put(node.at);
        [p.x, p.y] = spots[k];
        const moves: Move[] = [{ id, x: p.x, y: p.y }];
        clearOut(s, moves);
        const at = snap();
        const key = at.join();
        if (seen.has(key)) continue;
        seen.add(key);
        nodes.push({ at, parent: i, moves });
        depth.push(depth[i] + 1);
        if (done()) return { shifts: depth[i] + 1, moves: path(nodes.length - 1) };
        if (nodes.length > budget) return null;
      }
    }
  }
  return null;
}

// ───────────────────────── levels ─────────────────────────

/**
 * A level as stored: [w, h, gates, stones, pieces, shifts, plan], kept short so the pack stays
 * small. The plan is a fewest-moves solution, three characters a move: the shape (base 36), then
 * the x and y it goes to.
 */
export type LevelData = [number, number, [string, number, number, number][], number[], [number, string, number, number, string?][], number, string?];

const SIDES: Record<string, Side> = { t: 'top', r: 'right', b: 'bottom', l: 'left' };
export const LEVEL_COUNT: number = META.count;
const CHUNK: number = META.chunk;
/** The first level with one-way shapes in it, to say what they are. */
export const ONE_WAY_FROM: number = META.oneWayFrom;
/** Past the last level, the hardest stretch of the pack comes round again, mirrored every other time. */
const ENCORE = 30;

export function encode(t: Tray, shifts: number): LevelData {
  return [
    t.w,
    t.h,
    t.gates.map((g) => [g.side[0], g.at, g.len, g.colour]),
    t.stones,
    t.pieces.map((p) => [p.colour, p.cells.map(([x, y]) => `${x}${y}`).join(''), p.x, p.y, ...(p.axis ? [p.axis] : [])] as [number, string, number, number, string?]),
    shifts,
  ];
}

export function decode([w, h, gates, stones, pieces]: LevelData): Tray {
  return {
    w,
    h,
    gates: gates.map(([side, at, len, colour]) => ({ side: SIDES[side], at, len, colour })),
    stones: [...stones],
    pieces: pieces.map(([colour, cells, x, y, axis], id) => ({
      id,
      colour,
      cells: cells.match(/../g)!.map((c) => [Number(c[0]), Number(c[1])] as [number, number]),
      x,
      y,
      out: false,
      ...(axis ? { axis: axis as Axis } : {}),
    })),
  };
}

/** The same tray seen in a mirror. */
function mirror(t: Tray): Tray {
  const flip: Record<Side, Side> = { top: 'top', bottom: 'bottom', left: 'right', right: 'left' };
  return {
    ...t,
    gates: t.gates.map((g) => ({ ...g, side: flip[g.side], at: across(g.side) ? t.w - g.at - g.len : g.at })),
    stones: t.stones.map((i) => Math.floor(i / t.w) * t.w + t.w - 1 - (i % t.w)),
    pieces: t.pieces.map((p) => {
      const [pw] = extent(p.cells);
      return { ...p, cells: p.cells.map(([x, y]) => [pw - 1 - x, y] as [number, number]), x: t.w - p.x - pw };
    }),
  };
}

/** Which stored level a level number plays, and whether mirrored (past the end of the pack). */
export function source(level: number): { index: number; mirrored: boolean } {
  if (level <= LEVEL_COUNT) return { index: level - 1, mirrored: false };
  const lap = Math.floor((level - LEVEL_COUNT - 1) / ENCORE);
  return { index: LEVEL_COUNT - ENCORE + ((level - LEVEL_COUNT - 1) % ENCORE), mirrored: lap % 2 === 0 };
}

/** A fresh game of a level, from its stored tray. */
export function fromData(level: number, data: LevelData, mirrored = false): EscapeState {
  let tray = decode(data);
  let plan = (data[6]?.match(/.../g) ?? []).map((m) => ({ id: parseInt(m[0], 36), x: Number(m[1]), y: Number(m[2]) }));
  if (mirrored) {
    tray = mirror(tray);
    plan = plan.map((m) => ({ ...m, x: tray.w - m.x - extent(tray.pieces[m.id].cells)[0] }));
  }
  return {
    ...tray,
    level,
    par: tray.pieces.length + data[5],
    start: tray.pieces.map((p) => [p.x, p.y]),
    plan,
    moves: 0,
    history: [],
    over: false,
  };
}

// Each chunk is its own file, fetched the first time it's needed (and kept by the service
// worker for offline play). Only the chunks in use stay in memory.
const URLS = import.meta.glob<string>('./levels/[0-9]*.json', { query: '?url', import: 'default', eager: true });
const chunkUrl = (i: number) => URLS[`./levels/${String(i).padStart(2, '0')}.json`];
const held = new Map<number, Promise<LevelData[]>>();
const KEEP = 2;

function chunk(i: number): Promise<LevelData[]> {
  let p = held.get(i);
  if (!p) {
    p = fetch(chunkUrl(i)).then((r) => {
      if (!r.ok) throw new Error(`levels ${i}: ${r.status}`);
      return r.json() as Promise<LevelData[]>;
    });
    // A failed fetch isn't kept, so it's tried again next time.
    p.catch(() => held.delete(i));
    held.set(i, p);
  } else {
    held.delete(i);
    held.set(i, p);
  }
  // Forget the chunks used longest ago.
  while (held.size > KEEP) held.delete(held.keys().next().value!);
  return p;
}

/** A fresh game of a level, fetching its chunk if need be. */
export async function loadLevel(level: number): Promise<EscapeState> {
  const { index, mirrored } = source(level);
  const data = (await chunk(Math.floor(index / CHUNK)))[index % CHUNK];
  return fromData(level, data, mirrored);
}

/**
 * Fetch every chunk once, quietly and one at a time, so the service worker has them all for
 * offline play. The bodies are read and dropped straight away: nothing is kept in memory, and a
 * level is only parsed from the cache when it's played.
 */
export async function warmAll() {
  for (const url of Object.values(URLS)) {
    try {
      const r = await fetch(url, { priority: 'low' } as RequestInit);
      await r.arrayBuffer();
    } catch {
      return; // offline: try again next visit
    }
  }
}

/** Make sure the chunk ten levels on is fetched too, so the next levels are there at once (and offline). */
export function prefetch(level: number) {
  const ahead = Math.floor(source(level + 10).index / CHUNK);
  if (chunkUrl(ahead)) chunk(ahead).catch(() => {});
}

// ───────────────────────── play ─────────────────────────

/** Slide a piece to (x, y), which must be somewhere it can reach. Returns the gate it left by, if it did. */
export function move(s: EscapeState, id: number, x: number, y: number): Gate | null {
  const p = s.pieces[id];
  const gate = exitAt(s, p, x, y, occupancy(s, id));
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
  if (s.over) return null;
  const m = s.history.pop();
  if (!m) return null;
  const p = s.pieces[m.id];
  p.x = m.x;
  p.y = m.y;
  p.out = false;
  s.moves--;
  return m.id;
}

/** Stars for a cleared level: three at par, two a little over, one otherwise. */
export const stars = (s: EscapeState) => (s.moves <= s.par ? 3 : s.moves <= s.par + Math.max(2, Math.ceil(s.par / 5)) ? 2 : 1);

export interface Hint {
  id: number;
  to: Pos;
  /** It goes out from there. */
  exits: boolean;
}

/**
 * Where the level's plan has got to, if the tray is at one of its steps: the plan played from
 * the start, skipping shapes that are already out (taking shapes out only ever makes room, so
 * what's left of the plan still works).
 */
function onPlan(s: EscapeState): Move | null {
  const at = s.start.map(([x, y]) => [x, y, 0]);
  const here = () => s.pieces.every((p) => p.out || (at[p.id][2] === 0 && at[p.id][0] === p.x && at[p.id][1] === p.y));
  for (const m of s.plan ?? []) {
    if (s.pieces[m.id].out) continue;
    if (here()) return m;
    const gone = exitAt(s, s.pieces[m.id], m.x, m.y, occupancyAt(s, at, m.id)) ? 1 : 0;
    at[m.id] = [m.x, m.y, gone];
  }
  return null;
}

/** `occupancy`, with the shapes where `at` says (and gone where it says they're out). */
function occupancyAt(s: EscapeState, at: number[][], except: number) {
  return occupancy({ ...s, pieces: s.pieces.map((p) => ({ ...p, x: at[p.id][0], y: at[p.id][1], out: p.out || at[p.id][2] === 1 })) }, except);
}

/**
 * The best next move: a shape that can get out now; else the next step of the level's plan, if
 * the tray is on it; else the first move of the shortest way out, if that's near enough to
 * find quickly; else a step back towards how the tray started, where the plan picks up again.
 */
export function hint(s: EscapeState): Hint | null {
  const live = s.pieces.filter((p) => !p.out);
  for (const p of live) {
    const to = wayOut(s, p);
    if (to) return { id: p.id, to, exits: true };
  }
  const next = onPlan(s);
  if (next) return { id: next.id, to: [next.x, next.y], exits: false };
  const sol = solve(s, 25000);
  if (sol) {
    const m = sol.moves[0];
    return { id: m.id, to: [m.x, m.y], exits: false };
  }
  for (const p of live) {
    const [sx, sy] = s.start[p.id];
    if (p.x === sx && p.y === sy) continue;
    const spots = reachable(s, p, p.x, p.y, occupancy(s, p.id));
    const best = spots.reduce((a, b) => (Math.abs(b[0] - sx) + Math.abs(b[1] - sy) < Math.abs(a[0] - sx) + Math.abs(a[1] - sy) ? b : a));
    if (best[0] !== p.x || best[1] !== p.y) return { id: p.id, to: best, exits: false };
  }
  return null;
}
