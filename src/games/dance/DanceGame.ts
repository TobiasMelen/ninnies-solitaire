import { type GameHooks, store } from '../../core/game';
import { TableGame } from '../../core/tableGame';
import { type Key, t } from '../../i18n';
import { audioEngine, haptic, sfx, unlockAudio } from '../../ui/feedback';
import { settings } from '../../ui/settings';
import { type Analysis, type Chart, HIT, type Judgement, LANES, type Level, MISSED, type Tally, WAITING, WINDOW, analyse, beatChart, count, newTally, percent, press, songEvents, tuneChart } from './chart';
import { type Player, playBuffer, playSong, silentPlayer } from './music';
import { loadSong, saveSong } from './ownSong';

const SAVE_KEY = 'ninnies.dance.save.v1';
/** The name of the player's own song, when one has been picked (the song itself is in IndexedDB). */
const OWN_KEY = 'ninnies.dance.own';
const BEST_KEY = 'ninnies.dance.best';

/** How long an arrow takes from the top of the board to the line, in seconds. */
const TRAVEL = 1.5;
/** How long a pressed lane glows and a judgement stays up, in ms. */
const GLOW = 140;
const WORD = 520;

/** Left, down, up, right: each lane's colour, and how far its arrow is turned from pointing up. */
const COLOURS = ['#ff5d8f', '#3db2ff', '#58d66a', '#ffc93c'];
const TURNS = [-Math.PI / 2, Math.PI, 0, Math.PI / 2];
const WORD_COLOURS: Record<Judgement, string> = { perfect: '#ffe27a', great: '#8be28f', good: '#9fd3ff', miss: '#ff8f8f' };
const KEYS: Record<string, number> = { ArrowLeft: 0, ArrowDown: 1, ArrowUp: 2, ArrowRight: 3, d: 0, f: 1, j: 2, k: 3 };

interface DanceState {
  level: Level;
  /** Dancing to the player's own song rather than the built-in tune. */
  own: boolean;
}

export class DanceGame extends TableGame<DanceState> {
  readonly id = 'dance' as const;
  readonly restartLabel = 'menu.restartGame' as const;

  private cv = document.createElement('canvas');
  private ctx = this.cv.getContext('2d')!;
  private panel = document.createElement('div');
  private file = document.createElement('input');
  /** Canvas pixels: a lane's width, where the lanes start, and how far down the line is. */
  private view = { lane: 1, ox: 0, hitY: 0, dpr: 1 };

  private phase: 'ready' | 'playing' | 'over' = 'ready';
  private chart: Chart = { steps: [], length: 0 };
  private fate = new Uint8Array(0);
  private tally: Tally = newTally();
  private player: Player | null = null;
  /** The first step that hasn't yet gone by. */
  private passed = 0;
  /** The player's own song, once it has been listened to. */
  private own: { name: string; buffer: AudioBuffer; analysis: Analysis } | null = null;
  /** Reading or listening to a song: no starting until it's done. */
  private busy = false;
  private glow = new Array<number>(LANES).fill(0);
  private word: { j: Judgement; at: number } | null = null;
  private raf = 0;

  constructor(root: HTMLElement, hooks: GameHooks) {
    super(root, hooks, SAVE_KEY);
    root.classList.add('dance-root');
    root.appendChild(this.cv);
    this.panel.className = 'dance-panel';
    root.appendChild(this.panel);
    this.file.type = 'file';
    this.file.accept = 'audio/*';
    this.file.hidden = true;
    root.appendChild(this.file);
    this.file.addEventListener('change', () => {
      const f = this.file.files?.[0];
      this.file.value = '';
      if (f) void this.pick(f);
    });
    this.panel.addEventListener('click', (e) => {
      const act = (e.target as HTMLElement).closest<HTMLElement>('[data-act]')?.dataset.act;
      if (act === 'start') void this.begin();
      else if (act === 'pick') this.file.click();
      else if (act === 'tune') this.setOwn(false);
    });
    root.addEventListener('pointerdown', (e) => this.onDown(e));
  }

