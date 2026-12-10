import type { audioEngine } from '../../ui/feedback';
import type { SongEvent } from './chart';

type Engine = NonNullable<ReturnType<typeof audioEngine>>;

/** Something playing a song: the game asks it what time it is and judges the taps against that. */
export interface Player {
  /** Seconds into the song, as the player hears it right now. */
  time(): number;
  /** Called every frame: line up the sounds that are about to be due. */
  pump(): void;
  stop(): void;
}

/** How far ahead of the clock sounds are handed to the audio engine, in seconds. */
const AHEAD = 0.3;

const hz = (midi: number) => 440 * 2 ** ((midi - 69) / 12);

/** How long a sound takes from being due to leaving the speaker. */
const lag = (ctx: AudioContext) => (ctx.baseLatency || 0) + (('outputLatency' in ctx && ctx.outputLatency) || 0);

/** With sound off the song still runs, silently, off the ordinary clock. */
export function silentPlayer(): Player {
  const start = performance.now() + 120;
  return { time: () => (performance.now() - start) / 1000, pump() {}, stop() {} };
}

/** A recording, played as it is. */
export function playBuffer({ ctx }: Engine, buffer: AudioBuffer): Player {
  const start = ctx.currentTime + 0.12;
  const src = ctx.createBufferSource();
  src.buffer = buffer;
  const g = ctx.createGain();
  g.gain.value = 0.9;
  src.connect(g).connect(ctx.destination);
  src.start(start);
  return {
    time: () => ctx.currentTime - start - lag(ctx),
    pump() {},
    stop() {
      g.gain.setTargetAtTime(0, ctx.currentTime, 0.03);
      src.stop(ctx.currentTime + 0.2);
    },
  };
}

/** The built-in tune, played by a little synthesised band. */
export function playSong(a: Engine, events: SongEvent[]): Player {
  const { ctx } = a;
  const start = ctx.currentTime + 0.12;
  // Everything goes through these two, so stopping the song is turning them down.
  const band = ctx.createGain();
  band.connect(a.out);
  const cymbals = ctx.createGain();
  cymbals.connect(a.bright);
  // The strummed chords share one soft filter.
  const strum = ctx.createBiquadFilter();
  strum.type = 'lowpass';
  strum.frequency.value = 1100;
  strum.Q.value = 0.4;
  strum.connect(band);

  /** One note: `shape` of wave, straight up to `gain`, then dying away over its length. */
  const note = (t: number, shape: OscillatorType, freq: number, len: number, gain: number, to: AudioNode, hold = 0.5) => {
    const osc = ctx.createOscillator();
    osc.type = shape;
    osc.frequency.value = freq;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(gain, t + 0.012);
    g.gain.exponentialRampToValueAtTime(Math.max(0.0001, gain * hold), t + len);
    g.gain.exponentialRampToValueAtTime(0.0001, t + len + 0.12);
    osc.connect(g).connect(to);
    osc.start(t);
    osc.stop(t + len + 0.15);
    return osc;
  };

  const hiss = (t: number, type: BiquadFilterType, freq: number, dur: number, gain: number) => {
    const src = ctx.createBufferSource();
    src.buffer = a.noise;
    const f = ctx.createBiquadFilter();
    f.type = type;
    f.frequency.value = freq;
    const g = ctx.createGain();
    g.gain.setValueAtTime(gain, t);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    src.connect(f).connect(g).connect(cymbals);
    src.start(t, Math.random() * 0.5);
    src.stop(t + dur + 0.02);
  };

  const play = (e: SongEvent, t: number) => {
    if (e.voice === 'lead') {
      // A reedy whistle: a triangle with a quiet octave on top, and a wobble once it's held.
      const osc = note(t, 'triangle', hz(e.midi), e.len, 0.2, band, 0.6);
      note(t, 'sine', hz(e.midi) * 2, e.len, 0.05, band, 0.3);
      if (e.len > 0.4) {
        const lfo = ctx.createOscillator();
        const depth = ctx.createGain();
        lfo.frequency.value = 5.5;
        depth.gain.setValueAtTime(0, t + 0.2);
        depth.gain.linearRampToValueAtTime(9, t + 0.45);
        lfo.connect(depth).connect(osc.detune);
        lfo.start(t);
        lfo.stop(t + e.len + 0.15);
      }
    } else if (e.voice === 'bass') note(t, 'triangle', hz(e.midi), e.len, 0.24, band, 0.25);
    else if (e.voice === 'pad') note(t, 'sawtooth', hz(e.midi), e.len, 0.035, strum, 0.2);
    else if (e.voice === 'kick') {
      const osc = note(t, 'sine', 50, 0.16, 0.5, band, 0.02);
      osc.frequency.setValueAtTime(150, t);
      osc.frequency.exponentialRampToValueAtTime(50, t + 0.09);
    } else if (e.voice === 'snare') {
      hiss(t, 'bandpass', 1900, 0.13, 0.2);
      note(t, 'triangle', 190, 0.06, 0.1, band, 0.05);
    } else hiss(t, 'highpass', 7000, 0.04, e.midi ? 0.07 : 0.04);
  };

  let next = 0;
  return {
    time: () => ctx.currentTime - start - lag(ctx),
    pump() {
      const until = ctx.currentTime - start + AHEAD;
      for (; next < events.length && events[next].t < until; next++) play(events[next], start + events[next].t);
    },
    stop() {
      next = events.length;
      band.gain.setTargetAtTime(0, ctx.currentTime, 0.03);
      cymbals.gain.setTargetAtTime(0, ctx.currentTime, 0.03);
      window.setTimeout(() => {
        band.disconnect();
        cymbals.disconnect();
      }, 400);
    },
  };
}
