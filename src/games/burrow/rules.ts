import { mulberry32 } from '../../core/cards';

/**
 * Burrow: dig your way up to daylight. Each shot sends a volley of balls up from the burrow's
 * mouth; they bounce about, every knock taking one off a block's number, and drop back home.
 * Blocks hang from the earth above them: knock out what holds a clump up and the whole clump
 * falls. Reach the surface before the shots run out.
 *
 * Pure and deterministic. The world is a shaft COLS wide, measured in blocks, y going up; the
 * view shows VIEW rows above `cam`, and earth beyond the view can't be reached yet.
 */

export const COLS = 7;
export const VIEW = 10;
/** After each shot the view climbs until the lowest block is this many rows above its foot. */
export const CLEAR = 3;
export const BALL = 0.17;
/** Where the balls come from, above the foot of the view. */
export const MOUTH = 0.55;
export const DT = 1 / 240;
const SPEED = 15;
const GRAVITY = 5;
/** Seconds between one ball leaving and the next. */
const SPACING = 0.065;
/** How round a rounded corner is, in blocks. */
export const CORNER = 0.42;
/** The flattest a shot can be aimed, in radians above level. */
export const FLATTEST = 0.12;

export type Length = 'short' | 'medium' | 'long';
/** Rows of earth to get through, and the shots to do it in. */
export const LENGTHS: Record<Length, { depth: number; shots: number }> = {
  short: { depth: 28, shots: 12 },
  medium: { depth: 55, shots: 20 },
  long: { depth: 90, shots: 30 },
};

export interface Block {
  hp: number;
  /** Rounded corners, as bits: 1 bottom-left, 2 bottom-right, 4 top-left, 8 top-right. */
  round: number;
  /** Holds itself up (a root): what hangs from it falls when it goes. */
  pin?: boolean;
}
/** Something to pick up by flying through it: another ball for the volley, or another shot. */
export interface Item {
  item: 'ball' | 'shot';
}
export type Cell = Block | Item | null;
export const isBlock = (c: Cell | undefined): c is Block => !!c && 'hp' in c;

export interface BurrowState {
  seed: number;
  length: Length;
  /** The surface: the top of the last row of earth. */
  depth: number;
  /** Row by row from the bottom, COLS to a row. */
  cells: Cell[];
  /** The row at the foot of the view. */
  cam: number;
  balls: number;
  shots: number;
  used: number;
  over: boolean;
  won: boolean;
}

export const at = (s: BurrowState, c: number, r: number): Cell => (c < 0 || c >= COLS || r < 0 || r >= s.depth ? null : s.cells[r * COLS + c]);
const blockAt = (s: BurrowState, c: number, r: number) => isBlock(at(s, c, r));

export function newGame(length: Length, seed: number): BurrowState {
  const rand = mulberry32(seed);
  const { depth, shots } = LENGTHS[length];
  const cells: Cell[] = new Array(depth * COLS).fill(null);
  for (let r = CLEAR; r < depth; r++) {
    // Harder earth the higher you get; by then the volley has grown too.
    const usual = 2.2 + (r - CLEAR) * 0.2;
    for (let c = 0; c < COLS; c++) {
      if (rand() < 0.4) continue;
      const big = rand() < 0.08 ? 2.2 : 1;
      cells[r * COLS + c] = { hp: Math.max(1, Math.round(usual * big * (0.3 + rand() * 1.4))), round: 0 };
    }
    // Most rows hide a spare ball, a few a spare shot, in a gap if there is one.
    const gaps = [...Array(COLS).keys()].filter((c) => !cells[r * COLS + c]);
    if (gaps.length && rand() < 0.55) cells[r * COLS + gaps[Math.floor(rand() * gaps.length)]] = { item: rand() < 0.14 ? 'shot' : 'ball' };
  }
  const s: BurrowState = { seed, length, depth, cells, cam: 0, balls: 5, shots, used: 0, over: false, won: false };
  // Corners sticking out into the open are often rounded off, for livelier bounces.
  for (let r = CLEAR; r < depth; r++) {
    for (let c = 0; c < COLS; c++) {
      const b = at(s, c, r);
      if (!isBlock(b)) continue;
      [
        [-1, -1],
        [1, -1],
        [-1, 1],
        [1, 1],
      ].forEach(([dx, dy], bit) => {
        if (!blockAt(s, c + dx, r) && !blockAt(s, c, r + dy) && rand() < 0.45) b.round |= 1 << bit;
      });
    }
  }
  pinLoose(s);
  return s;
}

