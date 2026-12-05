import { describe, expect, it } from 'vitest';
import { mulberry32 } from '../../core/cards';
import { SKILLS, choosePlan } from './ai';
import { LENGTH, R, WIDTH, ball, run, sight, strike } from './physics';
import { type PoolState, groupOf, legalTargets, newGame, playShot, resolve } from './rules';

const STRENGTH = !!import.meta.env.STRENGTH;

/** A table with only the cue ball and the balls given (number → place); the break already played. */
function table(variant: 'eight' | 'nine', cue: [number, number], put: Record<number, [number, number]>, opponent: PoolState['opponent'] = 'medium'): PoolState {
  const s = newGame(variant, opponent, 1);
  s.balls.forEach((b) => (b.on = false));
  Object.assign(s.balls[0], { x: cue[0], y: cue[1], on: true });
  for (const [n, [x, y]] of Object.entries(put)) Object.assign(s.balls[Number(n)], { x, y, on: true });
  s.breaking = false;
  s.inHand = false;
  return s;
}

describe('the table', () => {
  it('a ball struck along the table comes to rest on it', () => {
    const balls = [ball(0.3, 0.5)];
    strike(balls, 0, 0.5);
    run(balls);
    expect(balls[0].on).toBe(true);
    expect(balls[0].vx).toBe(0);
    expect(balls[0].x).toBeGreaterThan(R);
    expect(balls[0].x).toBeLessThan(LENGTH - R);
  });
  it('a full hit sends the ball straight on and leaves the cue ball following a little', () => {
    const balls = [ball(0.4, 0.5), ball(1, 0.5)];
    strike(balls, 0, 0.35);
    const shot = run(balls);
    expect(shot.first).toBe(1);
    expect(balls[1].y).toBeCloseTo(0.5, 3);
    expect(balls[0].x).toBeGreaterThan(1 - 2 * R);
    expect(balls[0].x).toBeLessThan(balls[1].on ? balls[1].x : LENGTH);
  });
  it('a ball rolled into a corner drops', () => {
    const balls = [ball(0.5, 0.5)];
    strike(balls, Math.atan2(-0.5, -0.5), 0.5);
    expect(run(balls).potted).toEqual([0]);
  });
  it('plays the same shot the same way every time', () => {
    const end = () => {
      const s = newGame('eight', 'medium', 7);
      strike(s.balls, 0.01, 1);
      run(s.balls);
      return s.balls.map((b) => [b.x, b.y, b.on]);
    };
    expect(end()).toEqual(end());
  });
  it('the sight line finds the ball in the way', () => {
    const balls = [ball(0.4, 0.5), ball(1, 0.5), ball(1.4, 0.5)];
    const hit = sight(balls, 0);
    expect(hit.ball).toBe(1);
    expect(hit.x).toBeCloseTo(1 - 2 * R, 6);
    expect(hit.full).toBeCloseTo(1, 6);
    expect(sight(balls, Math.PI / 2).ball).toBeNull();
  });
  it('racks never leave a ball off the table or touching another', () => {
    for (const v of ['eight', 'nine'] as const) {
      const s = newGame(v, 'solo', 3);
      expect(s.balls).toHaveLength(v === 'eight' ? 16 : 10);
      s.balls.forEach((a, i) => s.balls.forEach((b, j) => i < j && expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeGreaterThan(2 * R)));
    }
  });
});

