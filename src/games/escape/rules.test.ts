import { describe, expect, it } from 'vitest';
import { spec } from './generate';
import { type EscapeState, type Piece, type Tray, LEVEL_COUNT, ONE_WAY_FROM, decode, exitAt, hint, left, move, newGame, occupancy, reachable, solve, stars, undo } from './rules';
import LEVELS from './levels.json';

/** A tray with just the pieces given, and the gates given. */
function tray(pieces: Partial<Piece>[], gates: Tray['gates'], w = 4, h = 4): EscapeState {
  const ps: Piece[] = pieces.map((p, id) => ({ id, colour: 0, cells: [[0, 0]], x: 0, y: 0, out: false, ...p }));
  return { w, h, gates, stones: [], pieces: ps, level: 0, par: 0, start: ps.map((p) => [p.x, p.y]), moves: 0, history: [], over: false };
}

/** Play the hints until the tray is empty, or give up. */
function playHints(s: EscapeState, limit = 300) {
  for (let i = 0; i < limit && !s.over; i++) {
    const h = hint(s);
    if (!h) return false;
    move(s, h.id, h.to[0], h.to[1]);
  }
  return s.over;
}

const top = { side: 'top' as const, at: 1, len: 2, colour: 0 };

describe('getting out', () => {
  it('leaves through a gate of its own colour that it fits', () => {
    const s = tray([{ cells: [[0, 0], [1, 0]], x: 1, y: 0 }], [top]);
    expect(exitAt(s, s.pieces[0], 1, 0, occupancy(s, 0))).toBe(top);
  });
  it('not through a gate too narrow, of another colour, or one it isn’t at', () => {
    const s = tray([{ cells: [[0, 0], [1, 0]], x: 0, y: 0 }], [top]);
    expect(exitAt(s, s.pieces[0], 0, 0, occupancy(s, 0))).toBeNull();
    expect(exitAt(s, s.pieces[0], 1, 1, occupancy(s, 0))).toBeNull();
    expect(exitAt(s, { ...s.pieces[0], colour: 1 }, 1, 0, occupancy(s, 0))).toBeNull();
  });
  it('not when something sits between part of it and the wall', () => {
    // An L whose foot reaches the top, with something above its other leg.
    const s = tray(
      [
        { cells: [[0, 0], [0, 1], [1, 1]], x: 1, y: 0 },
        { colour: 1, x: 2, y: 0 },
      ],
      [top],
    );
    expect(exitAt(s, s.pieces[0], 1, 0, occupancy(s, 0))).toBeNull();
  });
  it('slides around others, never through them', () => {
    const s = tray([{ x: 0, y: 0 }, { colour: 1, x: 1, y: 0 }, { colour: 1, x: 1, y: 1 }, { colour: 1, x: 0, y: 1 }], [top]);
    expect(reachable(s, s.pieces[0], 0, 0, occupancy(s, 0))).toEqual([[0, 0]]);
  });
  it('a one-way shape only slides, and leaves, the way its arrows point', () => {
    const s = tray([{ cells: [[0, 0], [1, 0]], x: 1, y: 2, axis: 'x' }], [top]);
    expect(reachable(s, s.pieces[0], 1, 2, occupancy(s, 0)).every(([, y]) => y === 2)).toBe(true);
    expect(exitAt(s, s.pieces[0], 1, 0, occupancy(s, 0))).toBeNull();
    expect(exitAt(s, { ...s.pieces[0], axis: 'y' }, 1, 0, occupancy(s, 0))).toBe(top);
  });
});

describe('the solver', () => {
  it('counts the moves that only make room', () => {
    // Red sits under blue's gate and blue sits under red's: one has to step aside first.
    const s = tray(
      [
        { x: 0, y: 1 },
        { colour: 1, x: 0, y: 0 },
      ],
      [
        { side: 'top', at: 0, len: 1, colour: 0 },
        { side: 'bottom', at: 0, len: 1, colour: 1 },
      ],
      3,
      2,
    );
    const sol = solve(s)!;
    expect(sol.shifts).toBe(1);
    expect(sol.moves).toHaveLength(3);
  });
  it('knows a tray that can’t be emptied', () => {
    const s = tray([{ x: 0, y: 0, colour: 1 }], [top]);
    expect(solve(s)).toBeNull();
  });
});

