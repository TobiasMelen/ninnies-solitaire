import { mulberry32, shuffle } from '../../core/cards';
import { type Ball, LENGTH, R, type Shot, WIDTH, ball, fits, newShot, run, strike } from './physics';

/**
 * Eight-ball and nine-ball, against one opponent or alone. Ball 0 is the cue ball; in eight-ball
 * 1–7 are the solids, 9–15 the stripes. Pure: a game is its state, a shot changes it.
 *
 * The rules are the pub-friendly core of the standard ones: you must hit a legal ball first and
 * something must then drop or reach a cushion; a foul gives the other player the cue ball in
 * hand anywhere. Nothing is called, and there is no push-out or three-foul rule.
 */

export type Variant = 'eight' | 'nine';
export type Opponent = 'solo' | 'easy' | 'medium' | 'hard';
export type Group = 'solid' | 'stripe';
export type Foul = 'scratch' | 'noHit' | 'wrongBall' | 'noRail';

export interface PoolState {
  variant: Variant;
  opponent: Opponent;
  seed: number;
  balls: Ball[];
  /** Whose shot: 0 is you (always, when playing alone). */
  turn: number;
  /** Eight-ball: each player's group once the table is no longer open. */
  groups: [Group, Group] | null;
  /** The next shot is the break. */
  breaking: boolean;
  /** The shooter may put the cue ball down first (behind the head string for the break). */
  inHand: boolean;
  /** Balls each player has pocketed. */
  potted: [number[], number[]];
  shots: [number, number];
  fouls: [number, number];
  over: boolean;
  winner: number | null;
}

/** What a shot came to, for the table to announce. */
export interface Outcome {
  foul: Foul | null;
  potted: number[];
  /** The shooter goes again. */
  keep: boolean;
  /** Eight-ball: the shooter just took this group. */
  took: Group | null;
  /** Balls put back on the foot spot. */
  respotted: number[];
}

export const HEAD = { x: LENGTH / 4, y: WIDTH / 2 };
export const FOOT = { x: (LENGTH * 3) / 4, y: WIDTH / 2 };

export const groupOf = (n: number): Group | null => (n >= 1 && n <= 7 ? 'solid' : n >= 9 ? 'stripe' : null);

export function newGame(variant: Variant, opponent: Opponent, seed: number): PoolState {
  const rand = mulberry32(seed);
  const balls: Ball[] = [ball(HEAD.x, HEAD.y)];
  // A hair of space between racked balls, each a touch out of true, so breaks vary.
  const gap = 2 * R * 1.004;
  const off = () => (rand() - 0.5) * R * 0.004;
  const put = (n: number, row: number, k: number, inRow: number) => {
    balls[n] = ball(FOOT.x + row * gap * (Math.sqrt(3) / 2) + off(), FOOT.y + (k - (inRow - 1) / 2) * gap + off());
  };
  if (variant === 'nine') {
    // A diamond: the 1 in front, the 9 in the middle.
    const rest = shuffle([2, 3, 4, 5, 6, 7, 8], rand);
    const rows = [1, 2, 3, 2, 1];
    rows.forEach((count, row) => {
      for (let k = 0; k < count; k++) put(row === 0 ? 1 : row === 2 && k === 1 ? 9 : rest.pop()!, row, k, count);
    });
  } else {
    // A triangle: the 8 in the middle, a solid and a stripe in the back corners.
    const solids = shuffle([1, 2, 3, 4, 5, 6, 7], rand);
    const stripes = shuffle([9, 10, 11, 12, 13, 14, 15], rand);
    const corners = rand() < 0.5 ? [solids.pop()!, stripes.pop()!] : [stripes.pop()!, solids.pop()!];
    const rest = shuffle([...solids, ...stripes], rand);
    for (let row = 0; row < 5; row++) {
      for (let k = 0; k <= row; k++) {
        const n = row === 2 && k === 1 ? 8 : row === 4 && k === 0 ? corners[0] : row === 4 && k === 4 ? corners[1] : rest.pop()!;
        put(n, row, k, row + 1);
      }
    }
  }
  return { variant, opponent, seed, balls, turn: 0, groups: null, breaking: true, inHand: true, potted: [[], []], shots: [0, 0], fouls: [0, 0], over: false, winner: null };
}

const left = (s: PoolState, pick: (n: number) => boolean) => s.balls.flatMap((b, n) => (n > 0 && b.on && pick(n) ? [n] : []));

