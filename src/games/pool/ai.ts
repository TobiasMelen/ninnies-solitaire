import { type Ball, GAP_CORNER, LENGTH, POCKETS, R, WIDTH, fits } from './physics';
import { type Opponent, type PoolState, canPlace, clone, legalTargets, playShot } from './rules';

/**
 * Pool opponents. They look for pots the way a player does: for each ball they may hit and each
 * pocket, the spot the cue ball must reach to send it there; then they play the likeliest few out
 * in their heads (the table's physics is exact, so what they imagine is what would happen) and
 * keep the best. What separates the levels is how steady the hand is, and how many shots and how
 * far ahead they look.
 */
export interface Skill {
  /** How far off the cue goes, in radians (spread of a bell curve). */
  aim: number;
  /** Likewise for power, as a share of it. */
  touch: number;
  /** How many candidate shots are played out before choosing. */
  look: number;
  /** Weighs what the table would offer next (a good leave for itself, a poor one for you). */
  plans: boolean;
}

export const SKILLS: Record<Exclude<Opponent, 'solo'>, Skill> = {
  easy: { aim: 0.07, touch: 0.15, look: 3, plans: false },
  medium: { aim: 0.022, touch: 0.08, look: 10, plans: false },
  hard: { aim: 0.005, touch: 0.03, look: 28, plans: true },
};
/** The Hint Bunny: sees it all and shows the shot as it should be played. */
export const ADVISOR: Skill = { aim: 0, touch: 0, look: 28, plans: true };

export interface Plan {
  angle: number;
  power: number;
  /** Cue ball in hand: where to put it first. */
  place?: { x: number; y: number };
}

/** Where to aim a ball at each pocket: a little inside the mouth. */
const MOUTHS = POCKETS.map((p) => (p.side ? { x: p.x, y: p.y === 0 ? R * 0.2 : WIDTH - R * 0.2 } : { x: p.x === 0 ? R * 0.9 : LENGTH - R * 0.9, y: p.y === 0 ? R * 0.9 : WIDTH - R * 0.9 }));

/** Whether any ball (other than those named) lies in the way of a ball rolling from a to b. */
function blocked(balls: Ball[], ax: number, ay: number, bx: number, by: number, skip: number[]) {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy || 1;
  return balls.some((b, i) => {
    if (!b.on || skip.includes(i)) return false;
    const t = Math.max(0, Math.min(1, ((b.x - ax) * dx + (b.y - ay) * dy) / len2));
    return (b.x - ax - dx * t) ** 2 + (b.y - ay - dy * t) ** 2 < 4 * R * R * 0.98;
  });
}

interface Candidate extends Plan {
  /** How makeable it looks, 0–1. */
  ease: number;
}

/** Every pot on offer from where the cue ball is (or could be put), easiest first. */
function pots(s: PoolState, targets: number[]): Candidate[] {
  const found: Candidate[] = [];
  const cue = s.balls[0];
  for (const n of targets) {
    const t = s.balls[n];
    MOUTHS.forEach((m, p) => {
      const toPocket = Math.hypot(m.x - t.x, m.y - t.y);
      const px = (m.x - t.x) / toPocket;
      const py = (m.y - t.y) / toPocket;
      // A middle pocket only takes a ball coming at it fairly square.
      if (POCKETS[p].side && Math.abs(py) < 0.45) return;
      if (blocked(s.balls, t.x, t.y, m.x, m.y, [0, n])) return;
      // The cue ball must arrive here, touching the ball on the far side from the pocket.
      const gx = t.x - px * 2 * R;
      const gy = t.y - py * 2 * R;
      const spots: { x: number; y: number }[] = [];
      if (s.inHand && !s.breaking) {
        // In hand: straight behind the shot, a comfortable distance back.
        for (const back of [0.3, 0.18, 0.45]) {
          const x = gx - px * back;
          const y = gy - py * back;
          if (canPlace(s, x, y)) {
            spots.push({ x, y });
            break;
          }
        }
      } else spots.push({ x: cue.x, y: cue.y });
      for (const c of spots) {
        const toGhost = Math.hypot(gx - c.x, gy - c.y);
        if (toGhost < 1e-6) continue;
        const ax = (gx - c.x) / toGhost;
        const ay = (gy - c.y) / toGhost;
        const cut = ax * px + ay * py;
        if (cut < 0.26) continue;
        if (blocked(s.balls, c.x, c.y, gx, gy, [0, n])) continue;
        // The ball must still be rolling when it gets there; a thin cut passes on little speed.
        const need = (0.16 + 0.34 * Math.sqrt(toPocket) + 0.1 * toGhost) / Math.max(0.3, cut);
        const ease = (cut * cut) / (1 + 1.2 * toPocket + 0.5 * toGhost);
        for (const k of [1, 1.45]) {
          found.push({ angle: Math.atan2(ay, ax), power: Math.min(1, need * k), place: s.inHand && !s.breaking ? c : undefined, ease: ease * (k === 1 ? 1 : 0.97) });
        }
      }
    });
  }
  return found.sort((a, b) => b.ease - a.ease);
}

