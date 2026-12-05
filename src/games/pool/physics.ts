/**
 * Pool table physics, in metres and seconds. Pure and deterministic: the same strike on the same
 * table always ends the same way, so opponents can try a shot in their heads and get exactly what
 * the table will then show.
 *
 * The table's playing area runs 0…LENGTH along x (head end at 0) and 0…WIDTH along y. A ball
 * carries its speed over the cloth (v) and its roll (w: the speed its spin alone would roll it
 * at). Struck, it first slides, the cloth dragging the two together; then it rolls and slows
 * gently. Collisions change only v, so a cue ball that stops dead on a full hit still has its
 * roll, and follows on a little, as on a real table.
 */

export const LENGTH = 2;
export const WIDTH = 1;
/** A little larger than life, so balls and their numbers read on a phone. */
export const R = 0.036;
/** Simulation step. Small enough that the fastest ball moves well under a radius per step. */
export const DT = 1 / 360;
/** Cue ball speed at full power. */
export const V_MAX = 5.6;

/** Deceleration while sliding (cloth against a ball not yet rolling true). */
const SLIDE = 2.4;
/** Deceleration while rolling. */
export const ROLL = 0.36;
const BOUNCE_BALL = 0.95;
const BOUNCE_RAIL = 0.72;
const BOUNCE_JAW = 0.5;
const STOP = 0.006;

/** How far the cushion is cut back from each corner, and to each side of a middle pocket. */
export const GAP_CORNER = 3.3 * R;
export const GAP_SIDE = 2.35 * R;
/** A ball this near a pocket's mouth has dropped. */
const DROP_CORNER = 2.0 * R;
const DROP_SIDE = 1.3 * R;

export interface Pocket {
  x: number;
  y: number;
  side: boolean;
}
export const POCKETS: Pocket[] = [
  { x: 0, y: 0, side: false },
  { x: LENGTH / 2, y: 0, side: true },
  { x: LENGTH, y: 0, side: false },
  { x: 0, y: WIDTH, side: false },
  { x: LENGTH / 2, y: WIDTH, side: true },
  { x: LENGTH, y: WIDTH, side: false },
];

/** The cushion noses' ends at each pocket: a ball can clip them. */
const JAWS: [number, number][] = [];
for (const y of [0, WIDTH]) for (const x of [GAP_CORNER, LENGTH / 2 - GAP_SIDE, LENGTH / 2 + GAP_SIDE, LENGTH - GAP_CORNER]) JAWS.push([x, y]);
for (const x of [0, LENGTH]) for (const y of [GAP_CORNER, WIDTH - GAP_CORNER]) JAWS.push([x, y]);

export interface Ball {
  x: number;
  y: number;
  vx: number;
  vy: number;
  wx: number;
  wy: number;
  /** On the table (false once pocketed). */
  on: boolean;
}

export const ball = (x: number, y: number): Ball => ({ x, y, vx: 0, vy: 0, wx: 0, wy: 0, on: true });

/** What one shot did, for the rules to judge. */
export interface Shot {
  /** The first ball the cue ball touched. */
  first: number | null;
  /** Balls pocketed, in order (0 is the cue ball). */
  potted: number[];
  /** Some ball reached a cushion after the cue ball's first contact. */
  railAfter: boolean;
}

export const newShot = (): Shot => ({ first: null, potted: [], railAfter: false });

/** Things to hear and see as they happen: `a` is the ball, `b` the other ball or the pocket. */
export type Listener = (kind: 'ball' | 'rail' | 'pocket', strength: number, a: number, b: number) => void;

/** Send the cue ball off: `angle` in radians (0 is towards the foot end), `power` 0–1. */
export function strike(balls: Ball[], angle: number, power: number) {
  const c = balls[0];
  const v = Math.max(0, Math.min(1, power)) * V_MAX;
  c.vx = Math.cos(angle) * v;
  c.vy = Math.sin(angle) * v;
  c.wx = 0;
  c.wy = 0;
}

const moving = (b: Ball) => b.vx !== 0 || b.vy !== 0 || b.wx !== 0 || b.wy !== 0;

function rest(b: Ball) {
  b.vx = b.vy = b.wx = b.wy = 0;
}

