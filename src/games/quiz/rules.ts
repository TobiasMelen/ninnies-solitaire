import type { Seat } from '../../net/room';

/**
 * Quiz Wheel: race round a wheel of coloured spaces answering questions. Answer one right on a
 * category's big space (at the end of each spoke) to win its slice; with every slice, head for
 * the middle and answer one last question to win. A right answer keeps the turn.
 *
 * The board: a ring of 42 spaces (a big space every 7th, two roll-again spaces between each),
 * six spokes of five spaces from each big space to the middle, and the middle itself.
 */

export const CATS = 6;
export const RING = 42;
const SPOKE = 5;
/** The middle space. */
export const HUB = RING + CATS * SPOKE;
export const SPACES = HUB + 1;

export type Space = { kind: 'big' | 'plain'; cat: number } | { kind: 'again' } | { kind: 'hub' };

/** What's on each ring space after a big one (offsets 1–6): a category (relative to it) or roll again. */
const RING_PATTERN: (number | 'again')[] = [1, 'again', 3, 5, 'again', 2];

export function space(n: number): Space {
  if (n === HUB) return { kind: 'hub' };
  if (n >= RING) {
    const s = Math.floor((n - RING) / SPOKE);
    const j = (n - RING) % SPOKE;
    return { kind: 'plain', cat: (s + 1 + j) % CATS };
  }
  const s = Math.floor(n / 7);
  const o = n % 7;
  if (!o) return { kind: 'big', cat: s };
  const p = RING_PATTERN[o - 1];
  return p === 'again' ? { kind: 'again' } : { kind: 'plain', cat: (s + p) % CATS };
}

/** Spoke s, step j (0 next to its big space, 4 next to the middle). */
export const spokeSpace = (s: number, j: number) => RING + s * SPOKE + j;

const NEXT: number[][] = (() => {
  const adj: number[][] = Array.from({ length: SPACES }, () => []);
  const link = (a: number, b: number) => (adj[a].push(b), adj[b].push(a));
  for (let i = 0; i < RING; i++) link(i, (i + 1) % RING);
  for (let s = 0; s < CATS; s++) {
    link(s * 7, spokeSpace(s, 0));
    for (let j = 0; j < SPOKE - 1; j++) link(spokeSpace(s, j), spokeSpace(s, j + 1));
    link(spokeSpace(s, SPOKE - 1), HUB);
  }
  return adj;
})();

export const neighbours = (n: number) => NEXT[n];

/**
 * Where a roll of `n` can take you from `from`: exactly n steps without going back over a space,
 * with one path to each (for walking the token there).
 */
export function destinations(from: number, n: number): Map<number, number[]> {
  const out = new Map<number, number[]>();
  const walk = (path: number[]) => {
    const at = path[path.length - 1];
    if (path.length === n + 1) {
      if (!out.has(at)) out.set(at, path.slice(1));
      return;
    }
    for (const nb of NEXT[at]) if (!path.includes(nb)) walk([...path, nb]);
  };
  walk([from]);
  out.delete(from);
  return out;
}

export interface Question {
  id: string;
  cat: number;
  text: string;
  choices: string[];
  /** Which choice is right. */
  answer: number;
  difficulty: 'easy' | 'medium' | 'hard';
  /** Why, when the question comes with it: shown after answering. */
  why?: string;
}

export interface Player {
  pos: number;
  slices: boolean[];
}

export type Phase = 'roll' | 'move' | 'pick' | 'fetch' | 'ask' | 'reveal' | 'over';

export interface QuizState {
  seats: Seat[];
  players: Player[];
  /** Slices needed to head for the middle (6, or 3 for a short game). */
  goal: number;
  turn: number;
  phase: Phase;
  roll: number | null;
  /** Where the roll can take the player, with the path to each. */
  options: Record<number, number[]>;
  /** The last walk, to animate; `walkId` goes up with each one. */
  walk: number[];
  walkId: number;
  /** The category being asked (for fetching and showing). */
  cat: number | null;
  q: Question | null;
  chose: number | null;
  /** This question wins the game if answered right. */
  final: boolean;
  /** The question won a slice. */
  won: boolean;
  winner: number | null;
  /** Questions asked so far (for the result). */
  asked: number;
  right: number[];
  /** The online room this game is played in (host only), to reopen after a reload. */
  room?: string;
  /** Questions dealt ready for each category (every phone has them, so they show at once). */
  deck: Question[][];
}

export function newGame(seats: Seat[], goal = CATS, deck: Question[][] = Array.from({ length: CATS }, () => [])): QuizState {
  return {
    deck,
    seats,
    players: seats.map(() => ({ pos: HUB, slices: Array(CATS).fill(false) })),
    goal,
    turn: 0,
    phase: 'roll',
    roll: null,
    options: {},
    walk: [],
    walkId: 0,
    cat: null,
    q: null,
    chose: null,
    final: false,
    won: false,
    winner: null,
    asked: 0,
    right: seats.map(() => 0),
  };
}

export const sliceCount = (p: Player) => p.slices.filter(Boolean).length;
export const ready = (s: QuizState, p: number) => sliceCount(s.players[p]) >= s.goal;

export function roll(s: QuizState, value: number) {
  s.roll = value;
  s.options = Object.fromEntries(destinations(s.players[s.turn].pos, value));
  s.phase = 'move';
}

/** Move to `to` (one of the options). Then: roll again, pick a category (the middle), or a question. */
export function move(s: QuizState, to: number) {
  const path = s.options[to];
  if (!path) return;
  s.players[s.turn].pos = to;
  s.walk = path;
  s.walkId++;
  s.options = {};
  s.roll = null;
  const sp = space(to);
  s.final = false;
  if (sp.kind === 'again') {
    s.phase = 'roll';
  } else if (sp.kind === 'hub') {
    if (ready(s, s.turn)) {
      // The last question: a category drawn at random, for fairness.
      s.final = true;
      s.cat = Math.floor(Math.random() * CATS);
      s.phase = 'fetch';
    } else s.phase = 'pick';
  } else {
    s.cat = sp.cat;
    s.phase = 'fetch';
  }
}

export function pick(s: QuizState, cat: number) {
  s.cat = cat;
  s.phase = 'fetch';
}

/** Ask the next question in the category from the deck; false if that pile is empty. */
export function askFromDeck(s: QuizState): boolean {
  const q = s.cat === null ? undefined : s.deck[s.cat]?.shift();
  if (!q) return false;
  ask(s, q);
  return true;
}

export function ask(s: QuizState, q: Question) {
  s.q = q;
  s.chose = null;
  s.won = false;
  s.phase = 'ask';
}

export function answer(s: QuizState, i: number) {
  const q = s.q;
  if (!q) return;
  s.chose = i;
  s.asked++;
  s.phase = 'reveal';
  if (i !== q.answer) return;
  s.right[s.turn]++;
  const me = s.players[s.turn];
  const sp = space(me.pos);
  if (sp.kind === 'big' && !me.slices[sp.cat] && sliceCount(me) < s.goal) {
    me.slices[sp.cat] = true;
    s.won = true;
  }
  if (s.final) s.winner = s.turn;
}

/** After the answer's been seen: the same player again if right, otherwise the next. */
export function next(s: QuizState) {
  const right = s.q !== null && s.chose === s.q.answer;
  s.q = null;
  s.chose = null;
  s.cat = null;
  s.won = false;
  if (s.winner !== null) {
    s.phase = 'over';
    return;
  }
  if (!right) s.turn = (s.turn + 1) % s.players.length;
  s.final = false;
  s.phase = 'roll';
}
