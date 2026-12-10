/**
 * Bunny Hop: the steps, the judging, the built-in tune, and listening to a song of the player's
 * own to find its beat. Pure: nothing here touches the screen or the speakers.
 */

/** Lanes across the board: left, down, up, right. */
export const LANES = 4;
export type Level = 'easy' | 'hard';

/** One arrow: when it reaches the line (seconds into the song) and in which lane. */
export interface Step {
  t: number;
  lane: number;
}

export interface Chart {
  steps: Step[];
  /** When the song is over, in seconds. */
  length: number;
}

// ───────────────────────── judging ─────────────────────────

export type Judgement = 'perfect' | 'great' | 'good' | 'miss';

/** How far off the beat (seconds, either way) still earns each judgement. */
export const WINDOW = { perfect: 0.05, great: 0.1, good: 0.16 } as const;
export const POINTS: Record<Judgement, number> = { perfect: 3, great: 2, good: 1, miss: 0 };

/** Each step's fate: waiting, hit, or gone by. */
export const WAITING = 0;
export const HIT = 1;
export const MISSED = 2;

export interface Tally {
  perfect: number;
  great: number;
  good: number;
  miss: number;
  combo: number;
  bestCombo: number;
  score: number;
}

export const newTally = (): Tally => ({ perfect: 0, great: 0, good: 0, miss: 0, combo: 0, bestCombo: 0, score: 0 });

export function judge(off: number): Judgement {
  const d = Math.abs(off);
  return d <= WINDOW.perfect ? 'perfect' : d <= WINDOW.great ? 'great' : d <= WINDOW.good ? 'good' : 'miss';
}

/**
 * A lane pressed at `time`: the waiting step in that lane nearest the line, if one is close
 * enough to count. `from` is where to start looking (steps before it are long gone).
 */
export function press(chart: Chart, fate: Uint8Array, lane: number, time: number, from = 0): { index: number; judgement: Judgement } | null {
  let best = -1;
  for (let i = from; i < chart.steps.length; i++) {
    const s = chart.steps[i];
    if (s.t > time + WINDOW.good) break;
    if (s.lane !== lane || fate[i] !== WAITING || s.t < time - WINDOW.good) continue;
    if (best < 0 || Math.abs(s.t - time) < Math.abs(chart.steps[best].t - time)) best = i;
  }
  return best < 0 ? null : { index: best, judgement: judge(chart.steps[best].t - time) };
}

export function count(tally: Tally, j: Judgement) {
  tally[j]++;
  tally.score += POINTS[j];
  tally.combo = j === 'miss' ? 0 : tally.combo + 1;
  tally.bestCombo = Math.max(tally.bestCombo, tally.combo);
}

/** Share of the best possible score, 0–100. */
export const percent = (tally: Tally, steps: number) => (steps ? Math.round((tally.score / (steps * POINTS.perfect)) * 100) : 0);

// ───────────────────────── the built-in tune ─────────────────────────

/**
 * A tune of our own ("Midnight Meadow"), written here bar by bar: the chord, and the melody as
 * eight eighth-notes (`-` holds the note before, `.` is a rest).
 */
type Bar = [chord: keyof typeof CHORDS, tune: string];

const CHORDS = {
  Am: { bass: 45, notes: [57, 60, 64] },
  F: { bass: 41, notes: [53, 57, 60] },
  C: { bass: 48, notes: [55, 60, 64] },
  G: { bass: 43, notes: [55, 59, 62] },
  Dm: { bass: 50, notes: [57, 62, 65] },
} as const;

const REST = '. . . . . . . .';
const INTRO: Bar[] = [
  ['Am', REST],
  ['G', REST],
];
const VERSE: Bar[] = [
  ['Am', 'E4 - A4 - A4 B4 C5 -'],
  ['F', 'C5 - B4 A4 A4 - . .'],
  ['C', 'G4 - C5 - C5 D5 E5 -'],
  ['G', 'D5 - - B4 D5 - . .'],
  ['Am', 'E5 - E5 D5 C5 - A4 -'],
  ['F', 'C5 - A4 - F4 - A4 -'],
  ['C', 'G4 - E4 G4 C5 - B4 -'],
  ['G', 'B4 - - - . . G4 -'],
];
const CHORUS: Bar[] = [
  ['F', 'A4 - C5 - F5 - E5 -'],
  ['C', 'E5 D5 C5 - G4 - . .'],
  ['G', 'B4 - D5 - G5 - F5 -'],
  ['Am', 'E5 - - - C5 - A4 -'],
  ['F', 'A4 - C5 - F5 - E5 -'],
  ['C', 'G5 - E5 - C5 - D5 -'],
  ['G', 'D5 - B4 - D5 E5 D5 -'],
  ['Am', 'A4 - - - - - . .'],
];
const BRIDGE: Bar[] = [
  ['Dm', 'D5 - F5 - A5 - F5 -'],
  ['Am', 'E5 - C5 - A4 - - -'],
  ['F', 'F4 A4 C5 A4 F4 A4 C5 -'],
  ['G', 'D5 - B4 - G4 - . .'],
  ['Dm', 'D5 - F5 - A5 - F5 -'],
  ['Am', 'E5 - C5 - E5 - - -'],
  ['F', 'F5 - E5 - D5 - C5 -'],
  ['G', 'B4 - D5 - G5 - - -'],
];
const OUTRO: Bar[] = [
  ['F', 'A4 - C5 - F5 - - -'],
  ['Am', 'E5 - - - - - - -'],
];