/** Slide towards rolling, then roll to a stop. */
function drag(b: Ball) {
  const ux = b.vx - b.wx;
  const uy = b.vy - b.wy;
  const slip = Math.hypot(ux, uy);
  // Friction at the cloth slows the ball and spins it up: the slip closes 3.5 times as fast.
  const close = SLIDE * DT;
  if (slip > close * 3.5) {
    b.vx -= (ux / slip) * close;
    b.vy -= (uy / slip) * close;
    b.wx += (ux / slip) * close * 2.5;
    b.wy += (uy / slip) * close * 2.5;
    return;
  }
  b.vx = b.wx = (5 * b.vx + 2 * b.wx) / 7;
  b.vy = b.wy = (5 * b.vy + 2 * b.wy) / 7;
  const speed = Math.hypot(b.vx, b.vy);
  if (speed < STOP + ROLL * DT) return rest(b);
  const k = (speed - ROLL * DT) / speed;
  b.vx = b.wx = b.vx * k;
  b.vy = b.wy = b.vy * k;
}

/** Bounce off something with outward normal (nx, ny); returns how hard it hit (0 if moving away). */
function bounce(b: Ball, nx: number, ny: number, e: number) {
  const vn = b.vx * nx + b.vy * ny;
  if (vn >= 0) return 0;
  b.vx -= (1 + e) * vn * nx;
  b.vy -= (1 + e) * vn * ny;
  // The roll turns round with it (keeps a rolling ball rolling off the cushion).
  const wn = b.wx * nx + b.wy * ny;
  if (wn < 0) {
    b.wx -= (1 + e) * wn * nx;
    b.wy -= (1 + e) * wn * ny;
  }
  return -vn;
}

function walls(b: Ball, i: number, shot: Shot, hear?: Listener) {
  // Pockets first: a ball in a mouth has dropped.
  for (let p = 0; p < POCKETS.length; p++) {
    const pk = POCKETS[p];
    const drop = pk.side ? DROP_SIDE : DROP_CORNER;
    const dx = b.x - pk.x;
    const dy = b.y - pk.y;
    if (dx * dx + dy * dy < drop * drop) return pot(b, i, p, shot, hear);
  }
  // Past the cushion line by half a ball can only be down a pocket.
  if (b.x < R * 0.5 || b.x > LENGTH - R * 0.5 || b.y < R * 0.5 || b.y > WIDTH - R * 0.5) {
    let best = 0;
    for (let p = 1; p < POCKETS.length; p++) if (Math.hypot(b.x - POCKETS[p].x, b.y - POCKETS[p].y) < Math.hypot(b.x - POCKETS[best].x, b.y - POCKETS[best].y)) best = p;
    return pot(b, i, best, shot, hear);
  }
  let hit = 0;
  const alongX = (b.x > GAP_CORNER && b.x < LENGTH / 2 - GAP_SIDE) || (b.x > LENGTH / 2 + GAP_SIDE && b.x < LENGTH - GAP_CORNER);
  const alongY = b.y > GAP_CORNER && b.y < WIDTH - GAP_CORNER;
  if (alongX && b.y < R) {
    b.y = R;
    hit = Math.max(hit, bounce(b, 0, 1, BOUNCE_RAIL));
  } else if (alongX && b.y > WIDTH - R) {
    b.y = WIDTH - R;
    hit = Math.max(hit, bounce(b, 0, -1, BOUNCE_RAIL));
  }
  if (alongY && b.x < R) {
    b.x = R;
    hit = Math.max(hit, bounce(b, 1, 0, BOUNCE_RAIL));
  } else if (alongY && b.x > LENGTH - R) {
    b.x = LENGTH - R;
    hit = Math.max(hit, bounce(b, -1, 0, BOUNCE_RAIL));
  }
  if (!alongX || !alongY) {
    for (const [jx, jy] of JAWS) {
      const dx = b.x - jx;
      const dy = b.y - jy;
      const d2 = dx * dx + dy * dy;
      if (d2 >= R * R || d2 === 0) continue;
      const d = Math.sqrt(d2);
      b.x = jx + (dx / d) * R;
      b.y = jy + (dy / d) * R;
      hit = Math.max(hit, bounce(b, dx / d, dy / d, BOUNCE_JAW));
    }
  }
  if (hit > 0) {
    if (shot.first !== null) shot.railAfter = true;
    hear?.('rail', hit, i, -1);
  }
}

function pot(b: Ball, i: number, pocket: number, shot: Shot, hear?: Listener) {
  hear?.('pocket', Math.hypot(b.vx, b.vy), i, pocket);
  b.on = false;
  rest(b);
  shot.potted.push(i);
}