  /** A dance can't be picked up halfway: there's never one to continue. */
  static saved(): string | null {
    return null;
  }

  // ───────────────────────── controller ─────────────────────────

  newGame(level: Level) {
    this.stopCascade();
    this.cancelAll();
    this.stopSong();
    this.state = { level, own: this.state?.own ?? !!store.get<string>(OWN_KEY) };
    this.phase = 'ready';
    this.clearDance();
    this.save();
    this.render();
  }

  restart() {
    this.newGame(this.state.level);
  }

  again() {
    this.newGame(this.state.level);
  }

  status() {
    return t('dance.status', { tune: this.tuneName() });
  }

  key(e: KeyboardEvent) {
    if ((e.key === ' ' || e.key === 'Enter') && this.phase === 'ready') {
      e.preventDefault();
      void this.begin();
      return true;
    }
    const lane = KEYS[e.key];
    if (lane === undefined) return false;
    e.preventDefault();
    if (!e.repeat) this.press(lane);
    return true;
  }

  refresh() {
    if (this.state) this.render();
  }

  undo() {
    // A step danced is danced.
  }

  hint() {
    // Nothing to hint at: the arrows say it all.
  }

  protected isFinished() {
    return true;
  }

  /** Paused mid-song: the music stops, and the dance starts over when the player is back. */
  protected settle() {
    this.stopSong();
    if (this.phase === 'playing') {
      this.phase = 'ready';
      this.clearDance();
    }
    cancelAnimationFrame(this.raf);
    this.raf = 0;
  }

  protected cascadeCards() {
    return [];
  }

  protected cardSize() {
    return { cw: 60, ch: 84 };
  }

  // ───────────────────────── flow ─────────────────────────

  private tuneName() {
    return this.state?.own ? (store.get<string>(OWN_KEY) ?? t('dance.tune')) : t('dance.tune');
  }

  private clearDance() {
    this.chart = { steps: [], length: 0 };
    this.fate = new Uint8Array(0);
    this.tally = newTally();
    this.passed = 0;
    this.word = null;
  }

  private stopSong() {
    this.player?.stop();
    this.player = null;
  }

  protected step() {
    if (!this.state || this.paused) return;
    this.emitHud();
    this.render();
  }

  private setOwn(own: boolean) {
    if (this.busy || this.phase !== 'ready') return;
    this.state.own = own;
    this.save();
    this.render();
  }

  /** A song picked from the device: keep it, then listen to it for its beat. */
  private async pick(f: File) {
    if (this.busy || this.phase !== 'ready') return;
    this.busy = true;
    this.renderPanel();
    try {
      await saveSong({ name: f.name.replace(/\.[^.]+$/, ''), data: await f.arrayBuffer() });
      store.set(OWN_KEY, f.name.replace(/\.[^.]+$/, ''));
      this.own = null;
      this.state.own = true;
      this.save();
      // With the sound engine awake, listen now, so a file that isn't music is turned down here.
      const a = audioEngine();
      if (a) await this.listen(a.ctx);
    } catch {
      this.hooks.toast(t('dance.badFile'));
    }
    this.busy = false;
    this.render();
  }

  /** Decode the kept song and find its beat. False (and back to the built-in tune) if it can't be read. */
  private async listen(ctx: AudioContext): Promise<boolean> {
    try {
      const song = await loadSong();
      if (!song) throw new Error('no song');
      // (Decoding empties the buffer it is given, so it gets a copy.)
      const buffer = await ctx.decodeAudioData(song.data.slice(0));
      // A moment for "Listening…" to reach the screen before the sums start.
      await new Promise((r) => setTimeout(r, 30));
      const channels = Array.from({ length: buffer.numberOfChannels }, (_, i) => buffer.getChannelData(i));
      this.own = { name: song.name, buffer, analysis: analyse(channels, buffer.sampleRate) };
      return true;
    } catch {
      this.own = null;
      this.state.own = false;
      store.set(OWN_KEY, null);
      this.save();
      this.hooks.toast(t('dance.badFile'));
      return false;
    }
  }

