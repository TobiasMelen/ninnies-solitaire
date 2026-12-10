import cardTakeUrl from '../assets/sounds/card-take.mp3?url';
import { onSettings, settings } from './settings';

// Everything is synthesised with WebAudio so there are no audio assets to load.
let ctx: AudioContext | null = null;
let out: AudioNode | null = null;
/** Full-range output that skips the soft high-cut, for sounds that must sparkle (breaking glass). */
let bright: AudioNode | null = null;
let noise: AudioBuffer | null = null;
/** Recorded card slide (see assets/sounds/CREDITS.txt); synthesised fallback until it's decoded. */
let cardTake: AudioBuffer | null = null;
let cardTakeLoading = false;

export function unlockAudio() {
  if (!settings.sound) return;
  try {
    // 'playback' lets sounds play with the ringer switch on silent ('ambient' would mute them).
    const session = (navigator as Navigator & { audioSession?: { type: string } }).audioSession;
    if (session && session.type !== 'playback') session.type = 'playback';
    // Tell the OS there's nothing "now playing", so it has no reason to show media controls.
    if ('mediaSession' in navigator) {
      navigator.mediaSession.metadata = null;
      navigator.mediaSession.playbackState = 'none';
    }
    if (!ctx) {
      ctx = new AudioContext();
      // A gentle compressor glues the layered sounds together and keeps stacked deals from clipping.
      const comp = ctx.createDynamicsCompressor();
      comp.threshold.value = -18;
      comp.ratio.value = 4;
      const master = ctx.createGain();
      master.gain.value = 0.6;
      // Roll off the top end so nothing ever sounds clicky or shrill.
      const warm = ctx.createBiquadFilter();
      warm.type = 'lowpass';
      warm.frequency.value = 2600;
      warm.Q.value = 0.5;
      master.connect(warm).connect(comp).connect(ctx.destination);
      out = master;
      const open = ctx.createGain();
      open.gain.value = 0.55;
      open.connect(comp);
      bright = open;
      const a = ctx;
      document.addEventListener('visibilitychange', () => {
        if (document.hidden) void a.suspend();
        else if (settings.sound) void a.resume();
      });
      noise = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate);
      const d = noise.getChannelData(0);
      for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
    }
    if (!cardTakeLoading) {
      cardTakeLoading = true;
      const a = ctx;
      fetch(cardTakeUrl)
        .then((r) => r.arrayBuffer())
        .then((buf) => a.decodeAudioData(buf))
        .then((b) => (cardTake = b))
        .catch(() => (cardTakeLoading = false));
    }
    // iOS uses 'interrupted' as well as 'suspended', and only unlocks once something is
    // played inside a gesture it trusts (touchend/click, not touch pointerdown), so keep trying.
    if (ctx.state !== 'running') {
      ctx.resume().catch(() => {});
      const src = ctx.createBufferSource();
      src.buffer = ctx.createBuffer(1, 1, 22050);
      src.connect(ctx.destination);
      src.start();
    }
  } catch {
    ctx = null;
  }
}

// With sound off, pause the engine entirely (including the keep-alive) to save battery.
onSettings((s) => {
  if (!s.sound && ctx && ctx.state === 'running') void ctx.suspend();
});

export const audioState = () => ctx?.state ?? 'none';

/** Built-in output delay of this device's audio path in ms (Bluetooth and many Androids add a lot). */
export function audioLatency(): string {
  if (!ctx) return 'audio not started';
  const base = Math.round((ctx.baseLatency || 0) * 1000);
  const output = 'outputLatency' in ctx ? Math.round((ctx.outputLatency || 0) * 1000) : NaN;
  return `audio ${ctx.state} · base ${base}ms · output ${Number.isNaN(output) ? '?' : output}ms · ${ctx.sampleRate}Hz`;
}

function ready(): AudioContext | null {
  if (!settings.sound) return null;
  unlockAudio();
  return ctx && ctx.state === 'running' ? ctx : null;
}

/** The running sound engine, for a game that plays music of its own against the engine's clock. */
export function audioEngine() {
  const a = ready();
  return a && out && bright && noise ? { ctx: a, out, bright, noise } : null;
}

