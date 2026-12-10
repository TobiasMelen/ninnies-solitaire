import { describe, expect, it } from 'vitest';
import { HIT, LANES, TUNE, WAITING, WINDOW, analyse, beatChart, count, judge, melody, newTally, percent, press, songEvents, tuneChart } from './chart';

describe('the built-in tune', () => {
  it('has eight eighth-notes in every bar', () => {
    for (const [, bar] of TUNE.bars) expect(bar.split(' ')).toHaveLength(8);
  });

  it('gives steps in order, in the four lanes, after a moment to get ready', () => {
    for (const level of ['easy', 'hard'] as const) {
      const c = tuneChart(level);
      expect(c.steps.length).toBeGreaterThan(50);
      expect(c.steps[0].t).toBeGreaterThan(2);
      c.steps.forEach((s, i) => {
        expect(s.lane).toBeGreaterThanOrEqual(0);
        expect(s.lane).toBeLessThan(LANES);
        if (i) expect(s.t).toBeGreaterThanOrEqual(c.steps[i - 1].t);
        expect(s.t).toBeLessThan(c.length);
      });
    }
  });

  it('is busier on hard, and never asks for the same lane twice at once', () => {
    const easy = tuneChart('easy');
    const hard = tuneChart('hard');
    expect(hard.steps.length).toBeGreaterThan(easy.steps.length * 1.3);
    hard.steps.forEach((s, i) => {
      if (i && s.t === hard.steps[i - 1].t) expect(s.lane).not.toBe(hard.steps[i - 1].lane);
    });
  });

  it('puts a step on every melody note on hard', () => {
    const times = new Set(tuneChart('hard').steps.map((s) => s.t));
    expect(times.size).toBe(melody().length);
  });

  it('plays the band in time order', () => {
    const events = songEvents();
    events.forEach((e, i) => i && expect(e.t).toBeGreaterThanOrEqual(events[i - 1].t));
    expect(new Set(events.map((e) => e.voice))).toEqual(new Set(['lead', 'bass', 'pad', 'kick', 'snare', 'hat']));
  });
});

describe('judging', () => {
  it('is kinder the closer the tap', () => {
    expect(judge(0.01)).toBe('perfect');
    expect(judge(-0.08)).toBe('great');
    expect(judge(0.14)).toBe('good');
    expect(judge(0.3)).toBe('miss');
  });

  it('takes the nearest waiting step in the lane, and only once', () => {
    const chart = { steps: [{ t: 1, lane: 0 }, { t: 1.1, lane: 0 }, { t: 1.1, lane: 2 }], length: 3 };
    const fate = new Uint8Array(3);
    expect(press(chart, fate, 1, 1.1)).toBeNull();
    expect(press(chart, fate, 0, 1.5)).toBeNull();
    const first = press(chart, fate, 0, 1.08)!;
    expect(first).toEqual({ index: 1, judgement: 'perfect' });
    fate[first.index] = HIT;
    expect(press(chart, fate, 0, 1.08)).toEqual({ index: 0, judgement: 'great' });
    expect(fate[2]).toBe(WAITING);
    expect(press(chart, fate, 0, 1 + WINDOW.good + 0.01, 0)?.index).toBeUndefined();
  });

  it('keeps score and combos', () => {
    const tally = newTally();
    count(tally, 'perfect');
    count(tally, 'good');
    count(tally, 'miss');
    count(tally, 'great');
    expect(tally).toMatchObject({ score: 6, combo: 1, bestCombo: 2, miss: 1 });
    expect(percent(tally, 4)).toBe(50);
  });
});

describe('a song of your own', () => {
  /** A click every `gap` seconds, the first at `first`, with every other one louder. */
  function clicks(rate: number, seconds: number, gap: number, first: number) {
    const data = new Float32Array(rate * seconds);
    for (let k = 0, t = first; t < seconds - 0.1; t += gap, k++) {
      const at = Math.round(t * rate);
      for (let i = 0; i < rate * 0.03; i++) data[at + i] = (k % 2 ? 0.5 : 0.9) * Math.sin(i * 0.9) * Math.exp(-i / (rate * 0.008));
    }
    return data;
  }

  it('finds the beat of a click track, all the way through', () => {
    const gap = 60 / 129;
    const a = analyse([clicks(8000, 60, gap, 0.2)], 8000);
    expect(a.beats.length).toBeGreaterThan(120);
    for (const b of a.beats.filter((t) => t > 1 && t < 58)) {
      const nearest = 0.2 + Math.round((b - 0.2) / gap) * gap;
      expect(Math.abs(b - nearest), `beat at ${b.toFixed(2)}`).toBeLessThan(0.03);
    }
  });

  it('makes steps on the beats, more of them on hard', () => {
    const a = analyse([clicks(8000, 40, 0.5, 0.25)], 8000);
    const easy = beatChart(a, 'easy', 40);
    const hard = beatChart(a, 'hard', 40);
    expect(easy.steps.length).toBeGreaterThan(30);
    expect(hard.steps.length).toBeGreaterThanOrEqual(easy.steps.length);
    expect(easy.steps[0].t).toBeGreaterThanOrEqual(2);
    easy.steps.forEach((s, i) => {
      expect(s.lane).toBeLessThan(LANES);
      if (i >= 2) expect(s.lane === easy.steps[i - 1].lane && s.lane === easy.steps[i - 2].lane).toBe(false);
    });
    expect(beatChart(a, 'easy', 40)).toEqual(easy);
  });
});