/** The best the shooter in `s` has on, as a rough 0–1. */
const offer = (s: PoolState) => (s.over ? 0 : (pots(s, legalTargets(s))[0]?.ease ?? 0));

/** Play a plan out on a copy of the table and say how well it turned out. */
function judge(s: PoolState, plan: Plan, skill: Skill): number {
  const next = clone(s);
  const me = s.turn;
  if (plan.place) Object.assign(next.balls[0], plan.place);
  const out = playShot(next, plan.angle, plan.power);
  if (next.over) return next.winner === me ? 1000 : -1000;
  if (out.foul) return -100;
  const leave = skill.plans ? offer(next) : 0;
  // Potted and still at the table: all the better with something on next. Missed: all the
  // better if the other player is left with nothing.
  if (next.turn === me) return 50 + out.potted.length * 5 + leave * 30;
  return -5 - leave * 30;
}

/** A bell-curve wobble, about ±1. */
const wobble = (rand: () => number) => (rand() + rand() + rand() - 1.5) * 1.15;

export function choosePlan(s: PoolState, skill: Skill, rand: () => number = Math.random): Plan {
  const targets = legalTargets(s);
  const cue = s.balls[0];
  let best: Plan | null = null;
  let score = -Infinity;
  const consider = (plan: Plan) => {
    const got = judge(s, plan, skill);
    if (got > score) {
      score = got;
      best = plan;
    }
  };

  if (s.breaking) {
    // Hard at the front ball, from a little off centre.
    const front = targets.reduce((a, b) => (s.balls[b].x < s.balls[a].x ? b : a));
    const place = { x: cue.x, y: WIDTH / 2 + (rand() < 0.5 ? -1 : 1) * 0.12 };
    const from = canPlace(s, place.x, place.y) ? place : { x: cue.x, y: cue.y };
    best = { angle: Math.atan2(s.balls[front].y - from.y, s.balls[front].x - from.x), power: 0.96, place: from };
  } else {
    for (const c of pots(s, targets).slice(0, skill.look)) consider(c);
    if (score < 0) {
      // Nothing to pot: at least hit a legal ball, straight at it or off a cushion, softly
      // enough to stay out of trouble.
      const from = s.inHand ? safeSpot(s) : undefined;
      const at = from ?? cue;
      for (const n of targets) {
        const to = Math.atan2(s.balls[n].y - at.y, s.balls[n].x - at.x);
        for (const off of [0, 0.012, -0.012]) for (const power of [0.3, 0.5]) consider({ angle: to + off, power, place: from });
      }
      if (score < -50) for (let k = 0; k < 48; k++) for (const power of [0.35, 0.6]) consider({ angle: (k / 48) * Math.PI * 2, power, place: from });
    }
  }

  const plan: Plan = best ?? { angle: 0, power: 0.4 };
  return { ...plan, angle: plan.angle + wobble(rand) * skill.aim, power: Math.max(0.05, Math.min(1, plan.power * (1 + wobble(rand) * skill.touch))) };
}

/** With the cue ball in hand and no pot on: somewhere free near the middle of the table. */
function safeSpot(s: PoolState) {
  for (let k = 0; k < 40; k++) {
    const x = LENGTH / 2 + Math.cos(k * 2.4) * k * 0.02;
    const y = WIDTH / 2 + Math.sin(k * 2.4) * k * 0.01;
    if (fits(s.balls, 0, x, y) && x > GAP_CORNER && x < LENGTH - GAP_CORNER) return { x, y };
  }
  return undefined;
}