function noiseSource(a: AudioContext) {
  const src = a.createBufferSource();
  src.buffer = noise;
  src.loop = true;
  return src;
}

/** Soft low-passed noise tap: a card edge touching the table. */
function tap(freq: number, dur: number, gain: number, when = 0) {
  const a = ready();
  if (!a || !noise || !out) return;
  const t = a.currentTime + when;
  const src = noiseSource(a);
  const filter = a.createBiquadFilter();
  filter.type = 'lowpass';
  filter.frequency.value = freq;
  filter.Q.value = 0.3;
  const g = a.createGain();
  g.gain.setValueAtTime(0.0001, t);
  g.gain.linearRampToValueAtTime(gain, t + 0.006);
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  src.connect(filter).connect(g).connect(out);
  src.start(t, Math.random() * 0.5);
  src.stop(t + dur + 0.02);
}

/** A wooden block knocked: a short note that drops in pitch as it dies, like a hollow toy brick. */
function knock(freq: number, gain: number, when = 0, dur = 0.09) {
  const a = ready();
  if (!a || !out) return;
  const t = a.currentTime + when;
  const osc = a.createOscillator();
  osc.type = 'triangle';
  osc.frequency.setValueAtTime(freq * 1.6, t);
  osc.frequency.exponentialRampToValueAtTime(freq, t + 0.025);
  const g = a.createGain();
  g.gain.setValueAtTime(0.0001, t);
  g.gain.linearRampToValueAtTime(gain, t + 0.004);
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  osc.connect(g).connect(out);
  osc.start(t);
  osc.stop(t + dur + 0.02);
}

/** Card sliding over felt: a sweeping band of noise with its top end cut off and soft fades. */
function swoosh(dur: number, gain: number, when = 0, from = 450, to = 1300) {
  const a = ready();
  if (!a || !noise || !out) return;
  const t = a.currentTime + when;
  const src = noiseSource(a);
  const band = a.createBiquadFilter();
  band.type = 'bandpass';
  band.Q.value = 0.55;
  band.frequency.setValueAtTime(from, t);
  band.frequency.exponentialRampToValueAtTime(to, t + dur);
  const high = a.createBiquadFilter();
  high.type = 'highpass';
  high.frequency.value = 180;
  const top = a.createBiquadFilter();
  top.type = 'lowpass';
  top.frequency.value = 1700;
  top.Q.value = 0.4;
  const g = a.createGain();
  const peak = t + dur * 0.45;
  g.gain.setValueAtTime(0, t);
  g.gain.linearRampToValueAtTime(gain, peak);
  g.gain.setTargetAtTime(0, peak, dur * 0.22);
  src.connect(band).connect(high).connect(top).connect(g).connect(out);
  src.start(t, Math.random() * 0.5);
  src.stop(t + dur * 1.8);
}

/** Low, soft body of a card settling on felt. */
function thump(gain: number, when = 0, pitch = 1) {
  const a = ready();
  if (!a || !out) return;
  const t = a.currentTime + when;
  const osc = a.createOscillator();
  osc.frequency.setValueAtTime(130 * pitch, t);
  osc.frequency.exponentialRampToValueAtTime(65 * pitch, t + 0.08);
  const g = a.createGain();
  g.gain.setValueAtTime(0.0001, t);
  g.gain.linearRampToValueAtTime(gain, t + 0.008);
  g.gain.exponentialRampToValueAtTime(0.0001, t + 0.11);
  osc.connect(g).connect(out);
  osc.start(t);
  osc.stop(t + 0.13);
}

function tone(freq: number, dur: number, gain: number, when = 0) {
  const a = ready();
  if (!a || !out) return;
  const t = a.currentTime + when;
  const osc = a.createOscillator();
  osc.type = 'sine';
  osc.frequency.value = freq;
  const g = a.createGain();
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(gain, t + 0.02);
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  osc.connect(g).connect(out);
  osc.start(t);
  osc.stop(t + dur + 0.02);
}

/** The recording starts with ~180 ms of near-silence; skip it so the sound is instant. */
const TAKE_OFFSET = 0.18;

