import { describe, expect, it } from 'vitest';
import { type Block, type BurrowState, CLEAR, COLS, VIEW, at, bestAngle, fly, isBlock, launch, newGame, sightLine, step } from './rules';

const STRENGTH = !!import.meta.env.STRENGTH;

/** An empty shaft with just the blocks given, as [column, row, number]. */
function shaft(blocks: [number, number, number, Partial<Block>?][], depth = 20): BurrowState {
  const s = newGame('short', 1);
  s.depth = depth;
  s.cells = new Array(depth * COLS).fill(null);
  for (const [c, r, hp, more] of blocks) s.cells[r * COLS + c] = { hp, round: 0, ...more };
  return s;
}

describe('the shaft', () => {
  it('starts with clear rows above the burrow and earth all the way up', () => {
    const s = newGame('medium', 3);
    for (let r = 0; r < CLEAR; r++) for (let c = 0; c < COLS; c++) expect(at(s, c, r)).toBeNull();
    for (let r = CLEAR; r < s.depth; r++) expect(s.cells.slice(r * COLS, (r + 1) * COLS).some(isBlock), `row ${r}`).toBe(true);
  });
  it('deals the same shaft for the same seed', () => {
    expect(newGame('short', 9)).toEqual(newGame('short', 9));
  });
});

describe('a shot', () => {
  it('every knock takes one off a block, and the balls all come home', () => {
    const s = shaft([[3, 5, 99, { pin: true }]]);
    s.balls = 4;
    const f = fly(s, Math.PI / 2);
    expect(f.balls).toHaveLength(4);
    expect(f.balls.every((b) => !b.live)).toBe(true);
    expect((at(s, 3, 5) as Block).hp).toBeLessThan(99);
    expect([s.used, s.shots]).toEqual([1, 11]);
  });
  it('plays the same shot the same way every time', () => {
    const end = () => {
      const s = newGame('short', 4);
      fly(s, 1.1);
      return s;
    };
    expect(end()).toEqual(end());
  });
  it('a block worn down to nothing is gone, and what hung from it falls', () => {
    // A root straight above the burrow with a block hanging on beside it, and another root apart.
    const s = shaft([
      [3, 5, 1, { pin: true }],
      [2, 5, 50],
      [6, 8, 50, { pin: true }],
    ]);
    s.balls = 1;
    const fell: string[] = [];
    fly(s, Math.PI / 2, (kind, c, r) => kind === 'fall' && fell.push(`${c},${r}`));
    expect(at(s, 3, 5)).toBeNull();
    expect(fell).toEqual(['2,5']);
    expect(isBlock(at(s, 6, 8))).toBe(true);
  });
  it('flying through a spare ball or shot picks it up', () => {
    const s = shaft([[3, 8, 99, { pin: true }]]);
    s.cells[5 * COLS + 3] = { item: 'ball' };
    s.cells[6 * COLS + 3] = { item: 'shot' };
    fly(s, Math.PI / 2);
    expect([s.balls, s.shots]).toEqual([6, 12]);
    expect(at(s, 3, 5)).toBeNull();
  });
  it('the view climbs to the lowest earth left, and never back', () => {
    const s = shaft([[0, 9, 99, { pin: true }]]);
    fly(s, Math.PI / 2);
    expect(s.cam).toBe(9 - CLEAR);
  });
  it('earth above the view cannot be reached', () => {
    const s = shaft([[3, VIEW, 5]], 30);
    fly(s, Math.PI / 2);
    expect((at(s, 3, VIEW) as Block).hp).toBe(5);
  });
  it('a ball out through the top wins', () => {
    const s = shaft([], 6);
    fly(s, Math.PI / 2);
    expect([s.over, s.won]).toEqual([true, true]);
  });
  it('out of shots, the dig is over', () => {
    const s = shaft([[3, 5, 9999, { pin: true }]], 40);
    s.shots = 1;
    fly(s, Math.PI / 2);
    expect([s.over, s.won]).toEqual([true, false]);
  });
  it('balls stay inside the shaft', () => {
    const s = newGame('short', 2);
    const f = launch(s, 0.3);
    while (step(s, f)) for (const b of f.balls) if (b.live) expect(b.x > 0 && b.x < COLS && b.y > s.cam).toBe(true);
  });
  it('the sight line starts at the burrow and bends at a bounce', () => {
    const s = shaft([[3, 5, 9, { pin: true }]]);
    const path = sightLine(s, Math.PI / 2);
    expect(path[0][0]).toBeCloseTo(COLS / 2);
    expect(Math.max(...path.map((p) => p[1]))).toBeLessThan(5);
  });
});

describe('the hint', () => {
  it('digs its way out of every length of shaft', () => {
    for (const length of STRENGTH ? (['short', 'medium', 'long'] as const) : (['short'] as const)) {
      for (let seed = 1; seed <= (STRENGTH ? 6 : 2); seed++) {
        const s = newGame(length, seed);
        while (!s.over) fly(s, bestAngle(s, 14));
        expect(s.won, `${length} ${seed}`).toBe(true);
      }
    }
  });
});
