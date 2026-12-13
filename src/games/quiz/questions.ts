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

/** Up to `n` questions in `cat` off the pool (fetching first if it's empty); old ones if offline. */
export async function take(cat: number, n: number): Promise<Question[]> {
  if ((pool()[cat]?.length ?? 0) < n) await Promise.race([refill(cat).catch(() => {}), new Promise((r) => setTimeout(r, 6000))]);
  const all = pool();
  const got = (all[cat] ?? []).splice(0, n);
  store.set(POOL_KEY, all);
  if (got.length) {
    const seen = store.get<string[]>(SEEN_KEY) ?? [];
    store.set(SEEN_KEY, [...seen, ...got.map((q) => q.id)].slice(-SEEN_MAX));
    const arch = archive();
    const ids = new Set(got.map((q) => q.id));
    arch[cat] = [...(arch[cat] ?? []).filter((x) => !ids.has(x.id)), ...got].slice(-ARCHIVE_MAX);
    store.set(ARCHIVE_KEY, arch);
  }
  if ((all[cat]?.length ?? 0) < LOW) refill(cat).catch(() => {});
  if (got.length) return got;
  // Offline with nothing new: ones asked before, their answers shuffled again.
  const old = shuffle([...(archive()[cat] ?? [])]).slice(0, n);
  return old.map((o) => {
    const right = o.choices[o.answer];
    const choices = shuffle([...o.choices]);
    return { ...o, choices, answer: choices.indexOf(right) };
  });
}

/** A deck for a new game: `n` questions in every category. */
export const deal = (n: number) => Promise.all(API_CATS.map((_, c) => take(c, n)));