/** Play the recorded card slide with a little random pitch so repeats don't sound identical. */
function sample(gain: number, when = 0, rate = 1, opts: { length?: number; lowpass?: number } = {}): boolean {
  const a = ready();
  if (!a || !out || !cardTake) return false;
  const t = a.currentTime + when;
  const src = a.createBufferSource();
  src.buffer = cardTake;
  src.playbackRate.value = rate * (0.94 + Math.random() * 0.12);
  const g = a.createGain();
  // A few ms fade-in so starting mid-recording never clicks.
  g.gain.setValueAtTime(0, t);
  g.gain.linearRampToValueAtTime(gain, t + 0.008);
  if (opts.length) {
    g.gain.setValueAtTime(gain, t + opts.length * 0.6);
    g.gain.linearRampToValueAtTime(0, t + opts.length);
  }
  let node: AudioNode = src;
  if (opts.lowpass) {
    const lp = a.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = opts.lowpass;
    lp.Q.value = 0.3;
    node = node.connect(lp);
  }
  node.connect(g).connect(out);
  src.start(t, TAKE_OFFSET, opts.length);
  return true;
}

/** Bell: a sine with two quieter overtones that decay faster, so it rings rather than beeps. */
function bell(freq: number, dur: number, gain: number, when = 0) {
  tone(freq, dur, gain, when);
  tone(freq * 2, dur * 0.6, gain * 0.35, when);
  tone(freq * 3, dur * 0.35, gain * 0.12, when);
}

/** Soft brass: two detuned saws through a low-pass that opens on the attack. */
function brass(freq: number, dur: number, gain: number, when = 0) {
  const a = ready();
  if (!a || !out) return;
  const t = a.currentTime + when;
  const filter = a.createBiquadFilter();
  filter.type = 'lowpass';
  filter.Q.value = 0.7;
  filter.frequency.setValueAtTime(400, t);
  filter.frequency.linearRampToValueAtTime(1800, t + 0.06);
  filter.frequency.exponentialRampToValueAtTime(900, t + dur);
  const g = a.createGain();
  g.gain.setValueAtTime(0.0001, t);
  g.gain.linearRampToValueAtTime(gain, t + 0.04);
  g.gain.setValueAtTime(gain * 0.8, t + Math.max(0.05, dur - 0.12));
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur + 0.25);
  filter.connect(g).connect(out);
  for (const detune of [-7, 7]) {
    const osc = a.createOscillator();
    osc.type = 'sawtooth';
    osc.frequency.value = freq;
    osc.detune.value = detune;
    osc.connect(filter);
    osc.start(t);
    osc.stop(t + dur + 0.3);
  }
}

/** Band-limited noise tick: a piece of glass skittering (higher `q` rings more, like a tink). */
function crackle(freq: number, dur: number, gain: number, when = 0, q = 2.5) {
  const a = ready();
  if (!a || !noise || !bright) return;
  const t = a.currentTime + when;
  const src = noiseSource(a);
  const bp = a.createBiquadFilter();
  bp.type = 'bandpass';
  bp.frequency.value = freq;
  bp.Q.value = q;
  const g = a.createGain();
  g.gain.setValueAtTime(0.0001, t);
  g.gain.linearRampToValueAtTime(gain, t + 0.002);
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  src.connect(bp).connect(g).connect(bright);
  src.start(t, Math.random() * 0.5);
  src.stop(t + dur + 0.02);
}

/** Bright noise burst through a high-pass: the crack of glass or a cymbal-ish hit. */
function burst(cutoff: number, dur: number, gain: number, when = 0) {
  const a = ready();
  if (!a || !noise || !bright) return;
  const t = a.currentTime + when;
  const src = noiseSource(a);
  const hp = a.createBiquadFilter();
  hp.type = 'highpass';
  hp.frequency.value = cutoff;
  const g = a.createGain();
  g.gain.setValueAtTime(0.0001, t);
  g.gain.linearRampToValueAtTime(gain, t + 0.003);
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  src.connect(hp).connect(g).connect(bright);
  src.start(t, Math.random() * 0.5);
  src.stop(t + dur + 0.02);
}

