import { CATS, HUB, type Question, type QuizState, ready, space } from './rules';

/** Computer players: where to go, which category to ask for, and how often they know the answer. */

/** Chance of a right answer, by level (easy, medium, hard) and the question's difficulty. */
const KNOWS: Record<Question['difficulty'], number>[] = [
  { easy: 0.6, medium: 0.4, hard: 0.25 },
  { easy: 0.8, medium: 0.6, hard: 0.45 },
  { easy: 0.93, medium: 0.8, hard: 0.65 },
];

export const AI_NAMES = ['🦊 Fox', '🦉 Owl', '🐻 Bear', '🐢 Turtle', '🐸 Frog'];

/** Where to move: a big space for a missing slice, the middle when ready, else roll again. */
export function aiMove(s: QuizState, level: number): number {
  const me = s.players[s.turn];
  const options = Object.keys(s.options).map(Number);
  const worth = (n: number) => {
    const sp = space(n);
    if (sp.kind === 'hub') return ready(s, s.turn) ? 1000 : 5;
    if (!ready(s, s.turn) && sp.kind === 'big' && !me.slices[sp.cat]) return 100;
    if (sp.kind === 'again') return 30;
    // When ready, closer to the middle is better (spokes count up towards it).
    if (ready(s, s.turn) && n >= 42) return 20 + ((n - 42) % 5) * 4;
    return 10;
  };
  // Easy players sometimes just wander.
  const noise = [40, 12, 2][level] ?? 12;
  return options.map((n) => ({ n, v: worth(n) + Math.random() * noise })).sort((a, b) => b.v - a.v)[0]?.n ?? HUB;
}

/** In the middle without every slice: any category will do. */
export const aiPick = () => Math.floor(Math.random() * CATS);

export function aiAnswer(q: Question, level: number): number {
  if (Math.random() < (KNOWS[level] ?? KNOWS[1])[q.difficulty]) return q.answer;
  const wrong = q.choices.map((_, i) => i).filter((i) => i !== q.answer);
  return wrong[Math.floor(Math.random() * wrong.length)];
}