/** The balls the shooter may hit first. */
export function legalTargets(s: PoolState): number[] {
  if (s.breaking) return left(s, () => true);
  if (s.variant === 'nine') return left(s, () => true).slice(0, 1);
  const group = s.groups?.[s.turn] ?? null;
  // Open table (or alone, where every ball is yours): anything but the 8, until only it is left.
  const mine = left(s, (n) => n !== 8 && (!group || groupOf(n) === group));
  return mine.length ? mine : [8];
}

/** How many balls a player still has to pocket (the 8 or 9 included). */
export function remaining(s: PoolState, player: number): number {
  if (s.variant === 'nine') return left(s, () => true).length;
  const group = s.groups?.[player] ?? null;
  return left(s, (n) => n === 8 || !group || groupOf(n) === group).length;
}

/** Where the cue ball may be put down when in hand. */
export function canPlace(s: PoolState, x: number, y: number) {
  if (s.breaking && x > HEAD.x) return false;
  return fits(s.balls, 0, x, y);
}

/** Put a ball back on the foot spot, or as near behind it as there's room. */
function spot(s: PoolState, n: number, from = FOOT.x, to = LENGTH - R) {
  const b = s.balls[n];
  b.on = true;
  b.y = FOOT.y;
  const dir = Math.sign(to - from) || 1;
  for (let x = from; dir * (to - x) >= 0; x += dir * R * 0.25) {
    if (fits(s.balls, n, x, b.y)) return void (b.x = x);
  }
  // No room behind the spot: in front of it, then.
  if (dir > 0) return spot(s, n, FOOT.x, R);
  b.x = from;
}

/**
 * Judge a finished shot: `targets` are the balls that were legal to hit first (taken before the
 * strike), `shot` what the table saw.
 */
export function resolve(s: PoolState, shot: Shot, targets: number[]): Outcome {
  const me = s.turn;
  const solo = s.opponent === 'solo';
  const wasBreak = s.breaking;
  s.breaking = false;
  s.inHand = false;
  s.shots[me]++;
  const scratch = shot.potted.includes(0);
  const potted = shot.potted.filter((n) => n !== 0);
  let foul: Foul | null = null;
  if (scratch) foul = 'scratch';
  else if (shot.first === null) foul = 'noHit';
  else if (!targets.includes(shot.first)) foul = 'wrongBall';
  else if (!wasBreak && !potted.length && !shot.railAfter) foul = 'noRail';

  const out: Outcome = { foul, potted, keep: false, took: null, respotted: [] };
  s.potted[me].push(...potted);
  const win = (who: number) => {
    s.over = true;
    s.winner = who;
  };

  if (s.variant === 'nine') {
    if (potted.includes(9)) {
      if (!foul) win(me);
      else {
        spot(s, 9);
        out.respotted.push(9);
      }
    }
    out.keep = !foul && potted.length > 0;
  } else {
    if (potted.includes(8)) {
      if (wasBreak) {
        spot(s, 8);
        out.respotted.push(8);
      } else if (!foul && targets.length === 1 && targets[0] === 8) win(me);
      // The 8 down early, or with a foul, loses the game.
      else win(solo ? -1 : 1 - me);
    }
    const others = potted.filter((n) => n !== 8);
    const group = s.groups?.[me] ?? null;
    if (group) out.keep = !foul && others.some((n) => groupOf(n) === group);
    else {
      out.keep = !foul && others.length > 0;
      // The first ball down after the break settles who has what.
      if (out.keep && !wasBreak && !solo) {
        const mine = groupOf(others[0])!;
        const theirs: Group = mine === 'solid' ? 'stripe' : 'solid';
        s.groups = me === 0 ? [mine, theirs] : [theirs, mine];
        out.took = mine;
      }
    }
  }

  if (foul) s.fouls[me]++;
  if (scratch) {
    const c = s.balls[0];
    c.on = true;
    c.y = HEAD.y;
    for (c.x = HEAD.x; !fits(s.balls, 0, c.x, c.y) && c.x > R * 2; c.x -= R * 0.25);
  }
  if (!s.over) {
    if (foul) s.inHand = true;
    if (!out.keep && !solo) s.turn = 1 - me;
  }
  return out;
}

/** Strike, let the table settle and judge it, all at once (for opponents thinking, and tests). */
export function playShot(s: PoolState, angle: number, power: number): Outcome {
  const targets = legalTargets(s);
  strike(s.balls, angle, power);
  return resolve(s, run(s.balls, newShot()), targets);
}

export const clone = (s: PoolState): PoolState => ({
  ...s,
  balls: s.balls.map((b) => ({ ...b })),
  groups: s.groups && [...s.groups],
  potted: [[...s.potted[0]], [...s.potted[1]]],
  shots: [...s.shots],
  fouls: [...s.fouls],
});