/** Detuned sawtooth chord through a low-pass: a theatre-organ stab. */
function organ(freqs: number[], dur: number, gain: number, when = 0) {
  const a = ready();
  if (!a || !out) return;
  const t = a.currentTime + when;
  const lp = a.createBiquadFilter();
  lp.type = 'lowpass';
  lp.frequency.setValueAtTime(2400, t);
  lp.frequency.exponentialRampToValueAtTime(700, t + dur);
  const g = a.createGain();
  g.gain.setValueAtTime(0.0001, t);
  g.gain.linearRampToValueAtTime(gain, t + 0.015);
  g.gain.setValueAtTime(gain * 0.85, t + dur * 0.6);
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  lp.connect(g).connect(out);
  for (const f of freqs) {
    for (const detune of [-9, 0, 9]) {
      const osc = a.createOscillator();
      osc.type = 'sawtooth';
      osc.frequency.value = f;
      osc.detune.value = detune;
      // Old-cinema wobble.
      const lfo = a.createOscillator();
      const depth = a.createGain();
      lfo.frequency.value = 5.5;
      depth.gain.value = 6;
      lfo.connect(depth).connect(osc.detune);
      osc.connect(lp);
      osc.start(t);
      lfo.start(t);
      osc.stop(t + dur + 0.05);
      lfo.stop(t + dur + 0.05);
    }
  }
}

/** A card settling on the table. */
/** A card settling on the table; slightly different every time so repeats don't drone. */
const land = (when = 0, gain = 1) => {
  const vary = () => 0.88 + Math.random() * 0.24;
  tap(1400 * vary(), 0.06 + Math.random() * 0.025, 0.12 * gain * vary(), when);
  thump(0.14 * gain * vary(), when, vary());
};