export const TUNE = {
  bpm: 126,
  bars: [...INTRO, ...VERSE, ...CHORUS, ...VERSE, ...CHORUS, ...BRIDGE, ...CHORUS, ...OUTRO],
  /** Bars at the start and end with no drums but the hi-hat counting. */
  quiet: INTRO.length,
};
export type Tune = typeof TUNE;

/** A breath of silence before the first bar, so the music never starts mid-tap. */
const LEAD_IN = 0.4;

const SEMITONE: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
/** "A4" → 69. */
export const midi = (name: string) => SEMITONE[name[0]] + (name[1] === '#' ? 1 : 0) + 12 * (Number(name.slice(-1)) + 1);

/** The melody as notes: when each starts and how long it's held, in beats. */
export function melody(tune: Tune = TUNE): { at: number; len: number; midi: number }[] {
  const notes: { at: number; len: number; midi: number }[] = [];
  let held = false;
  tune.bars.forEach(([, bar], b) =>
    bar.split(' ').forEach((token, i) => {
      if (token === '-') {
        if (held) notes[notes.length - 1].len += 0.5;
      } else if (token === '.') held = false;
      else {
        notes.push({ at: b * 4 + i / 2, len: 0.5, midi: midi(token) });
        held = true;
      }
    }),
  );
  return notes;
}

/**
 * Steps for the built-in tune: they follow the melody. Easy keeps the notes that land on the
 * first and third beat of the bar; hard takes every note, with a jump (two arrows at once) every other bar.
 */
export function tuneChart(level: Level, tune: Tune = TUNE): Chart {
  const beat = 60 / tune.bpm;
  const notes = melody(tune);
  // The melody's notes from low to high: a step up the scale is a step across the lanes.
  const scale = [...new Set(notes.map((n) => n.midi))].sort((a, b) => a - b);
  const steps: Step[] = [];
  for (const n of notes) {
    if (level === 'easy' && n.at % 2) continue;
    const t = LEAD_IN + n.at * beat;
    const lane = scale.indexOf(n.midi) % LANES;
    steps.push({ t, lane });
    if (level === 'hard' && n.at % 8 === 0) steps.push({ t, lane: (lane + 2) % LANES });
  }
  return { steps, length: LEAD_IN + tune.bars.length * 4 * beat + 1 };
}

export type Voice = 'lead' | 'bass' | 'pad' | 'kick' | 'snare' | 'hat';
/** One sound of the band: when (seconds), which instrument, what note, how long. */
export interface SongEvent {
  t: number;
  voice: Voice;
  midi: number;
  len: number;
}

/** Everything the band plays, in order. */
export function songEvents(tune: Tune = TUNE): SongEvent[] {
  const beat = 60 / tune.bpm;
  const events: SongEvent[] = [];
  const add = (at: number, voice: Voice, note: number, len: number) => events.push({ t: LEAD_IN + at * beat, voice, midi: note, len: len * beat });
  for (const n of melody(tune)) add(n.at, 'lead', n.midi, n.len);
  tune.bars.forEach(([name], b) => {
    const chord = CHORDS[name];
    const at = b * 4;
    const quiet = b < tune.quiet || b >= tune.bars.length - 1;
    // Strummed on the one, and again just ahead of the three.
    for (const note of chord.notes) {
      add(at, 'pad', note, 1.4);
      if (!quiet) add(at + 1.5, 'pad', note, 2.3);
    }
    for (let i = 0; i < 8; i++) {
      add(at + i / 2, 'hat', i % 2 ? 0 : 1, 0.25);
      if (quiet) continue;
      // The bass walks in eighths, hopping up an octave off the beat.
      add(at + i / 2, 'bass', chord.bass + (i % 4 === 3 ? 12 : 0), 0.45);
      if (i % 4 === 0) add(at + i / 2, 'kick', 0, 0.25);
      if (i % 4 === 2) add(at + i / 2, 'snare', 0, 0.25);
    }
    if (quiet) add(at, 'bass', chord.bass, 3.5);
  });
  return events.sort((a, b) => a.t - b.t);
}

// ───────────────────────── a song of your own ─────────────────────────

export interface Analysis {
  /** When each beat falls, in seconds. */
  beats: number[];
  /** How sharply the sound gets louder, frame by frame: peaks are drum hits and note starts. */
  flux: Float32Array;
  /** Seconds per frame of `flux`. */
  hop: number;
}

