import { store } from '../../core/game';
import type { Question } from './rules';

/**
 * Questions come from The Trivia API (the-trivia-api.com), fifty at a time per category, and
 * wait in a pool on the device. Every question fetched is also kept in an archive, so a game
 * can carry on offline (with repeats) once the pool runs dry; asked ones aren't fetched again.
 */

const API = 'https://the-trivia-api.com/v2/questions';
/** The API's ten categories folded into the board's six. */
export const API_CATS: string[][] = [
  ['geography'],
  ['film_and_tv', 'music'],
  ['history'],
  ['arts_and_literature', 'society_and_culture'],
  ['science'],
  ['sport_and_leisure', 'food_and_drink', 'general_knowledge'],
];

const POOL_KEY = 'ninnies.quiz.pool.v1';
const SEEN_KEY = 'ninnies.quiz.seen.v1';
const ARCHIVE_KEY = 'ninnies.quiz.archive.v1';
/** Fetch more once a category is down to this many. */
const LOW = 10;
const SEEN_MAX = 6000;
const ARCHIVE_MAX = 150;

type Pool = Record<number, Question[]>;
const pool = (): Pool => store.get<Pool>(POOL_KEY) ?? {};
const archive = (): Pool => store.get<Pool>(ARCHIVE_KEY) ?? {};

interface ApiQuestion {
  id: string;
  correctAnswer: string;
  incorrectAnswers: string[];
  question: { text: string };
  difficulty: Question['difficulty'];
  explanation?: string;
}

function shuffle<T>(a: T[]) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const loading = new Map<number, Promise<void>>();

/** Top up a category's pool (once at a time). */
function refill(cat: number): Promise<void> {
  const busy = loading.get(cat);
  if (busy) return busy;
  const p = (async () => {
    const r = await fetch(`${API}?limit=50&types=text_choice&categories=${API_CATS[cat].join(',')}`, { cache: 'no-store' });
    if (!r.ok) throw new Error(`questions ${r.status}`);
    const seen = new Set(store.get<string[]>(SEEN_KEY) ?? []);
    const all = pool();
    const have = new Set((all[cat] ?? []).map((q) => q.id));
    const fresh = ((await r.json()) as ApiQuestion[])
      .filter((q) => !seen.has(q.id) && !have.has(q.id) && q.incorrectAnswers?.length >= 3)
      .map((q): Question => {
        const choices = shuffle([q.correctAnswer, ...q.incorrectAnswers.slice(0, 3)]);
        return { id: q.id, cat, text: q.question.text, choices, answer: choices.indexOf(q.correctAnswer), difficulty: q.difficulty, why: q.explanation };
      });
    all[cat] = [...(all[cat] ?? []), ...fresh];
    store.set(POOL_KEY, all);
  })().finally(() => loading.delete(cat));
  loading.set(cat, p);
  return p;
}

/** Fill every category's pool in the background (when a game starts). */
export function warm() {
  for (let c = 0; c < API_CATS.length; c++) if ((pool()[c]?.length ?? 0) < LOW) refill(c).catch(() => {});
}

/** A question in `cat`: a fresh one if there is one (fetching if need be), else an old one. */
export async function draw(cat: number): Promise<Question | null> {
  if (!pool()[cat]?.length) await refill(cat).catch(() => {});
  const all = pool();
  const q = all[cat]?.shift();
  if (q) {
    store.set(POOL_KEY, all);
    const seen = store.get<string[]>(SEEN_KEY) ?? [];
    seen.push(q.id);
    store.set(SEEN_KEY, seen.slice(-SEEN_MAX));
    const arch = archive();
    arch[cat] = [...(arch[cat] ?? []).filter((x) => x.id !== q.id), q].slice(-ARCHIVE_MAX);
    store.set(ARCHIVE_KEY, arch);
    if (all[cat].length < LOW) refill(cat).catch(() => {});
    return q;
  }
  // Offline with nothing new: one asked before, its answers shuffled again.
  const old = archive()[cat];
  if (!old?.length) return null;
  const o = old[Math.floor(Math.random() * old.length)];
  const right = o.choices[o.answer];
  const choices = shuffle([...o.choices]);
  return { ...o, choices, answer: choices.indexOf(right) };
}