/** Advance the table by one step. Returns whether anything is still moving. */
export function step(balls: Ball[], shot: Shot, hear?: Listener): boolean {
  const n = balls.length;
  for (let i = 0; i < n; i++) {
    const b = balls[i];
    if (!b.on || !moving(b)) continue;
    b.x += b.vx * DT;
    b.y += b.vy * DT;
    drag(b);
  }
  for (let i = 0; i < n; i++) {
    const a = balls[i];
    if (!a.on) continue;
    for (let j = i + 1; j < n; j++) {
      const b = balls[j];
      if (!b.on) continue;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      if (dx > 2 * R || dx < -2 * R || dy > 2 * R || dy < -2 * R) continue;
      const d2 = dx * dx + dy * dy;
      if (d2 >= 4 * R * R || d2 === 0) continue;
      if (!moving(a) && !moving(b)) continue;
      const d = Math.sqrt(d2);
      const nx = dx / d;
      const ny = dy / d;
      const closing = (a.vx - b.vx) * nx + (a.vy - b.vy) * ny;
      if (closing > 0) {
        const p = ((1 + BOUNCE_BALL) / 2) * closing;
        a.vx -= p * nx;
        a.vy -= p * ny;
        b.vx += p * nx;
        b.vy += p * ny;
        if (i === 0 && shot.first === null) shot.first = j;
        hear?.('ball', closing, i, j);
      }
      // Never leave two balls overlapping.
      const push = (2 * R - d) / 2;
      a.x -= nx * push;
      a.y -= ny * push;
      b.x += nx * push;
      b.y += ny * push;
    }
  }
  let busy = false;
  for (let i = 0; i < n; i++) {
    const b = balls[i];
    if (!b.on || !moving(b)) continue;
    walls(b, i, shot, hear);
    if (b.on && moving(b)) busy = true;
  }
  return busy;
}

/** Play a strike out until every ball is at rest. */
export function run(balls: Ball[], shot: Shot = newShot()): Shot {
  // A minute of table time is far more than any shot lasts; the cap only guards against a bug.
  for (let i = 0; i < 60 / DT && step(balls, shot); i++);
  for (const b of balls) rest(b);
  return shot;
}

/** Where the cue ball's line of aim first meets something. */
export interface Sight {
  /** Where the cue ball's centre is at that moment. */
  x: number;
  y: number;
  /** The ball it meets, or null for a cushion (or a pocket's mouth). */
  ball: number | null;
  /** Unit direction the struck ball leaves in (ball), or the cue ball rebounds in (cushion). */
  nx: number;
  ny: number;
  /** How full the hit is: 1 dead straight, towards 0 for the thinnest cut. */
  full: number;
}

export function sight(balls: Ball[], angle: number): Sight {
  const c = balls[0];
  const dx = Math.cos(angle);
  const dy = Math.sin(angle);
  let t = Infinity;
  let hit: number | null = null;
  for (let j = 1; j < balls.length; j++) {
    const b = balls[j];
    if (!b.on) continue;
    const mx = b.x - c.x;
    const my = b.y - c.y;
    const along = mx * dx + my * dy;
    if (along <= 0) continue;
    const off2 = mx * mx + my * my - along * along;
    if (off2 >= 4 * R * R) continue;
    const at = along - Math.sqrt(4 * R * R - off2);
    if (at < t) {
      t = Math.max(0, at);
      hit = j;
    }
  }
  // Cushions (the line simply ends at a pocket's mouth).
  let rx = dx;
  let ry = dy;
  let wall = Infinity;
  if (dx > 0) wall = (LENGTH - R - c.x) / dx;
  else if (dx < 0) wall = (R - c.x) / dx;
  let wallY = Infinity;
  if (dy > 0) wallY = (WIDTH - R - c.y) / dy;
  else if (dy < 0) wallY = (R - c.y) / dy;
  if (wallY < wall) {
    wall = wallY;
    ry = -dy;
  } else rx = -dx;
  if (hit !== null && t <= wall) {
    const x = c.x + dx * t;
    const y = c.y + dy * t;
    const nx = (balls[hit].x - x) / (2 * R);
    const ny = (balls[hit].y - y) / (2 * R);
    return { x, y, ball: hit, nx, ny, full: Math.max(0, nx * dx + ny * dy) };
  }
  wall = Math.max(0, wall);
  return { x: c.x + dx * wall, y: c.y + dy * wall, ball: null, nx: rx, ny: ry, full: 1 };
}

/** Whether a ball could be put down at (x, y): on the table and touching no other ball. */
export function fits(balls: Ball[], i: number, x: number, y: number) {
  if (x < R || x > LENGTH - R || y < R || y > WIDTH - R) return false;
  return balls.every((b, j) => j === i || !b.on || (b.x - x) ** 2 + (b.y - y) ** 2 >= 4 * R * R * 1.0001);
}
