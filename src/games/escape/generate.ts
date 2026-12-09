import { mulberry32 } from '../../core/cards';
import { type Axis, type Gate, type Piece, type Side, type Tray, extent, fits, occupancy, solve, wayOut } from './rules';

/**
 * Makes the level pack (run `npm run escape:levels`; not part of the app).
 *
 * The way puzzle makers do it for sliding-block puzzles: build a tray, have a solver measure the
 * fewest moves it takes, and climb towards trays that need more. A tray here grows a shape at a
 * time, each one kept only if the tray can still be emptied; then shapes are moved, swapped and
 * recoloured, keeping each change that brings the shifts nearer the level's target.
 *
 * The ladder follows how the big block puzzles pace themselves: a few levels that teach, then a
 * slow climb with a breather every fifth level and a harder one every tenth, and one new idea
 * (shapes that only slide one way) brought in gently partway up.
 */

export interface Spec {
  w: number;
  h: number;
  colours: number;
  pieces: number;
  stones: number;
  /** Share of shapes that only slide one way. */
  oneWay: number;
  /** Shifts wanted: at least, at most. */
  shifts: [number, number];
}

export function spec(level: number): Spec {
  // The first levels teach: drag one out; then pick an order; then make room.
  if (level === 1) return { w: 4, h: 4, colours: 2, pieces: 3, stones: 0, oneWay: 0, shifts: [0, 0] };
  if (level === 2) return { w: 4, h: 5, colours: 2, pieces: 4, stones: 0, oneWay: 0, shifts: [0, 0] };
  if (level === 3) return { w: 4, h: 5, colours: 3, pieces: 5, stones: 0, oneWay: 0, shifts: [1, 1] };
  const breather = level % 5 === 0 && level % 10 !== 0;
  const big = level % 10 === 0;
  const lift = big ? 1 : breather ? -1 : 0;
  const at = (rows: [number, Omit<Spec, 'shifts'>, [number, number]][]) => {
    const [, s, [lo, hi]] = rows.filter(([from]) => level >= from).pop()!;
    const lo2 = Math.max(1, lo + lift);
    return { ...s, shifts: [lo2, Math.max(lo2, hi + lift)] as [number, number] };
  };
  return at([
    [4, { w: 5, h: 5, colours: 3, pieces: 6, stones: 0, oneWay: 0 }, [1, 1]],
    [7, { w: 5, h: 6, colours: 3, pieces: 7, stones: 0, oneWay: 0 }, [1, 2]],
    [12, { w: 5, h: 6, colours: 4, pieces: 8, stones: 0, oneWay: 0 }, [2, 2]],
    [18, { w: 6, h: 6, colours: 4, pieces: 9, stones: 1, oneWay: 0 }, [2, 3]],
    // One-way shapes arrive: just one or two at first, on an easier tray.
    [21, { w: 5, h: 6, colours: 3, pieces: 7, stones: 0, oneWay: 0.2 }, [1, 2]],
    [24, { w: 6, h: 6, colours: 4, pieces: 9, stones: 0, oneWay: 0.25 }, [2, 3]],
    [31, { w: 6, h: 7, colours: 5, pieces: 10, stones: 1, oneWay: 0.25 }, [3, 3]],
    [41, { w: 6, h: 7, colours: 5, pieces: 11, stones: 1, oneWay: 0.3 }, [3, 4]],
    [56, { w: 7, h: 7, colours: 5, pieces: 12, stones: 1, oneWay: 0.3 }, [4, 5]],
    [71, { w: 7, h: 8, colours: 6, pieces: 14, stones: 2, oneWay: 0.3 }, [4, 5]],
    [86, { w: 7, h: 8, colours: 6, pieces: 15, stones: 2, oneWay: 0.35 }, [5, 6]],
  ]);
}

// ───────────────────────── shapes ─────────────────────────

const BASE: [number, number][][] = [
  [[0, 0]],
  [[0, 0], [1, 0]],
  [[0, 0], [1, 0], [2, 0]],
  [[0, 0], [0, 1], [1, 1]],
  [[0, 0], [1, 0], [0, 1], [1, 1]],
  [[0, 0], [1, 0], [2, 0], [3, 0]],
  [[0, 0], [0, 1], [0, 2], [1, 2]],
  [[0, 0], [1, 0], [2, 0], [1, 1]],
  [[0, 0], [1, 0], [1, 1], [2, 1]],
  [[0, 0], [0, 1], [1, 1], [2, 1], [2, 0]],
];
/** How often each base shape is dealt: the little ones are only filler. */
const WEIGHT = [1, 4, 4, 4, 3, 2, 3, 3, 3, 1];

function normal(cells: [number, number][]): [number, number][] {
  const mx = Math.min(...cells.map((c) => c[0]));
  const my = Math.min(...cells.map((c) => c[1]));
  return cells.map(([x, y]) => [x - mx, y - my] as [number, number]).sort((a, b) => a[1] - b[1] || a[0] - b[0]);
}

/** Every way round a shape can lie (turned and flipped), without repeats. */
function turns(cells: [number, number][]) {
  const out: [number, number][][] = [];
  const seen = new Set<string>();
  let c = cells;
  for (let flip = 0; flip < 2; flip++) {
    for (let r = 0; r < 4; r++) {
      c = normal(c.map(([x, y]) => [-y, x]));
      const k = JSON.stringify(c);
      if (!seen.has(k)) {
        seen.add(k);
        out.push(c);
      }
    }
    c = c.map(([x, y]) => [-x, y]);
  }
  return out;
}
const SHAPES = BASE.map(turns);

// ───────────────────────── building ─────────────────────────

const SIDES: Side[] = ['top', 'right', 'bottom', 'left'];
const across = (side: Side) => side === 'top' || side === 'bottom';