export const sfx = {
  /** Lifting a card off the pile. */
  pick: () => {
    // Just the start of the slide, before the snap: a card leaving the pile.
    if (!sample(0.45, 0, 0.95, { length: 0.14, lowpass: 2200 })) swoosh(0.1, 0.06, 0, 900, 500);
  },
  /** Dropped where the finger let go: barely any travel, just the landing. */
  drop: () => land(0.02),
  /** Card sweeping across the table, landing when the animation does. */
  /** `landAt`: seconds until the card visibly arrives, so the landing lines up with the animation. */
  move: (cards = 1, landAt = 0.18) => {
    // Same recording as the deal (that one sounds right), then a soft version of the drop.
    if (!sample(0.42, 0, 1, { lowpass: 1900 })) swoosh(landAt, 0.08);
    land(landAt, Math.min(0.7, 0.45 + cards * 0.03));
  },
  /** A face-down card turning over: a soft double flick. */
  flip: (when = 0) => {
    tap(2000, 0.04, 0.06, when);
    tap(1500, 0.05, 0.05, when + 0.045);
  },
  /** Drawing cards into a hand: a quick riffle of soft slides, one per card. */
  draw: (cards: number, when = 0) => {
    for (let i = 0; i < cards; i++) {
      const at = when + i * (0.07 + Math.random() * 0.03);
      if (!sample(0.28 + Math.random() * 0.1, at, 1.15 + Math.random() * 0.15, { length: 0.12, lowpass: 2400 })) swoosh(0.12, 0.05, at, 700, 1500);
    }
  },
  /** One card flying off the stock. */
  deal: (when = 0) => {
    if (!sample(0.8, when, 1.1)) {
      swoosh(0.18, 0.07, when, 500, 1500);
      tap(1200, 0.05, 0.05, when + 0.16);
    }
  },
  /** Shuffle-in at the start of a game. */
  shuffle: () => {
    for (let i = 0; i < 12; i++) tap(1200 + Math.random() * 600, 0.035, 0.04, i * 0.03);
  },
  /** A muted "nope". */
  invalid: () => {
    tone(196, 0.16, 0.07);
    tone(165, 0.2, 0.06, 0.08);
  },
  /** A finished K→A stack: the cards whoosh off, then a bright rising bell arpeggio. */
  complete: () => {
    for (let i = 0; i < 5; i++) swoosh(0.16, 0.06, i * 0.06, 600, 1600);
    thump(0.16, 0.25);
    [523, 659, 784, 1047].forEach((f, i) => bell(f, i === 3 ? 1.4 : 0.7, 0.11, 0.25 + i * 0.085));
    bell(1319, 1.2, 0.05, 0.25 + 4 * 0.085);
  },
  /** Winning the game: a short fanfare ending on a held major chord, with sparkles on top. */
  win: () => {
    const beat = 0.15;
    const notes: [number, number, number][] = [
      [523, 0, 0.12],
      [523, 1, 0.12],
      [523, 2, 0.12],
      [659, 3, 0.42],
      [587, 6, 0.12],
      [659, 7, 0.12],
    ];
    notes.forEach(([f, at, dur]) => brass(f, dur, 0.07, at * beat));
    const end = 8 * beat;
    for (const f of [262, 523, 659, 784]) brass(f, 1.5, 0.055, end);
    thump(0.22, 0);
    thump(0.25, end);
    [1047, 1319, 1568, 2093].forEach((f, i) => bell(f, 1.1, 0.035, end + 0.1 + i * 0.09));
  },
  /** Out of moves: a sad trombone, "wah wah wah waaah", the last note wobbling down. */
  sad: () => {
    [392, 370, 349].forEach((f, i) => brass(f, 0.34, 0.06, i * 0.38));
    brass(330, 1.1, 0.06, 3 * 0.38);
    brass(311, 0.7, 0.035, 3 * 0.38 + 0.45);
  },
  /** Hearts broken: the classic smash of glass. */
  heartsBreak: () => {
    // All noise, no pure tones (those sound electronic): a dull knock and a mid-range crack,
    // then pieces landing (narrow, resonant noise "tinks") and skittering, thinning out over ~0.8 s.
    thump(0.14);
    burst(900, 0.12, 0.14);
    crackle(2200, 0.09, 0.18, 0.005, 2.5);
    for (let i = 0; i < 10; i++) {
      const when = 0.015 + Math.pow(Math.random(), 1.8) * 0.5;
      crackle(1400 + Math.random() * 2400, 0.05 + Math.random() * 0.1, 0.05 + Math.random() * 0.05, when, 9 + Math.random() * 6);
    }
    for (let i = 0; i < 16; i++) {
      const when = 0.04 + Math.pow(Math.random(), 1.4) * 0.8;
      crackle(1500 + Math.random() * 3500, 0.012 + Math.random() * 0.025, 0.04 + Math.random() * 0.05, when);
    }
  },
  /** The Queen of Spades: a silent-movie organ stab, timpani and a screech. */
  queenScare: () => {
    thump(0.32);
    thump(0.22, 0.09);
    organ([146.8, 174.6, 207.7, 246.9], 1.3, 0.07); // D diminished seventh
    organ([73.4], 1.3, 0.05);
    const a = ready();
    if (!a || !out) return;
    // Violin-ish screech sliding up.
    const t = a.currentTime + 0.05;
    const osc = a.createOscillator();
    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(1200, t);
    osc.frequency.exponentialRampToValueAtTime(2300, t + 0.5);
    const g = a.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(0.018, t + 0.05);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.7);
    osc.connect(g).connect(out);
    osc.start(t);
    osc.stop(t + 0.75);
  },
  /** Taking points: a short, soft deflate (air rushing out while the pitch sags). */
  deflate: () => {
    swoosh(0.32, 0.07, 0, 900, 220);
    const a = ready();
    if (!a || !out) return;
    const t = a.currentTime;
    const osc = a.createOscillator();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(420, t);
    osc.frequency.exponentialRampToValueAtTime(140, t + 0.3);
    const g = a.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(0.045, t + 0.03);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.34);
    osc.connect(g).connect(out);
    osc.start(t);
    osc.stop(t + 0.36);
  },
  undo: () => {
    swoosh(0.2, 0.08, 0, 1200, 500);
    land(0.2, 0.6);
  },
  /** Shape Escape: picking a shape up, a light hollow knock. */
  blockPick: () => {
    knock(520, 0.09);
    tap(3000, 0.03, 0.03);
  },
  /** A shape clicking over into the next cell; `n` nudges the pitch so a long slide ripples. */
  blockStep: (n = 0) => tap(2400 + (n % 5) * 180, 0.025, 0.035),
  /** Pushed against something it can't get past: a dull bump. */
  blockBump: () => {
    knock(150, 0.1, 0, 0.12);
    thump(0.05, 0, 1.6);
  },
  /** Let go: settles into place. */
  blockLand: () => {
    knock(330, 0.08, 0, 0.07);
    tap(900, 0.05, 0.05);
  },
  /** Out through its gate: a whoop up and a bright pop; `streak` lifts it a step each time shapes leave in quick succession. */
  blockOut: (streak = 0) => {
    const up = Math.pow(2, Math.min(streak, 7) * 2 / 12);
    swoosh(0.16, 0.06, 0, 500 * up, 2200 * up);
    knock(440 * up, 0.08, 0.02, 0.1);
    bell(880 * up, 0.5, 0.06, 0.07);
    bell(1320 * up, 0.4, 0.03, 0.1);
  },
  /** Pool: the cue tip on the cue ball (`strength` 0–1 here and below). */
  cue: (strength: number) => {
    tap(1900, 0.035, 0.05 + 0.12 * strength);
    thump(0.05 + 0.12 * strength, 0, 2.1);
  },
  /** Two balls meeting: a hard, bright click. */
  clack: (strength: number) => {
    const vary = 0.92 + Math.random() * 0.16;
    crackle(3100 * vary, 0.028, 0.1 + 0.5 * strength, 0, 5);
    crackle(5600 * vary, 0.012, 0.04 + 0.22 * strength, 0, 3);
    if (strength > 0.3) thump(0.08 * strength, 0, 2.6);
  },
  /** A ball coming off a cushion: a dull bump. */
  cushion: (strength: number) => {
    thump(0.05 + 0.16 * strength, 0, 1.15 + Math.random() * 0.2);
    tap(650, 0.05, 0.03 + 0.05 * strength);
  },
  /** A ball dropping into a pocket and rattling down. */
  pocket: () => {
    thump(0.22, 0, 0.85);
    thump(0.13, 0.085, 0.65);
    crackle(1100, 0.05, 0.07, 0.05, 3);
    crackle(900, 0.05, 0.05, 0.14, 3);
  },
  /** Menu buttons: a short wooden knock, like the chunky buttons of old strategy games. */
  ui: (pressed = true) => {
    crackle(pressed ? 950 : 1250, 0.035, 0.09, 0, 7);
    thump(0.06, 0, pressed ? 2.2 : 2.8);
  },
};