  /** Start: the music plays, the arrows fall. */
  private async begin(tries = 0) {
    if (this.phase !== 'ready' || this.busy || this.paused) return;
    unlockAudio();
    const a = audioEngine();
    // The sound engine can take a moment to wake after the first tap.
    if (!a && settings.sound && tries < 6) return this.after('begin', 120, () => void this.begin(tries + 1));
    const s = this.state;
    if (s.own) {
      if (!a) return this.hooks.toast(t('dance.needSound'));
      if (!this.own) {
        this.busy = true;
        this.renderPanel();
        const ok = await this.listen(a.ctx);
        this.busy = false;
        if (!ok || this.paused || this.phase !== 'ready' || !this.own) return this.render();
      }
      this.chart = beatChart(this.own.analysis, s.level, this.own.buffer.duration);
      this.player = playBuffer(a, this.own.buffer);
    } else {
      this.chart = tuneChart(s.level);
      this.player = a ? playSong(a, songEvents()) : silentPlayer();
    }
    this.fate = new Uint8Array(this.chart.steps.length);
    this.tally = newTally();
    this.passed = 0;
    this.phase = 'playing';
    this.emitHud();
    this.render();
  }

  private finish() {
    this.phase = 'over';
    this.stopSong();
    const s = this.state;
    const pct = percent(this.tally, this.chart.steps.length);
    const which = `${s.level}:${s.own ? 'own' : 'tune'}`;
    const best = store.get<Record<string, number>>(BEST_KEY) ?? {};
    best[which] = Math.max(best[which] ?? 0, pct);
    store.set(BEST_KEY, best);
    if (pct >= 50) sfx.win();
    this.after('result', 700, () =>
      this.hooks.finished({
        title: t(pct >= 85 ? 'dance.resultTop' : pct >= 50 ? 'dance.resultMid' : 'dance.resultLow'),
        line: t('dance.resultLine', { percent: pct, perfect: this.tally.perfect, steps: this.chart.steps.length }),
        stats: [
          { label: t('dance.score'), value: `${pct}%` },
          { label: t('dance.bestCombo'), value: String(this.tally.bestCombo) },
          { label: t('dance.best'), value: `${best[which]}%` },
        ],
        celebrate: pct >= 50,
        again: t('dance.again'),
      }),
    );
  }

  protected emitHud() {
    if (!this.state) return;
    const total = this.chart.steps.length;
    this.hooks.hud({
      stats: [
        { label: t('dance.score'), value: String(this.tally.score) },
        { label: t('dance.combo'), value: String(this.tally.combo), hot: this.tally.combo >= 10 },
        { label: t('dance.steps'), value: total ? `${this.passedCount()}/${total}` : '–' },
      ],
      canUndo: false,
      hasUndo: false,
    });
  }

  private passedCount() {
    const tl = this.tally;
    return tl.perfect + tl.great + tl.good + tl.miss;
  }

  // ───────────────────────── your steps ─────────────────────────

  private onDown(e: PointerEvent) {
    unlockAudio();
    if (this.phase !== 'playing' || this.paused) return;
    const v = this.view;
    const x = (e.clientX - this.cv.getBoundingClientRect().left) * v.dpr;
    // Anywhere in a lane's column counts, top to bottom; outside the lanes, the nearest one.
    this.press(Math.max(0, Math.min(LANES - 1, Math.floor((x - v.ox) / v.lane))));
  }

  private press(lane: number) {
    this.glow[lane] = performance.now();
    this.loop();
    if (this.phase !== 'playing' || this.paused || !this.player) return;
    const got = press(this.chart, this.fate, lane, this.player.time(), this.passed);
    if (!got) return;
    this.fate[got.index] = HIT;
    this.judged(got.judgement);
    haptic(6);
  }

