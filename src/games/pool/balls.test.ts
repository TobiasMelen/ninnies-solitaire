import { describe, expect, it } from 'vitest';
import { type Quat, faceUp, roll } from './balls';

/** How far `q` has turned about the x axis from `from`, by the change in its x part's angle. */
const about = (q: Quat) => 2 * Math.atan2(q[1], q[0]);

describe('balls settling number up', () => {
  it('ends showing a number straight up', () => {
    const q: Quat = [1, 0, 0, 0];
    roll(q, 0.6, 0.8, 1.1);
    for (let i = 0; i < 400 && faceUp(q, 0.1, 0.6, 0.8, 0.1) > 0; i++);
    expect(Math.max(Math.abs(q[0]), Math.abs(q[1]))).toBeCloseTo(1, 9);
  });
  it('never turns back against the roll: it goes on round instead', () => {
    // Rolled 20° about x past number-up: the short way home is back; it must go on forwards.
    const q: Quat = [1, 0, 0, 0];
    roll(q, 1, 0, (20 * Math.PI) / 180);
    let last = about(q);
    let turned = 0;
    for (let i = 0; i < 2000; i++) {
      const left = faceUp(q, 0.05, 1, 0, 0.05);
      const now = about(q);
      const step = ((now - last + 3 * Math.PI) % (2 * Math.PI)) - Math.PI;
      expect(step).toBeGreaterThanOrEqual(-1e-9);
      turned += step;
      last = now;
      if (left === 0) break;
    }
    // On to the number on the other side: 160° further, not 20° back.
    expect((turned * 180) / Math.PI).toBeCloseTo(160, 0);
  });
});
