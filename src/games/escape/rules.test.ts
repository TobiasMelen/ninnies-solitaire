import { describe, expect, it, vi } from 'vitest';
import { type EscapeState, type LevelData, type Piece, type Tray, LEVEL_COUNT, ONE_WAY_FROM, decode, exitAt, fromData, hint, left, loadLevel, move, occupancy, reachable, solve, source, stars, undo } from './rules';

/** The thorough checks (every level solved and replayed, hints through hard levels) are slow: `npm run test:strength`. */
const STRENGTH = !!import.meta.env.STRENGTH;

const CHUNKS = import.meta.glob<LevelData[]>('./levels/[0-9]*.json', { eager: true, import: 'default' });
const pack: LevelData[] = Object.keys(CHUNKS)
  .sort()
  .flatMap((k) => CHUNKS[k]);
const level = (n: number) => fromData(n, pack[n - 1]);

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
  it('are all there, in chunks of a hundred, every shape in the tray, nothing overlapping', () => {
    expect(pack).toHaveLength(LEVEL_COUNT);
    for (const k of Object.keys(CHUNKS).sort().slice(0, -1)) expect(CHUNKS[k]).toHaveLength(100);
    for (const l of pack) {
      const t = decode(l);
      expect([...occupancy(t)].filter((v) => v >= 0)).toHaveLength(t.pieces.reduce((n, p) => n + p.cells.length, 0));
      for (const g of t.gates) expect(t.pieces.some((p) => p.colour === g.colour)).toBe(true);
    }
  });
  it('need just the shifts the level maker (in Rust) says, by this solver too', () => {
    // The early ones (quick to solve); with STRENGTH, the first two hundred and a sample of the rest.
    const upTo = STRENGTH ? pack.length : 40;
    for (let i = 0; i < upTo; i += i < 200 ? 1 : 23) {
      expect(solve(decode(pack[i]), 400000)?.shifts, `level ${i + 1}`).toBe(pack[i][5]);
    }
  }, 300000);
  it('each come with a plan that empties the tray, by the rules, in the fewest moves', () => {
    pack.forEach((_, i) => {
      if (!STRENGTH && i % 50) return;
      const s = level(i + 1);
      expect(s.plan, `level ${i + 1}`).toHaveLength(s.par);
      for (const m of s.plan!) {
        const p = s.pieces[m.id];
        const spots = reachable(s, p, p.x, p.y, occupancy(s, p.id));
        expect(spots.some(([x, y]) => x === m.x && y === m.y), `level ${i + 1}: shape ${m.id} can reach ${m.x},${m.y}`).toBe(true);
        move(s, m.id, m.x, m.y);
      }
      expect(s.over, `level ${i + 1}`).toBe(true);
    });
  });
  it('get harder as they go', () => {
    const mean = (a: number, b: number) => pack.slice(a - 1, b).reduce((n, l) => n + l[5], 0) / (b - a + 1);
    expect(mean(1, 20)).toBeLessThan(mean(21, 50));
    expect(mean(21, 50)).toBeLessThan(mean(51, 80));
    expect(mean(51, 80)).toBeLessThan(mean(81, 100));
    if (LEVEL_COUNT >= 1000) expect(mean(101, 300)).toBeLessThan(mean(800, 1000));
    if (LEVEL_COUNT >= 3000) expect(mean(800, 1000)).toBeLessThan(mean(2800, 3000));
  });
  it('bring in one-way shapes at 21, and keep them in the mix', () => {
    expect(ONE_WAY_FROM).toBe(21);
    expect(pack.slice(0, 20).some((l) => l[4].some((p) => p[4]))).toBe(false);
    const later = pack.slice(20);
    expect(later.filter((l) => l[4].some((p) => p[4])).length).toBeGreaterThan(later.length * 0.8);
  });
  it('carry on past the last one, mirrored, still solvable', () => {
    for (const n of [LEVEL_COUNT + 1, LEVEL_COUNT + 31]) {
      const { index, mirrored } = source(n);
      const s = fromData(n, pack[index], mirrored);
      expect(mirrored).toBe(n === LEVEL_COUNT + 1);
      // Its plan, mirrored with it, still empties it.
      for (const m of s.plan!) move(s, m.id, m.x, m.y);
      expect([s.over, s.moves]).toEqual([true, s.par]);
    }
  });
  it('are fetched a chunk at a time, only when needed', async () => {
    const fetched: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      const name = url.split('/').pop()!.split('?')[0];
      fetched.push(name);
      return { ok: true, json: async () => CHUNKS[`./levels/${name}`] };
    });
    try {
      expect((await loadLevel(7)).pieces).toEqual(level(7).pieces);
      expect(await loadLevel(42)).toEqual(level(42));
      expect(fetched).toEqual(['00.json']);
      if (LEVEL_COUNT > 100) {
        await loadLevel(150);
        expect(fetched).toEqual(['00.json', '01.json']);
      }
    } finally {
      vi.unstubAllGlobals();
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
    const s = level(10);
    s.moves = s.par;
    expect(stars(s)).toBe(3);
    s.moves = s.par + 2;
    expect(stars(s)).toBe(2);
    s.moves = s.par + 20;
    expect(stars(s)).toBe(1);
  });
  it('following the hints clears a level in par, and still clears it after a mess', () => {
    for (const n of STRENGTH ? [3, 12, 40, 75, 400, 900, 2500] : [3, 12, 40]) {
      const s = level(n);
      expect(playHints(s), `level ${n}`).toBe(true);
      expect(s.moves, `level ${n}`).toBe(s.par);
      const m = level(n);
      for (let i = 0; i < 20; i++) {
        const p = m.pieces[(i * 7) % m.pieces.length];
        if (p.out) continue;
        const spots = reachable(m, p, p.x, p.y, occupancy(m, p.id));
        const [x, y] = spots[(i * 13) % spots.length];
        move(m, p.id, x, y);
      }
      expect(playHints(m), `messed level ${n}`).toBe(true);
    }
  });
});