  private judged(j: Judgement) {
    count(this.tally, j);
    this.word = { j, at: performance.now() };
    this.emitHud();
  }

  // ───────────────────────── drawing ─────────────────────────

  protected relayout() {
    const W = this.root.clientWidth;
    const H = this.root.clientHeight;
    if (!W || !H) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    this.cv.width = Math.round(W * dpr);
    this.cv.height = Math.round(H * dpr);
    const w = Math.min(W - 8, 520) * dpr;
    // The line sits low, where thumbs are.
    this.view = { lane: w / LANES, ox: (W * dpr - w) / 2, hitY: (H - Math.max(92, H * 0.17)) * dpr, dpr };
    this.render();
  }

  protected render() {
    if (!this.state || !this.view.hitY) return;
    this.renderPanel();
    this.loop();
  }

  /** The card over the lanes before the music starts: what's playing, how to play, Start. */
  private renderPanel() {
    const show = this.phase === 'ready';
    this.panel.hidden = !show;
    if (!show) return;
    const own = this.state.own;
    this.panel.innerHTML = `<b class="dance-tune"></b>
      <p>${t(this.busy ? 'dance.listening' : 'dance.howTo')}</p>
      <button type="button" class="btn primary" data-act="start"${this.busy ? ' disabled' : ''}>${t('dance.start')}</button>
      <button type="button" class="link-btn" data-act="pick"${this.busy ? ' disabled' : ''}>${t(own ? 'dance.pickOther' : 'dance.pick')}</button>
      ${own ? `<button type="button" class="link-btn" data-act="tune"${this.busy ? ' disabled' : ''}>${t('dance.builtIn')}</button>` : ''}
      <small>${t('dance.ownNote')}</small>`;
    this.panel.querySelector('.dance-tune')!.textContent = `♪ ${this.tuneName()}`;
  }

  private loop() {
    if (!this.raf) this.raf = requestAnimationFrame(this.frame);
  }

  private frame = (now: number) => {
    this.raf = 0;
    if (!this.state) return;
    let time = 0;
    const playing = this.phase === 'playing' && !this.paused && !!this.player;
    if (playing) {
      this.player!.pump();
      time = this.player!.time();
      // Arrows that got past the line untouched.
      const steps = this.chart.steps;
      while (this.passed < steps.length && steps[this.passed].t < time - WINDOW.good) {
        if (this.fate[this.passed] === WAITING) {
          this.fate[this.passed] = MISSED;
          this.judged('miss');
        }
        this.passed++;
      }
      if (time > this.chart.length) this.finish();
    }
    this.draw(now, time);
    const lit = this.glow.some((at) => now - at < GLOW) || (this.word && now - this.word.at < WORD);
    if ((playing && this.phase === 'playing') || lit) this.loop();
  };