interface Rated {
  tray: Tray;
  shifts: number;
}

/** How close a tray is to what the level wants: on target first, then full, then few shapes free from the off. */
function score(r: Rated, want: Spec) {
  const [lo, hi] = want.shifts;
  const miss = r.shifts < lo ? lo - r.shifts : r.shifts > hi ? r.shifts - hi : 0;
  const free = r.tray.pieces.filter((p) => wayOut(r.tray, p)).length;
  const used = new Set(r.tray.pieces.map((p) => p.colour)).size;
  // Left to itself the climb drops one-way shapes (they make trays easier to break), so they count.
  const oneWay = want.oneWay ? Math.max(1, Math.round(want.oneWay * want.pieces)) : 0;
  const short = Math.max(0, oneWay - r.tray.pieces.filter((p) => p.axis).length);
  return -miss * 100 - (want.pieces - r.tray.pieces.length) * 6 - Math.max(0, free - 2) * 3 - (want.colours - used) * 20 - short * 15;
}

export function generate(level: number, seed: number, budget = 15000): Rated {
  const want = spec(level);
  const rand = mulberry32(seed);
  const pick = <T>(a: T[]) => a[Math.floor(rand() * a.length)];
  const { w, h } = want;

  // Gates: one per colour, two or three wide, spread round the walls.
  const gates: Gate[] = [];
  const sides = [...SIDES].sort(() => rand() - 0.5);
  for (let colour = 0; gates.length < want.colours && colour < 50; colour++) {
    const side = gates.length < 4 ? sides[gates.length] : pick(SIDES);
    const wall = across(side) ? w : h;
    const len = rand() < 0.35 ? 3 : 2;
    const at = Math.floor(rand() * (wall - len + 1));
    if (gates.some((g) => g.side === side && at < g.at + g.len + 1 && g.at < at + len + 1)) continue;
    gates.push({ side, at, len, colour: gates.length });
  }
  // Colours drawn from the whole set, so trays don't all look alike.
  const hues = [0, 1, 2, 3, 4, 5, 6, 7].sort(() => rand() - 0.5);
  gates.forEach((g) => (g.colour = hues[g.colour]));
  const stones: number[] = [];
  while (stones.length < want.stones) {
    const i = (1 + Math.floor(rand() * (h - 2))) * w + 1 + Math.floor(rand() * (w - 2));
    if (!stones.includes(i)) stones.push(i);
  }

  const total = WEIGHT.reduce((a, b) => a + b, 0);
  /** A new random shape for a gate, somewhere free in the tray (or null if it didn't fit). */
  const newPiece = (t: Tray, id: number, gate: Gate): Piece | null => {
    let r = rand() * total;
    let i = 0;
    while ((r -= WEIGHT[i]) > 0) i++;
    const cells = pick(SHAPES[i]);
    const [pw, ph] = extent(cells);
    if ((across(gate.side) ? pw : ph) > gate.len) return null;
    const axis: Axis | undefined = rand() < want.oneWay && cells.length > 1 ? (across(gate.side) ? 'y' : 'x') : undefined;
    const x = Math.floor(rand() * (w - pw + 1));
    const y = Math.floor(rand() * (h - ph + 1));
    if (!fits(t, cells, x, y, occupancy(t, id))) return null;
    return { id, colour: gate.colour, cells, x, y, out: false, ...(axis ? { axis } : {}) };
  };
  const rate = (t: Tray): Rated | null => {
    const sol = solve(t, budget);
    return sol ? { tray: t, shifts: sol.shifts } : null;
  };
  const withPiece = (t: Tray, p: Piece): Tray => {
    const pieces = [...t.pieces];
    pieces[p.id] = p;
    return { ...t, pieces };
  };

  // Grow: a shape at a time, each kept only if the tray can still be emptied.
  let cur: Rated = { tray: { w, h, gates, stones, pieces: [] }, shifts: 0 };
  for (let tries = 0, miss = 0; tries < 1500 && cur.tray.pieces.length < want.pieces; tries++, miss++) {
    const gate = miss < 40 ? gates[cur.tray.pieces.length % gates.length] : pick(gates);
    const p = newPiece(cur.tray, cur.tray.pieces.length, gate);
    if (!p) continue;
    const r = rate(withPiece(cur.tray, p));
    if (!r) continue;
    // While growing, lean towards the harder of the trays that work.
    if (r.shifts >= cur.shifts || rand() < 0.5) {
      cur = r;
      miss = 0;
    }
  }

  // Climb: change one shape at a time, keeping changes that don't make it worse.
  let best = score(cur, want);
  const [lo, hi] = want.shifts;
  for (let step = 0; step < 700; step++) {
    if (cur.shifts >= lo && cur.shifts <= hi && step > 60 && best > -10) break;
    const t = cur.tray;
    const victim = pick(t.pieces);
    let next: Piece | null = null;
    const roll = rand();
    if (roll < 0.45 || t.pieces.length >= want.pieces) {
      // Somewhere else, or a different shape in its place.
      next = roll < 0.25 ? { ...victim, x: Math.floor(rand() * w), y: Math.floor(rand() * h) } : newPiece(t, victim.id, pick(gates));
      if (next && !fits(t, next.cells, next.x, next.y, occupancy(t, victim.id))) next = null;
    } else next = newPiece(t, t.pieces.length, pick(gates));
    if (!next) continue;
    const r = rate(withPiece(t, next));
    if (!r) continue;
    const sc = score(r, want);
    if (sc >= best) [cur, best] = [r, sc];
  }
  // Colours whose gate got no shapes would only puzzle.
  cur.tray.gates = cur.tray.gates.filter((g) => cur.tray.pieces.some((p) => p.colour === g.colour));
  return cur;
}