/** The first row out of reach: the roof of the view, or the open sky. */
export const roof = (s: BurrowState) => Math.min(s.cam + VIEW, s.depth);

/** The blocks in view that hang (through their neighbours) from earth out of view, or a root. */
function held(s: BurrowState): Set<number> {
  const top = roof(s);
  const seen = new Set<number>();
  const todo: number[] = [];
  const reach = (c: number, r: number) => {
    const i = r * COLS + c;
    if (c < 0 || c >= COLS || r < s.cam || r > top || r >= s.depth || seen.has(i) || !isBlock(s.cells[i])) return;
    seen.add(i);
    todo.push(i);
  };
  for (let r = s.cam; r <= top && r < s.depth; r++) {
    for (let c = 0; c < COLS; c++) {
      const b = at(s, c, r);
      // Earth above the view holds; so does the turf at the very top.
      if (isBlock(b) && (b.pin || r === top || r === s.depth - 1)) reach(c, r);
    }
  }
  while (todo.length) {
    const i = todo.pop()!;
    const c = i % COLS;
    const r = (i - c) / COLS;
    reach(c - 1, r);
    reach(c + 1, r);
    reach(c, r - 1);
    reach(c, r + 1);
  }
  return seen;
}

/** Clumps newly in view with nothing to hang from grow a root at their top, to hold them up. */
function pinLoose(s: BurrowState) {
  for (;;) {
    const ok = held(s);
    let loose = -1;
    for (let r = Math.min(roof(s), s.depth - 1); r >= s.cam && loose < 0; r--) {
      for (let c = 0; c < COLS; c++) {
        if (blockAt(s, c, r) && !ok.has(r * COLS + c)) {
          loose = r * COLS + c;
          break;
        }
      }
    }
    if (loose < 0) return;
    (s.cells[loose] as Block).pin = true;
  }
}

export interface Ball {
  x: number;
  y: number;
  vx: number;
  vy: number;
  /** Still in the air. */
  live: boolean;
}

/** One shot in the air. */
export interface Flight {
  angle: number;
  balls: Ball[];
  /** Balls still to leave the burrow. */
  waiting: number;
  t: number;
  /** A ball got out into the daylight. */
  out: boolean;
}

/** Things to see and hear as they happen, at cell (c, r). */
export type Listener = (kind: 'hit' | 'break' | 'fall' | 'ball' | 'shot' | 'home' | 'out', c: number, r: number, was?: Block) => void;

export const mouth = (s: BurrowState) => ({ x: COLS / 2, y: s.cam + MOUTH });

export const clampAngle = (a: number) => Math.max(FLATTEST, Math.min(Math.PI - FLATTEST, a));

export function launch(s: BurrowState, angle: number): Flight {
  return { angle: clampAngle(angle), balls: [], waiting: s.balls, t: 0, out: false };
}

