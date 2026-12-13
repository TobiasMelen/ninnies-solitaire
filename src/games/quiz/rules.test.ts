import { describe, expect, it } from 'vitest';
import type { Seat } from '../../net/room';
import { CATS, HUB, RING, type Question, SPACES, answer, ask, destinations, move, neighbours, newGame, next, pick, roll, space, spokeSpace } from './rules';

const seats: Seat[] = [
  { kind: 'me', name: 'A' },
  { kind: 'ai', name: 'B', level: 1 },
];
const question = (cat: number, answerAt = 0): Question => ({ id: 'q', cat, text: '?', choices: ['a', 'b', 'c', 'd'], answer: answerAt, difficulty: 'easy' });

describe('board', () => {
  it('has a big space per category, two roll-agains between each, and every colour equally often', () => {
    const kinds = Array.from({ length: SPACES }, (_, n) => space(n));
    expect(kinds.filter((k) => k.kind === 'big').map((k) => (k as { cat: number }).cat)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(kinds.filter((k) => k.kind === 'again')).toHaveLength(12);
    const plain = kinds.filter((k) => k.kind === 'plain') as { cat: number }[];
    for (let c = 0; c < CATS; c++) expect(plain.filter((k) => k.cat === c)).toHaveLength(plain.length / CATS);
    // Spokes never repeat their own big space's colour.
    for (let s = 0; s < CATS; s++) for (let j = 0; j < 5; j++) expect((space(spokeSpace(s, j)) as { cat: number }).cat).not.toBe(s);
  });

  it('links the ring, the spokes and the middle', () => {
    expect(neighbours(HUB)).toHaveLength(CATS);
    expect(neighbours(0).sort((a, b) => a - b)).toEqual([1, RING - 1, spokeSpace(0, 0)].sort((a, b) => a - b));
    expect(neighbours(1)).toHaveLength(2);
  });

  it('moves exactly the roll, without doubling back', () => {
    // From the middle, six steps reach each big space.
    const d = destinations(HUB, 6);
    for (let s = 0; s < CATS; s++) expect(d.has(s * 7)).toBe(true);
    for (const [to, path] of d) {
      expect(path).toHaveLength(6);
      expect(path[path.length - 1]).toBe(to);
      expect(new Set(path).size).toBe(6);
    }
    // Along the ring from space 1, a roll of 2 goes either way.
    expect([...destinations(1, 2).keys()].sort((a, b) => a - b)).toEqual([3, RING - 1, spokeSpace(0, 0)].sort((a, b) => a - b));
  });
});

describe('play', () => {
  it('wins a slice for a right answer on a big space, and keeps the turn', () => {
    const s = newGame(seats);
    roll(s, 6);
    move(s, 14);
    expect(s.phase).toBe('fetch');
    expect(s.cat).toBe(2);
    ask(s, question(2, 1));
    answer(s, 1);
    expect(s.players[0].slices[2]).toBe(true);
    expect(s.won).toBe(true);
    next(s);
    expect(s.turn).toBe(0);
    expect(s.phase).toBe('roll');
  });

  it('passes the turn on a wrong answer', () => {
    const s = newGame(seats);
    roll(s, 6);
    move(s, 0);
    ask(s, question(0, 1));
    answer(s, 2);
    expect(s.players[0].slices[0]).toBe(false);
    next(s);
    expect(s.turn).toBe(1);
  });

  it('lets you pick a category in the middle, and wins on the last question once you have every slice', () => {
    const s = newGame(seats, 3);
    s.players[0].pos = spokeSpace(0, 4);
    roll(s, 1);
    move(s, HUB);
    expect(s.phase).toBe('pick');
    pick(s, 4);
    expect(s.cat).toBe(4);

    const w = newGame(seats, 3);
    w.players[0].slices = [true, true, true, false, false, false];
    w.players[0].pos = spokeSpace(2, 4);
    roll(w, 1);
    move(w, HUB);
    expect(w.final).toBe(true);
    ask(w, question(w.cat!, 0));
    answer(w, 0);
    next(w);
    expect(w.phase).toBe('over');
    expect(w.winner).toBe(0);
  });

  it('rolls again on a roll-again space', () => {
    const s = newGame(seats);
    s.players[0].pos = 0;
    roll(s, 2);
    move(s, 2);
    expect(space(2).kind).toBe('again');
    expect(s.phase).toBe('roll');
    expect(s.turn).toBe(0);
  });
});