/**
 * Listen to a recording and find its beat: how loud it is every hundredth of a second, where
 * that jumps (onsets), the tempo those jumps repeat at, and then each beat in turn, nudged
 * towards the nearest jump so a band that drifts a little is still followed.
 */
export function analyse(channels: Float32Array[], rate: number): Analysis {
  const size = Math.round(rate * 0.01);
  const hop = size / rate;
  const n = Math.floor(channels[0].length / size);
  const flux = new Float32Array(n);
  let before = 0;
  for (let i = 0; i < n; i++) {
    let sum = 0;
    for (const ch of channels) for (let j = i * size, end = j + size; j < end; j++) sum += ch[j] * ch[j];
    const loud = Math.log1p(100 * Math.sqrt(sum / (size * channels.length)));
    if (i) flux[i] = Math.max(0, loud - before);
    before = loud;
  }
  // Slightly blurred, so a beat a frame early or late still counts towards the tempo.
  const soft = new Float32Array(n);
  for (let i = 1; i < n - 1; i++) soft[i] = flux[i] + (flux[i - 1] + flux[i + 1]) / 2;

  // The tempo: the gap (between 85 and 180 beats a minute) at which the onsets best repeat.
  let lag = 1;
  let top = -1;
  for (let l = Math.floor(60 / 180 / hop); l <= Math.ceil(60 / 85 / hop); l++) {
    let sum = 0;
    for (let i = 0; i + l < n; i++) sum += soft[i] * soft[i + l];
    if (sum / Math.max(1, n - l) > top) {
      top = sum / Math.max(1, n - l);
      lag = l;
    }
  }
  // Whole frames are too coarse over a whole song: try gaps a hundredth of a frame apart, and
  // every place the first beat could fall, for the comb that catches the most.
  let period = lag;
  let phase = 0;
  top = -1;
  for (let p = lag - 1; p <= lag + 1; p += 0.01) {
    for (let ph = 0; ph < p; ph++) {
      let sum = 0;
      for (let x = ph; x < n - 0.5; x += p) sum += soft[Math.round(x)];
      if (sum > top) {
        top = sum;
        period = p;
        phase = ph;
      }
    }
  }

  let mean = 0;
  for (let i = 0; i < n; i++) mean += flux[i] / Math.max(1, n);
  const beats: number[] = [];
  for (let x = phase; x < n; ) {
    beats.push(x * hop);
    let next = x + period;
    let peak = -1;
    let high = mean * 2;
    for (let i = Math.max(0, Math.round(next) - 4); i <= Math.min(n - 1, Math.round(next) + 4); i++) {
      if (flux[i] > high) {
        high = flux[i];
        peak = i;
      }
    }
    if (peak >= 0) next += 0.3 * (peak - next);
    x = next;
  }
  return { beats, flux, hop };
}

/** A small seeded dice, so the same song always gets the same steps. */
function dice(seed: number) {
  let s = seed >>> 0 || 1;
  return (n: number) => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return Math.floor((s / 2 ** 32) * n);
  };
}

/**
 * Steps for a song of the player's own: on the beats where something audibly happens (easy),
 * and between them too where the music is busy (hard).
 */
export function beatChart(a: Analysis, level: Level, length: number): Chart {
  const strength = (t: number) => {
    const i = Math.round(t / a.hop);
    let top = 0;
    for (let k = Math.max(0, i - 2); k <= Math.min(a.flux.length - 1, i + 2); k++) top = Math.max(top, a.flux[k]);
    return top;
  };
  const inSong = (t: number) => t >= 2 && t <= length - 1;
  const on = a.beats.filter(inSong).map((t) => ({ t, s: strength(t) }));
  const off = a.beats
    .slice(1)
    .map((t, i) => (t + a.beats[i]) / 2)
    .filter(inSong)
    .map((t) => ({ t, s: strength(t) }));
  /** The strength that `share` of the slots fall below. */
  const cut = (slots: { s: number }[], share: number) => slots.map((x) => x.s).sort((x, y) => x - y)[Math.floor(slots.length * share)] ?? 0;
  const onCut = cut(on, level === 'easy' ? 0.3 : 0.1);
  const offCut = cut(off, 0.6);
  const picked = [...on.filter((x) => x.s >= onCut), ...(level === 'hard' ? off.filter((x) => x.s > offCut) : [])].sort((x, y) => x.t - y.t);

  const roll = dice(a.beats.length * 7919 + picked.length);
  const steps: Step[] = [];
  for (const { t } of picked) {
    let lane = roll(LANES);
    // Never the same lane three times running.
    const n = steps.length;
    if (n >= 2 && steps[n - 1].lane === lane && steps[n - 2].lane === lane) lane = (lane + 1 + roll(LANES - 1)) % LANES;
    steps.push({ t, lane });
  }
  return { steps, length };
}