/** How far (x, y) is outside the block in cell (c, r), and which way is out. */
function outside(b: Block, c: number, r: number, x: number, y: number): [number, number, number] {
  const u = x - c;
  const v = y - r;
  // A rounded corner: measure from the middle of its curve.
  const left = u < CORNER;
  const right = u > 1 - CORNER;
  const low = v < CORNER;
  const high = v > 1 - CORNER;
  const bit = low && left ? 1 : low && right ? 2 : high && left ? 4 : high && right ? 8 : 0;
  if (bit & b.round) {
    const dx = u - (left ? CORNER : 1 - CORNER);
    const dy = v - (low ? CORNER : 1 - CORNER);
    const d = Math.hypot(dx, dy) || 1e-9;
    return [d - CORNER, dx / d, dy / d];
  }
  const dx = u < 0 ? u : u > 1 ? u - 1 : 0;
  const dy = v < 0 ? v : v > 1 ? v - 1 : 0;
  if (dx || dy) {
    const d = Math.hypot(dx, dy);
    return [d, dx / d, dy / d];
  }
  // Inside it: out by the nearest face.
  const m = Math.min(u, 1 - u, v, 1 - v);
  return m === u ? [-m, -1, 0] : m === 1 - u ? [-m, 1, 0] : m === v ? [-m, 0, -1] : [-m, 0, 1];
}

/** Move one ball a step and bounce it off whatever it meets. `dig` false leaves the earth alone. */
function move(s: BurrowState, b: Ball, f: Flight | null, hear?: Listener) {
  b.vy -= GRAVITY * DT;
  b.x += b.vx * DT;
  b.y += b.vy * DT;
  if (b.x < BALL) {
    b.x = BALL;
    b.vx = Math.abs(b.vx);
  } else if (b.x > COLS - BALL) {
    b.x = COLS - BALL;
    b.vx = -Math.abs(b.vx);
  }
  const top = roof(s);
  if (b.y > top - BALL) {
    if (top >= s.depth) {
      // Daylight.
      if (b.y > top + BALL) {
        b.live = false;
        if (f) f.out = true;
        hear?.('out', Math.floor(b.x), top);
      }
    } else {
      b.y = top - BALL;
      b.vy = -Math.abs(b.vy);
    }
  }
  if (b.y < s.cam + MOUTH && b.vy < 0) {
    b.live = false;
    hear?.('home', Math.floor(b.x), s.cam);
    return false;
  }
  // The nearest block it's touching, among the cells around it.
  const bc = Math.floor(b.x);
  const br = Math.floor(b.y);
  let near = BALL;
  let nx = 0;
  let ny = 0;
  let hc = -1;
  let hr = -1;
  for (let r = br - 1; r <= br + 1; r++) {
    for (let c = bc - 1; c <= bc + 1; c++) {
      const cell = at(s, c, r);
      if (!cell || r >= top) continue;
      if (!isBlock(cell)) {
        if (f && Math.hypot(b.x - c - 0.5, b.y - r - 0.5) < BALL + 0.3) {
          s.cells[r * COLS + c] = null;
          if (cell.item === 'ball') s.balls++;
          else s.shots++;
          hear?.(cell.item, c, r);
        }
        continue;
      }
      const [d, ox, oy] = outside(cell, c, r, b.x, b.y);
      if (d >= near) continue;
      near = d;
      hc = c;
      hr = r;
      nx = ox;
      ny = oy;
      // Off a corner where two blocks meet flush, the bounce is off the flat they make together.
      if (nx && ny) {
        if (blockAt(s, c + Math.sign(nx), r)) nx = 0;
        else if (blockAt(s, c, r + Math.sign(ny))) ny = 0;
        const n = Math.hypot(nx, ny);
        nx /= n;
        ny /= n;
      }
    }
  }
  if (hc < 0) return false;
  b.x += nx * (BALL - near);
  b.y += ny * (BALL - near);
  const into = b.vx * nx + b.vy * ny;
  if (into >= 0) return false;
  b.vx -= 2 * into * nx;
  b.vy -= 2 * into * ny;
  if (!f) return true;
  const block = s.cells[hr * COLS + hc] as Block;
  if (--block.hp > 0) hear?.('hit', hc, hr);
  else {
    s.cells[hr * COLS + hc] = null;
    hear?.('break', hc, hr, block);
    // Whatever hung from it comes down.
    const ok = held(s);
    for (let r = s.cam; r < top; r++) {
      for (let c = 0; c < COLS; c++) {
        const i = r * COLS + c;
        const loose = s.cells[i];
        if (!isBlock(loose) || ok.has(i)) continue;
        s.cells[i] = null;
        hear?.('fall', c, r, loose);
      }
    }
  }
  return true;
}

