import { describe, expect, it } from 'vitest';
import { type EscapeState, SIZES, type Size, exitAt, hint, left, move, newGame, occupancy, reachable, undo, wayOut } from './rules';

/** A tray with just the pieces given, and the gates given. */
function tray(pieces: Partial<EscapeState['pieces'][0]>[], gates: EscapeState['gates'], w = 4, h = 4): EscapeState {
  const s = newGame('small', 1);
  Object.assign(s, { w, h, gates, stones: [], history: [], moves: 0, over: false });
  s.pieces = pieces.map((p, id) => ({ id, colour: 0, cells: [[0, 0]], x: 0, y: 0, out: false, ...p }));
  s.start = s.pieces.map((p) => [p.x, p.y]);
  s.order = s.pieces.map((p) => p.id);
  return s;
}

/** Play the hints until the tray is empty, or give up. */
function playHints(s: EscapeState, limit = 400) {
  for (let i = 0; i < limit && !s.over; i++) {
    const h = hint(s);
    if (!h) return false;
    move(s, h.id, h.to[0], h.to[1]);
  }
  return s.over;
}

describe('a new tray', () => {
  it('deals the same tray for the same seed', () => {
    expect(newGame('medium', 9)).toEqual(newGame('medium', 9));
  });
  it.each<Size>(['small', 'medium', 'large'])('%s trays are full, overlap nowhere, and empty in the planned order', (size) => {
    for (let seed = 1; seed <= 25; seed++) {
      const s = newGame(size, seed);
      expect(s.pieces.length).toBeGreaterThanOrEqual(SIZES[size].pieces - 3);
      const cells = s.pieces.reduce((n, p) => n + p.cells.length, 0);
      const occ = occupancy(s);
      for (const g of s.gates) expect(s.pieces.some((p) => p.colour === g.colour)).toBe(true);
      expect(s.gates.length).toBeGreaterThanOrEqual(SIZES[size].colours - 1);
      expect([...occ].filter((v) => v >= 0)).toHaveLength(cells);
      for (const id of s.order) {
        const to = wayOut(s, s.pieces[id]);
        expect(to, `seed ${seed} piece ${id}`).not.toBeNull();
        expect(move(s, id, to![0], to![1])).not.toBeNull();
      }
      expect(s.over).toBe(true);
    }
  });
});

describe('getting out', () => {
  const gate = { side: 'top' as const, at: 1, len: 2, colour: 0 };
  it('leaves through a gate of its own colour that it fits', () => {
    const s = tray([{ cells: [[0, 0], [1, 0]], x: 1, y: 0 }], [gate]);
    expect(exitAt(s, s.pieces[0], 1, 0, occupancy(s, 0))).toBe(gate);
  });
  it('not through a gate too narrow, of another colour, or one it isn’t at', () => {
    const s = tray([{ cells: [[0, 0], [1, 0]], x: 0, y: 0 }], [gate]);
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
      [gate],
    );
    expect(exitAt(s, s.pieces[0], 1, 0, occupancy(s, 0))).toBeNull();
  });
  it('slides around others, never through them', () => {
    const s = tray([{ x: 0, y: 0 }, { colour: 1, x: 1, y: 0 }, { colour: 1, x: 1, y: 1 }, { colour: 1, x: 0, y: 1 }], [gate]);
    expect(reachable(s, s.pieces[0].cells, 0, 0, occupancy(s, 0))).toEqual([[0, 0]]);
  });
});

describe('play', () => {
  it('counts moves, takes them back, and brings a piece back in', () => {
    const s = tray([{ x: 0, y: 2 }, { x: 3, y: 3 }], [{ side: 'top', at: 1, len: 2, colour: 0 }]);
    expect(move(s, 0, 1, 1)).toBeNull();
    expect(move(s, 0, 1, 0)).not.toBeNull();
    expect([s.moves, left(s)]).toEqual([2, 1]);
    expect(undo(s)).toBe(0);
    expect([s.pieces[0].out, s.pieces[0].x, s.pieces[0].y, s.moves]).toEqual([false, 1, 1, 1]);
  });
  it('the hints alone empty any tray, however it has been messed about', () => {
    for (let seed = 1; seed <= 12; seed++) {
      const s = newGame(seed % 2 ? 'large' : 'medium', seed);
      // Shuffle things about first.
      for (let i = 0; i < 30; i++) {
        const p = s.pieces[(i * 7 + seed) % s.pieces.length];
        if (p.out) continue;
        const spots = reachable(s, p.cells, p.x, p.y, occupancy(s, p.id));
        const [x, y] = spots[(i * 13) % spots.length];
        move(s, p.id, x, y);
      }
      expect(playHints(s), `seed ${seed}`).toBe(true);
    }
  });
});