const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

/**
 * iOS has no Vibration API, but since iOS 18 toggling a `<input type="checkbox" switch>` plays
 * the system haptic tick. A hidden one is clicked through its label to get a tap of feedback.
 */
let iosSwitch: HTMLLabelElement | null = null;
function iosTick() {
  if (!iosSwitch) {
    iosSwitch = document.createElement('label');
    iosSwitch.setAttribute('aria-hidden', 'true');
    iosSwitch.style.cssText = 'position:fixed;left:-200px;top:0;width:1px;height:1px;opacity:0;pointer-events:none;';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.setAttribute('switch', '');
    input.tabIndex = -1;
    iosSwitch.appendChild(input);
    document.body.appendChild(iosSwitch);
  }
  iosSwitch.click();
}

export function haptic(pattern: number | number[] = 8) {
  if (!settings.haptics) return;
  if ('vibrate' in navigator) {
    navigator.vibrate(pattern);
    return;
  }
  if (!isIOS) return;
  // One tick per pulse in the pattern ([on, off, on, …]); iOS only allows a few in a row.
  const steps = Array.isArray(pattern) ? pattern : [pattern];
  let at = 0;
  steps.forEach((ms, i) => {
    if (i % 2 === 0 && i < 6) window.setTimeout(iosTick, at);
    at += ms;
  });
}

export const canVibrate = () => 'vibrate' in navigator || isIOS;