/** Advance a shot by one step. Returns whether any ball is still out. */
export function step(s: BurrowState, f: Flight, hear?: Listener): boolean {
  f.t += DT;
  // A ball out in the open ends the dig there and then: the rest come home.
  if (f.out) return false;
  while (f.waiting > 0 && f.t >= f.balls.length * SPACING) {
    const m = mouth(s);
    f.balls.push({ x: m.x, y: m.y, vx: Math.cos(f.angle) * SPEED, vy: Math.sin(f.angle) * SPEED, live: true });
    f.waiting--;
  }
  let busy = f.waiting > 0;
  for (const b of f.balls) {
    if (!b.live) continue;
    move(s, b, f, hear);
    if (b.live) busy = true;
  }
  return busy && !f.out;
}

/** The shot is over: count it, and climb to where the digging has got to. */
export function land(s: BurrowState, f: Flight) {
  s.used++;
  s.shots--;
  if (f.out) {
    s.over = s.won = true;
    return;
  }
  let lowest = s.depth;
  for (let i = s.cam * COLS; i < s.cells.length; i++) {
    if (isBlock(s.cells[i])) {
      lowest = Math.floor(i / COLS);
      break;
    }
  }
  // Anything left behind below the view is lost.
  s.cam = Math.max(s.cam, Math.min(lowest - CLEAR, s.depth - 5));
  pinLoose(s);
  if (s.shots <= 0) s.over = true;
}

/** Play a whole shot at once (for the hint, and tests). */
export function fly(s: BurrowState, angle: number, hear?: Listener): Flight {
  const f = launch(s, angle);
  // Far longer than any shot lasts; the cap only guards against a bug.
  for (let i = 0; i < 120 / DT && step(s, f, hear); i++);
  land(s, f);
  return f;
}

/** The path the first ball would take, up to its second bounce, as points to join up. */
export function sightLine(s: BurrowState, angle: number, bounces = 2): [number, number][] {
  const a = clampAngle(angle);
  const m = mouth(s);
  const b: Ball = { x: m.x, y: m.y, vx: Math.cos(a) * SPEED, vy: Math.sin(a) * SPEED, live: true };
  const path: [number, number][] = [[b.x, b.y]];
  for (let i = 0, hits = 0; i < 2 / DT && b.live && hits < bounces; i++) {
    const vx = b.vx;
    const vy = b.vy;
    if (move(s, b, null) || Math.sign(vx) !== Math.sign(b.vx) || (vy > 0 && b.vy < -1 && b.y > roof(s) - BALL * 1.5)) {
      hits++;
      path.push([b.x, b.y]);
    } else if (i % 6 === 0) path.push([b.x, b.y]);
  }
  path.push([b.x, b.y]);
  return path;
}

export const clone = (s: BurrowState): BurrowState => ({ ...s, cells: s.cells.map((c) => (c ? { ...c } : null)) });

/** How much earth (the numbers on the blocks, summed) there is from the view up. */
const earth = (s: BurrowState) => s.cells.reduce((n, c, i) => n + (i >= s.cam * COLS && isBlock(c) ? c.hp : 0), 0);

/** The Hint Bunny's shot: try a fan of angles and keep the one that digs the most. */
export function bestAngle(s: BurrowState, tries = 30): number {
  let best = Math.PI / 2;
  let most = -Infinity;
  const before = earth(s);
  for (let k = 0; k < tries; k++) {
    const angle = FLATTEST + ((Math.PI - 2 * FLATTEST) * (k + 0.5)) / tries;
    const next = clone(s);
    const f = fly(next, angle);
    const got = f.out ? Infinity : before - earth(next) + (next.cam - s.cam) * 6 + (next.balls - s.balls) * 8 + (next.shots + 1 - s.shots) * 14;
    if (got > most) {
      most = got;
      best = angle;
    }
  }
  return best;
}
