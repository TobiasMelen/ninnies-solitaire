import { describe, expect, it } from 'vitest';
import { mulberry32 } from '../../core/cards';
import { ADVISOR, SKILL, type Skill, bestPileFor, chooseBuild, chooseDiscard } from './ai';
import { type Player, type SpiteState, apply, buildDeck, buildMoves, canBuild, hidden, hideFrom, legal, newGame, needs, seen } from './rules';

/** AI strength comparisons are slow; they run with `npm run test:strength`. */
const STRENGTH = !!import.meta.env.STRENGTH;

const opts = { goalSize: 20 };

function playTurn(s: SpiteState, rand: () => number, skill: Skill = SKILL.easy) {
  const p = s.turn;
  for (let guard = 0; guard < 60 && s.winner === null; guard++) {
    const m = chooseBuild(s, p, rand, skill);
    if (!m) break;
    apply(s, p, m);
  }
  if (s.winner === null) apply(s, p, chooseDiscard(s, p, rand, skill));
}

describe('deck and deal', () => {
  it('has 108 cards with 12 wild stars (8 kings + 4 jokers)', () => {
    const d = buildDeck();
    expect(d).toHaveLength(108);
    expect(d.filter((c) => c.star)).toHaveLength(12);
    expect(new Set(d.map((c) => c.id)).size).toBe(108);
  });

  it('deals goal piles and a full hand to the first player', () => {
    const s = newGame(1, opts);
    expect(s.seats.map((x) => x.goal.length)).toEqual([20, 20]);
    expect(s.seats[s.turn].hand).toHaveLength(5);
    expect(s.seats[0].goal.at(-1)!.faceUp).toBe(true);
    expect(s.stock.length + 40 + 5).toBe(108);
  });
});

describe('building', () => {
  it('builds 1 → 12 with stars wild, and clears a finished pile', () => {
    const s = newGame(2, opts);
    const p = s.turn;
    const seat = s.seats[p];
    seat.hand = [];
    for (let r = 1; r <= 12; r++) seat.hand.push({ id: 900 + r, suit: 'S', rank: r === 7 ? 13 : r, faceUp: true, star: r === 7 });
    for (let i = 0; i < 12; i++) {
      expect(canBuild(s, p, { from: 'hand', index: 0 }, 0)).toBe(true);
      apply(s, p, { t: 'build', source: { from: 'hand', index: 0 }, pile: 0 });
      // Emptying the hand draws five more; keep only the test cards in front.
      seat.hand = seat.hand.filter((c) => c.id >= 900);
    }
    expect(s.builds[0]).toHaveLength(0);
    expect(s.spent).toHaveLength(12);
  });

  it('refuses a card that does not fit', () => {
    const s = newGame(3, opts);
    const p = s.turn;
    s.seats[p].hand[0] = { id: 999, suit: 'H', rank: 5, faceUp: true };
    expect(needs(s.builds[0])).toBe(1);
    expect(canBuild(s, p, { from: 'hand', index: 0 }, 0)).toBe(false);
  });

  it('wins when the goal pile empties', () => {
    const s = newGame(4, { goalSize: 1 });
    const p = s.turn;
    s.seats[p].goal = [{ id: 999, suit: 'H', rank: 1, faceUp: true }];
    apply(s, p, { t: 'build', source: { from: 'goal' }, pile: 0 });
    expect(s.winner).toBe(p);
  });
});