  private draw(now: number, time: number) {
    const c = this.ctx;
    const v = this.view;
    const w = v.lane * LANES;
    const H = this.cv.height;
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.clearRect(0, 0, this.cv.width, H);

    // The dance floor: a dark strip, a shade lighter under every other lane.
    c.save();
    c.beginPath();
    c.roundRect(v.ox, 4 * v.dpr, w, H - 8 * v.dpr, 12 * v.dpr);
    c.clip();
    const floor = c.createLinearGradient(0, 0, 0, H);
    floor.addColorStop(0, '#141a33');
    floor.addColorStop(1, '#2a1f47');
    c.fillStyle = floor;
    c.fillRect(v.ox, 0, w, H);
    for (let l = 0; l < LANES; l++) {
      const x = v.ox + l * v.lane;
      if (l % 2) {
        c.fillStyle = 'rgba(255,255,255,0.035)';
        c.fillRect(x, 0, v.lane, H);
      }
      // A pressed lane lights up from the line down.
      const lit = 1 - (now - this.glow[l]) / GLOW;
      if (lit > 0) {
        c.globalAlpha = lit * 0.45;
        c.fillStyle = COLOURS[l];
        c.fillRect(x, 0, v.lane, H);
        c.globalAlpha = 1;
      }
    }

    const size = Math.min(v.lane * 0.66, 92 * v.dpr);
    const mid = (l: number) => v.ox + (l + 0.5) * v.lane;
    for (let l = 0; l < LANES; l++) this.arrow(mid(l), v.hitY, size, l, 'target', now - this.glow[l] < GLOW);

    if (this.phase === 'playing') {
      const speed = v.hitY / TRAVEL;
      const steps = this.chart.steps;
      // From a little way back (missed arrows fall on off the board) to the top of the board.
      let i = this.passed;
      while (i > 0 && steps[i - 1].t > time - 0.6) i--;
      for (; i < steps.length && steps[i].t < time + TRAVEL + 0.2; i++) {
        if (this.fate[i] === HIT) continue;
        c.globalAlpha = this.fate[i] === MISSED ? 0.3 : 1;
        this.arrow(mid(steps[i].lane), v.hitY - (steps[i].t - time) * speed, size, steps[i].lane, 'step');
      }
      c.globalAlpha = 1;

      // How far through the song we are.
      c.fillStyle = 'rgba(255,255,255,0.5)';
      c.fillRect(v.ox, 4 * v.dpr, w * Math.max(0, Math.min(1, time / this.chart.length)), 3 * v.dpr);
    }

    if (this.word && now - this.word.at < WORD) {
      const k = (now - this.word.at) / WORD;
      c.globalAlpha = 1 - k * k;
      c.textAlign = 'center';
      c.textBaseline = 'middle';
      c.fillStyle = WORD_COLOURS[this.word.j];
      c.font = `800 ${(26 + 6 * Math.max(0, 1 - k * 6)) * v.dpr}px system-ui, -apple-system, sans-serif`;
      const y = v.hitY - size * 1.25 - k * 14 * v.dpr;
      c.fillText(t(`dance.${this.word.j}` as Key), v.ox + w / 2, y);
      if (this.tally.combo >= 5) {
        c.fillStyle = '#fff';
        c.font = `700 ${15 * v.dpr}px system-ui, -apple-system, sans-serif`;
        c.fillText(t('dance.comboN', { n: this.tally.combo }), v.ox + w / 2, y + 26 * v.dpr);
      }
      c.globalAlpha = 1;
    }
    c.restore();
  }

  /** An arrow centred on (x, y): a falling step in its lane's colour, or the outline on the line. */
  private arrow(x: number, y: number, size: number, lane: number, kind: 'step' | 'target', lit = false) {
    const c = this.ctx;
    const s = size * (lit ? 1.08 : 1);
    c.save();
    c.translate(x, y);
    c.rotate(TURNS[lane]);
    c.beginPath();
    c.moveTo(0, -0.5 * s);
    c.lineTo(0.5 * s, 0);
    c.lineTo(0.2 * s, 0);
    c.lineTo(0.2 * s, 0.5 * s);
    c.lineTo(-0.2 * s, 0.5 * s);
    c.lineTo(-0.2 * s, 0);
    c.lineTo(-0.5 * s, 0);
    c.closePath();
    c.lineJoin = 'round';
    if (kind === 'step') {
      c.fillStyle = COLOURS[lane];
      c.fill();
      c.lineWidth = s * 0.07;
      c.strokeStyle = 'rgba(255,255,255,0.9)';
      c.stroke();
    } else {
      c.fillStyle = lit ? COLOURS[lane] : 'rgba(255,255,255,0.08)';
      c.fill();
      c.lineWidth = s * 0.06;
      c.strokeStyle = lit ? '#fff' : 'rgba(255,255,255,0.55)';
      c.stroke();
    }
    c.restore();
  }
}