describe('eight-ball', () => {
  it('racks the 8 in the middle with a solid and a stripe at the back corners', () => {
    const s = newGame('eight', 'medium', 11);
    const back = s.balls.map((b, n) => ({ n, ...b })).filter((b) => b.n > 0).sort((a, b) => b.x - a.x).slice(0, 5).sort((a, b) => a.y - b.y);
    expect(new Set([groupOf(back[0].n), groupOf(back[4].n)])).toEqual(new Set(['solid', 'stripe']));
    expect(s.balls[8].y).toBeCloseTo(WIDTH / 2, 2);
  });
  it('the first ball down after the break settles the groups, and the shooter goes on', () => {
    const s2 = table('eight', [1, 0.5], { 3: [1.5, 0.5], 8: [0.5, 0.5], 12: [0.3, 0.2] });
    const got = resolve(s2, { first: 3, potted: [3], railAfter: false }, legalTargets(s2));
    expect(got).toMatchObject({ foul: null, keep: true, took: 'solid' });
    expect(s2.groups).toEqual(['solid', 'stripe']);
    expect(s2.turn).toBe(0);
  });
  it('hitting the other group first is a foul and hands over the cue ball', () => {
    const s = table('eight', [1, 0.5], { 3: [1.5, 0.5], 8: [0.5, 0.5], 12: [0.3, 0.2] });
    s.groups = ['solid', 'stripe'];
    expect(legalTargets(s)).toEqual([3]);
    const out = resolve(s, { first: 12, potted: [], railAfter: true }, legalTargets(s));
    expect(out.foul).toBe('wrongBall');
    expect(s.turn).toBe(1);
    expect(s.inHand).toBe(true);
  });
  it('a shot where nothing drops or reaches a cushion is a foul', () => {
    const s = table('eight', [1, 0.5], { 3: [1.5, 0.5], 8: [0.5, 0.5] });
    expect(resolve(s, { first: 3, potted: [], railAfter: false }, legalTargets(s)).foul).toBe('noRail');
  });
  it('the 8 wins once your group is gone, and loses before', () => {
    const early = table('eight', [1, 0.5], { 3: [1.5, 0.5], 8: [0.5, 0.5], 12: [0.3, 0.2] });
    early.groups = ['solid', 'stripe'];
    resolve(early, { first: 3, potted: [8], railAfter: true }, legalTargets(early));
    expect([early.over, early.winner]).toEqual([true, 1]);

    const last = table('eight', [1, 0.5], { 8: [0.5, 0.5], 12: [0.3, 0.2] });
    last.groups = ['solid', 'stripe'];
    expect(legalTargets(last)).toEqual([8]);
    resolve(last, { first: 8, potted: [8], railAfter: false }, legalTargets(last));
    expect([last.over, last.winner]).toEqual([true, 0]);

    const scratch = table('eight', [1, 0.5], { 8: [0.5, 0.5], 12: [0.3, 0.2] });
    scratch.groups = ['solid', 'stripe'];
    resolve(scratch, { first: 8, potted: [8, 0], railAfter: false }, legalTargets(scratch));
    expect(scratch.winner).toBe(1);
  });
  it('the 8 down on the break goes back on the table', () => {
    const s = newGame('eight', 'medium', 2);
    const out = resolve(s, { first: 1, potted: [8], railAfter: true }, legalTargets(s));
    expect(out.respotted).toEqual([8]);
    expect(s.balls[8].on).toBe(true);
    expect(s.over).toBe(false);
  });
  it('a scratch puts the cue ball back, in hand for the other player', () => {
    const s = table('eight', [1, 0.5], { 3: [1.5, 0.5], 8: [0.5, 0.5] });
    s.balls[0].on = false;
    const out = resolve(s, { first: 3, potted: [0], railAfter: true }, legalTargets(s));
    expect(out.foul).toBe('scratch');
    expect(s.balls[0].on).toBe(true);
    expect([s.turn, s.inHand]).toEqual([1, true]);
  });
});

describe('nine-ball', () => {
  it('racks a diamond with the 1 in front and the 9 in the middle', () => {
    const s = newGame('nine', 'medium', 5);
    const xs = s.balls.slice(1).map((b) => b.x);
    expect(s.balls[1].x).toBe(Math.min(...xs));
    expect(s.balls[9].y).toBeCloseTo(WIDTH / 2, 3);
  });
  it('the lowest ball must be hit first', () => {
    const s = table('nine', [1, 0.5], { 2: [1.5, 0.5], 5: [0.5, 0.5], 9: [0.3, 0.2] });
    expect(legalTargets(s)).toEqual([2]);
    expect(resolve(s, { first: 5, potted: [], railAfter: true }, legalTargets(s)).foul).toBe('wrongBall');
  });
  it('the 9 wins at any time off a legal hit, and comes back after a foul', () => {
    const s = table('nine', [1, 0.5], { 2: [1.5, 0.5], 9: [0.3, 0.2] });
    resolve(s, { first: 2, potted: [9], railAfter: false }, legalTargets(s));
    expect([s.over, s.winner]).toEqual([true, 0]);

    const f = table('nine', [1, 0.5], { 2: [1.5, 0.5], 9: [0.3, 0.2] });
    f.balls[9].on = false;
    const out = resolve(f, { first: 9, potted: [9], railAfter: false }, [2]);
    expect(out.respotted).toEqual([9]);
    expect([f.over, f.balls[9].on, f.turn]).toEqual([false, true, 1]);
  });
  it('alone, the turn never passes', () => {
    const s = table('nine', [1, 0.5], { 2: [1.5, 0.5], 9: [0.3, 0.2] }, 'solo');
    resolve(s, { first: null, potted: [], railAfter: false }, legalTargets(s));
    expect([s.turn, s.inHand, s.fouls[0]]).toEqual([0, true, 1]);
  });
});

describe('opponents', () => {
  it('sink a ball sitting in front of a pocket', () => {
    const s = table('nine', [1, 0.5], { 1: [1.8, 0.82], 9: [0.3, 0.2] });
    s.turn = 1;
    const plan = choosePlan(s, { ...SKILLS.hard, aim: 0, touch: 0 }, mulberry32(1));
    const out = playShot(s, plan.angle, plan.power);
    expect(out.foul).toBeNull();
    expect(out.potted).toContain(1);
    expect(s.turn).toBe(1);
  });
  it('play whole games to a finish, both kinds', () => {
    for (const variant of ['eight', 'nine'] as const) {
      for (let seed = 1; seed <= (STRENGTH ? 12 : 2); seed++) {
        const rand = mulberry32(seed);
        const s = newGame(variant, 'medium', seed);
        for (let n = 0; !s.over && n < 400; n++) {
          const plan = choosePlan(s, SKILLS[s.turn ? 'hard' : 'easy'], rand);
          if (plan.place) Object.assign(s.balls[0], plan.place);
          playShot(s, plan.angle, plan.power);
          expect(s.balls[0].on).toBe(true);
        }
        expect(s.over, `${variant} ${seed}`).toBe(true);
      }
    }
  });
});