describe('AI', () => {
  // Plays whole games, so give it room on slow CI runners.
  it('only makes legal moves and finishes games', { timeout: 60_000 }, () => {
    let finished = 0;
    // Two games normally; eight with `npm run test:strength`.
    const games = STRENGTH ? 8 : 2;
    for (let seed = 1; seed <= games; seed++) {
      const s = newGame(seed, { goalSize: 13 });
      const rand = mulberry32(seed);
      for (let turn = 0; turn < 600 && s.winner === null && !s.stalemate; turn++) playTurn(s, rand);
      if (s.winner !== null) finished++;
      const total = s.stock.length + s.spent.length + s.builds.flat().length + s.seats.flatMap((x) => [...x.goal, ...x.hand, ...x.discards.flat()]).length;
      expect(total).toBe(108);
    }
    expect(finished).toBeGreaterThanOrEqual(games - 1);
  });

  it.runIf(STRENGTH)('hard beats easy more often than not', { timeout: 120_000 }, () => {
    let hardWins = 0;
    let decided = 0;
    for (let seed = 1; seed <= 24; seed++) {
      const s = newGame(seed, { goalSize: 13 });
      const rand = mulberry32(seed * 7);
      // Swap seats halfway so neither level always has the same seat.
      const hard: Player = seed % 2 ? 0 : 1;
      for (let turn = 0; turn < 600 && s.winner === null && !s.stalemate; turn++) playTurn(s, rand, s.turn === hard ? SKILL.hard : SKILL.easy);
      if (s.winner === null) continue;
      decided++;
      if (s.winner === hard) hardWins++;
    }
    expect(hardWins / decided).toBeGreaterThan(0.6);
  });

  it('plays its goal card when it can', () => {
    const s = newGame(5, opts);
    const p = s.turn as Player;
    s.seats[p].goal.at(-1)!.rank = 1;
    s.seats[p].goal.at(-1)!.star = false;
    const m = chooseBuild(s, p, mulberry32(1), ADVISOR);
    expect(m).toMatchObject({ t: 'build', source: { from: 'goal' } });
  });

  it('sends a double-tapped star to the pile that lets the goal card follow', () => {
    const s = newGame(7, opts);
    const p = s.turn as Player;
    const card = (rank: number, id: number) => ({ id, suit: 'C' as const, rank, faceUp: true });
    s.builds = [[card(1, 901), card(2, 902)], [card(1, 903), card(2, 904), card(3, 905), card(4, 906)], [], []];
    s.seats[p].goal.push(card(6, 907));
    s.seats[p].hand[0] = { id: 908, suit: 'H', rank: 13, faceUp: true, star: true };
    // As a 5 on the second pile, the goal 6 can go straight on top.
    expect(bestPileFor(s, p, { from: 'hand', index: 0 })).toBe(1);
  });

  it('keeps stars instead of discarding them', () => {
    const s = newGame(6, opts);
    const p = s.turn as Player;
    s.seats[p].hand[0] = { id: 999, suit: 'H', rank: 13, faceUp: true, star: true };
    const m = chooseDiscard(s, p, mulberry32(1), ADVISOR);
    expect(m.t === 'discard' && m.index).not.toBe(0);
    expect(buildMoves(s, p).length).toBeGreaterThanOrEqual(0);
  });
});

describe('played on two phones', () => {
  it("shows each player their own side, without the other's cards", () => {
    const s = newGame(11, opts);
    s.players = [
      { kind: 'me', name: 'Host' },
      { kind: 'online', name: 'Guest' },
    ];
    const v = seen(s, 1);
    expect(v.turn).toBe(1 - s.turn);
    expect(v.seats[0].hand.map((c) => c.id)).toEqual(s.seats[1].hand.map((c) => c.id));
    expect(v.seats[0].goal.at(-1)).toEqual(s.seats[1].goal.at(-1));
    expect(v.players?.[0].name).toBe('Guest');
    expect([...v.seats[1].hand, ...v.stock, ...v.seats[0].goal.slice(0, -1)].every(hidden)).toBe(true);
    expect(s.stock.some(hidden)).toBe(false);
    // Your own view hides only the other side.
    const mine = seen(s, 0);
    expect(mine.seats[0].hand).toEqual(s.seats[0].hand);
    expect(mine.seats[1].hand.every(hidden)).toBe(true);
    // What the host sends the guest: the guest's own hand, not the host's.
    const sent = hideFrom(s, 1);
    expect(sent.seats[1].hand).toEqual(s.seats[1].hand);
    expect(sent.seats[0].hand.every(hidden)).toBe(true);
    expect(seen(sent, 1)).toEqual(v);
  });

  it("checks a move sent from the other phone against the rules", () => {
    const s = newGame(12, opts);
    const p = s.turn as Player;
    const q = (1 - p) as Player;
    expect(legal(s, q, { t: 'discard', index: 0, pile: 0 })).toBeNull();
    expect(legal(s, p, { t: 'discard', index: 9, pile: 0 })).toBeNull();
    expect(legal(s, p, { t: 'discard', index: 0, pile: 4 })).toBeNull();
    expect(legal(s, p, { t: 'discard', index: 0, pile: 1, extra: 1 })).toEqual({ t: 'discard', index: 0, pile: 1 });
    expect(legal(s, p, { t: 'pass' })).toBeNull();
    expect(legal(s, p, 'nonsense')).toBeNull();
    for (const m of buildMoves(s, p)) expect(legal(s, p, m)).toEqual(m);
    s.builds[0] = [];
    s.seats[p].hand[0] = { id: 990, suit: 'C', rank: 5, faceUp: true };
    expect(legal(s, p, { t: 'build', source: { from: 'hand', index: 0 }, pile: 0 })).toBeNull();
  });
});