describe('the levels', () => {
  const pack = LEVELS as unknown as Parameters<typeof decode>[0][];
  it('are all there, every shape in the tray, nothing overlapping', () => {
    expect(LEVEL_COUNT).toBe(100);
    for (const l of pack) {
      const t = decode(l);
      expect([...occupancy(t)].filter((v) => v >= 0)).toHaveLength(t.pieces.reduce((n, p) => n + p.cells.length, 0));
      for (const g of t.gates) expect(t.pieces.some((p) => p.colour === g.colour)).toBe(true);
    }
  });
  it('each needs just the shifts it says, close to what its place on the ladder asks', () => {
    pack.forEach((l, i) => {
      const sol = solve(decode(l), 300000);
      expect(sol?.shifts, `level ${i + 1}`).toBe(l[5]);
      const [lo, hi] = spec(i + 1).shifts;
      expect(l[5], `level ${i + 1}`).toBeGreaterThanOrEqual(lo - 1);
      expect(l[5], `level ${i + 1}`).toBeLessThanOrEqual(hi + 1);
    });
  }, 60000);
  it('get harder as they go', () => {
    const mean = (a: number, b: number) => pack.slice(a - 1, b).reduce((n, l) => n + l[5], 0) / (b - a + 1);
    expect(mean(1, 20)).toBeLessThan(mean(21, 50));
    expect(mean(21, 50)).toBeLessThan(mean(51, 80));
    expect(mean(51, 80)).toBeLessThan(mean(81, 100));
    expect(ONE_WAY_FROM).toBe(21);
    // …and once they've arrived, most levels have some.
    const later = pack.slice(20);
    expect(later.filter((l) => l[4].some((p) => p[4])).length).toBeGreaterThan(later.length * 0.8);
  });
  it('carry on past the last one, mirrored, still solvable', () => {
    for (const level of [LEVEL_COUNT + 1, LEVEL_COUNT + 31]) {
      const s = newGame(level);
      expect(solve(s, 300000)?.shifts).toBe(s.par - s.pieces.length);
    }
  });
});

describe('play', () => {
  it('counts moves, takes them back, and brings a piece back in', () => {
    const s = tray([{ x: 0, y: 2 }, { x: 3, y: 3 }], [top]);
    expect(move(s, 0, 1, 1)).toBeNull();
    expect(move(s, 0, 1, 0)).not.toBeNull();
    expect([s.moves, left(s)]).toEqual([2, 1]);
    expect(undo(s)).toBe(0);
    expect([s.pieces[0].out, s.pieces[0].x, s.pieces[0].y, s.moves]).toEqual([false, 1, 1, 1]);
  });
  it('three stars at par, fewer over it', () => {
    const s = newGame(10);
    s.moves = s.par;
    expect(stars(s)).toBe(3);
    s.moves = s.par + 2;
    expect(stars(s)).toBe(2);
    s.moves = s.par + 20;
    expect(stars(s)).toBe(1);
  });
  it('following the hints clears a level in par, and still clears it after a mess', () => {
    for (const level of [3, 12, 40, 75]) {
      const s = newGame(level);
      expect(playHints(s), `level ${level}`).toBe(true);
      expect(s.moves, `level ${level}`).toBe(s.par);
      const m = newGame(level);
      for (let i = 0; i < 20; i++) {
        const p = m.pieces[(i * 7) % m.pieces.length];
        if (p.out) continue;
        const spots = reachable(m, p, p.x, p.y, occupancy(m, p.id));
        const [x, y] = spots[(i * 13) % spots.length];
        move(m, p.id, x, y);
      }
      expect(playHints(m), `messed level ${level}`).toBe(true);
    }
  });
});
