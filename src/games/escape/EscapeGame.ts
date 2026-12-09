import { type GameHooks, store } from '../../core/game';
import { TableGame } from '../../core/tableGame';
import { type Key, t } from '../../i18n';
import { haptic, sfx, unlockAudio } from '../../ui/feedback';
import { DIR, type EscapeState, type Gate, ONE_WAY_FROM, type Piece, type Pos, exitAt, extent, hint, left, loadLevel, move, occupancy, prefetch, reachable, stars, undo } from './rules';

const SAVE_KEY = 'ninnies.escape.save.v2';
/** The next level to play, and the most stars won on each one cleared. */
const PROGRESS_KEY = 'ninnies.escape.progress.v1';
interface Progress {
  next: number;
  stars: Record<number, number>;
}
const progress = (): Progress => store.get<Progress>(PROGRESS_KEY) ?? { next: 1, stars: {} };
/** Room kept clear under the tray (CSS pixels) for the words and the Hint Bunny's ears. */
const FOOT_ROOM = 56;
/** The tray's wall, in cells. */
const WALL = 0.5;
/** How long a shape takes to slide out through its gate, a gate glows after, and confetti flies, in ms. */
const LEAVE = 280;
const GLOW = 420;
const CONFETTI = 650;
/** A shape let go pops, and one pushed against something nudges, for this long (ms). */
const POP = 160;
const NUDGE = 140;
/** Shapes leaving within this long of each other (ms) climb a note each. */
const STREAK = 2500;

/** Bright toy colours, one per gate. */
const HUES = ['#e8504a', '#3d8fe0', '#f2c230', '#4cb860', '#9b62d6', '#f08a2c', '#ec6fa8', '#2bb5b0'];
const SHADES = ['#a8332f', '#2563a3', '#b98d12', '#2f8442', '#6c3f9e', '#b35d14', '#b24577', '#1b7f7b'];

interface Bit {
  x: number;
  y: number;
  vx: number;
  vy: number;
  spin: number;
  colour: string;
}

interface Drag {
  id: number;
  /** Where on the shape it was picked up, in cells from its top-left. */
  grab: [number, number];
  spots: Pos[];
  from: Pos;
  pos: Pos;
  /** Pushed up against something (so the bump plays once until the finger eases off). */
  pressed: boolean;
}

export class EscapeGame extends TableGame<EscapeState> {
  readonly id = 'escape' as const;
  readonly restartLabel = 'menu.restartGame' as const;

  private cv = document.createElement('canvas');
  private ctx = this.cv.getContext('2d')!;
  private info: HTMLElement;
  /** Canvas pixels per cell, and where the tray's top-left cell starts. */
  private view = { u: 0, ox: 0, oy: 0, dpr: 1 };
  /** Where each shape is drawn: it glides after where it actually is. */
  private shown = new Map<number, [number, number]>();
  private drag: Drag | null = null;
  private leaving: { piece: Piece; gate: Gate; at: number }[] = [];
  private hintShown: { id: number; to: Pos; until: number } | null = null;
  private lastFrame = 0;
  /** When the level appeared (the shapes pop in), and the little moments since. */
  private born = 0;
  private lifted = new Map<number, number>();
  private pops = new Map<number, number>();
  private nudge: { id: number; dx: number; dy: number; at: number } | null = null;
  private glows = new Map<Gate, number>();
  private confetti: { bits: Bit[]; at: number }[] = [];
  private streak = { n: 0, at: 0 };
  private steps = 0;
  /** Counts level loads, so only the latest one to arrive is used. */
  private loading = 0;
  private raf = 0;

  constructor(root: HTMLElement, hooks: GameHooks) {
    super(root, hooks, SAVE_KEY);
    root.classList.add('escape-root');
    root.appendChild(this.cv);
    this.info = document.createElement('div');
    this.info.className = 'escape-info';
    root.appendChild(this.info);
    root.addEventListener('pointerdown', (e) => this.onDown(e));
    root.addEventListener('pointermove', (e) => this.onMove(e));
    root.addEventListener('pointerup', (e) => this.onUp(e));
    root.addEventListener('pointercancel', () => this.onUp(null));
  }

  static saved(): string | null {
    const s = store.get<EscapeState>(SAVE_KEY);
    return s && !s.over ? EscapeGame.describe(s) : null;
  }

  private static describe(s: EscapeState) {
    return t('escape.saved', { level: s.level, left: left(s), moves: s.moves });
  }

  /** The level a new game starts on. */
  static nextLevel() {
    return progress().next;
  }

  // ───────────────────────── controller ─────────────────────────

  /**
   * Start a level. Its tray may have to be fetched first; until it's here the table waits (and
   * if the shell has already unpaused, play starts as soon as it lands).
   */
  newGame(level = EscapeGame.nextLevel()) {
    this.stopCascade();
    this.cancelAll();
    const ticket = ++this.loading;
    loadLevel(level).then(
      (s) => {
        if (ticket !== this.loading) return;
        this.state = s;
        this.clearAir();
        this.born = performance.now();
        this.save();
        this.relayout();
        this.hooks.event?.('start');
        if (!this.paused) this.step();
        prefetch(level);
      },
      () => ticket === this.loading && this.hooks.toast(t('escape.offline')),
    );
  }

  restart() {
    this.newGame(this.state.level);
  }

  /** On to the next level. */
  again() {
    this.newGame();
  }

  status() {
    return EscapeGame.describe(this.state);
  }

  key(e: KeyboardEvent) {
    if ((e.metaKey || e.ctrlKey) && e.key === 'z') {
      this.undo();
      return true;
    }
    return false;
  }

  refresh() {
    if (this.state) this.render();
  }

  undo() {
    if (!this.canPlay()) return;
    const id = undo(this.state);
    if (id === null) return;
    // A shape brought back in pops up where it left from.
    if (!this.shown.has(id)) this.shown.set(id, [this.state.pieces[id].x, this.state.pieces[id].y]);
    this.leaving = this.leaving.filter((l) => l.piece.id !== id);
    this.hintShown = null;
    this.pops.set(id, performance.now());
    sfx.undo();
    this.hooks.event?.('undo');
    this.save();
    this.emitHud();
    this.render();
  }

  hint() {
    if (!this.canPlay()) return;
    const h = hint(this.state);
    if (!h) {
      this.hooks.hint?.(null, 'none');
      return;
    }
    const p = this.state.pieces[h.id];
    this.hintShown = { id: h.id, to: h.to, until: performance.now() + 2800 };
    const [pw] = extent(p.cells);
    this.hooks.hint?.({ from: this.across(p.x + pw / 2), to: this.across(h.to[0] + pw / 2) }, 'move');
    this.render();
  }

  protected isFinished(s: EscapeState) {
    return s.over;
  }

  protected onResume() {
    this.clearAir();
    prefetch(this.state.level);
  }

  private clearAir() {
    this.drag = null;
    this.leaving = [];
    this.lifted.clear();
    this.pops.clear();
    this.nudge = null;
    this.glows.clear();
    this.confetti = [];
    this.hintShown = null;
    this.shown.clear();
    for (const p of this.state?.pieces ?? []) if (!p.out) this.shown.set(p.id, [p.x, p.y]);
  }

  /** Paused mid-drag: the shape stays where it was let go. */
  protected settle() {
    if (this.drag) this.drop();
    this.leaving = [];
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

  private canPlay() {
    return !!this.state && !this.paused && !this.state.over;
  }

  protected step() {
    const s = this.state;
    if (!s || this.paused) return;
    this.emitHud();
    this.render();
    if (s.over) this.finish();
  }

  private finish() {
    const s = this.state;
    const won = stars(s);
    const p = progress();
    p.stars[s.level] = Math.max(p.stars[s.level] ?? 0, won);
    p.next = Math.max(p.next, s.level + 1);
    store.set(PROGRESS_KEY, p);
    this.clearSave();
    sfx.win();
    this.after('result', 900, () =>
      this.hooks.finished({
        title: t('escape.cleared', { level: s.level }),
        line: `${'★'.repeat(won)}${'☆'.repeat(3 - won)}  ${won === 3 ? t('escape.atPar') : t('escape.overPar', { par: s.par })}`,
        stats: [
          { label: t('escape.moves'), value: String(s.moves) },
          { label: t('escape.par'), value: String(s.par) },
          { label: t('escape.shapes'), value: String(s.pieces.length) },
        ],
        celebrate: true,
        again: t('escape.next'),
      }),
    );
  }

  protected emitHud() {
    const s = this.state;
    if (!s) return;
    this.hooks.hud({
      stats: [
        { label: t('escape.level'), value: String(s.level) },
        { label: t('escape.left'), value: String(left(s)) },
        { label: t('escape.moves'), value: `${s.moves}<i class="of">/${s.par}</i>`, hot: s.moves > s.par },
      ],
      canUndo: s.history.length > 0 && !s.over,
      hasUndo: true,
    });
  }

  /** Slide a shape to where it's been dragged; out it goes if that's at its gate. */
  private commit(id: number, [x, y]: Pos) {
    const s = this.state;
    const p = s.pieces[id];
    const gate = move(s, id, x, y);
    this.hintShown = null;
    const now = performance.now();
    if (gate) {
      this.leaving.push({ piece: { ...p }, gate, at: now });
      this.shown.delete(id);
      this.glows.set(gate, now + LEAVE * 0.5);
      this.burst(p, gate, now + LEAVE * 0.5);
      this.streak = { n: now - this.streak.at < STREAK ? this.streak.n + 1 : 0, at: now };
      sfx.blockOut(this.streak.n);
      haptic([10, 30, 16]);
      this.hooks.event?.(s.over ? 'win' : 'complete', this.across(x + extent(p.cells)[0] / 2));
    } else {
      this.pops.set(id, now);
      sfx.blockLand();
      haptic(8);
      this.hooks.event?.('move', this.across(x + extent(p.cells)[0] / 2));
    }
    this.save();
    this.emitHud();
    this.render();
    if (s.over) this.after('next', LEAVE, () => this.step());
  }

  // ───────────────────────── dragging ─────────────────────────

  private cellAt(e: PointerEvent): [number, number] {
    const r = this.cv.getBoundingClientRect();
    const v = this.view;
    return [((e.clientX - r.left) * v.dpr - v.ox) / v.u, ((e.clientY - r.top) * v.dpr - v.oy) / v.u];
  }

  private onDown(e: PointerEvent) {
    unlockAudio();
    if (!this.canPlay() || this.drag) return;
    const s = this.state;
    const [bx, by] = this.cellAt(e);
    const cx = Math.floor(bx);
    const cy = Math.floor(by);
    if (cx < 0 || cy < 0 || cx >= s.w || cy >= s.h) return;
    const id = occupancy(s)[cy * s.w + cx];
    if (id < 0) return;
    const p = s.pieces[id];
    const occ = occupancy(s, id);
    this.hintShown = null;
    // Already at its gate: a tap sends it on its way.
    if (exitAt(s, p, p.x, p.y, occ)) return this.commit(id, [p.x, p.y]);
    try {
      this.root.setPointerCapture(e.pointerId);
    } catch {
      /* the pointer is already gone */
    }
    this.drag = { id, grab: [bx - p.x, by - p.y], spots: reachable(s, p, p.x, p.y, occ), from: [p.x, p.y], pos: [p.x, p.y], pressed: false };
    this.steps = 0;
    sfx.blockPick();
    haptic(6);
    this.render();
  }

  private onMove(e: PointerEvent) {
    const d = this.drag;
    if (!d || !this.canPlay()) return;
    const [bx, by] = this.cellAt(e);
    const wx = bx - d.grab[0];
    const wy = by - d.grab[1];
    // The shape snaps to the place it can reach nearest the finger.
    let best = d.pos;
    let bestD = Infinity;
    for (const spot of d.spots) {
      const dist = (spot[0] - wx) ** 2 + (spot[1] - wy) ** 2;
      if (dist < bestD - 1e-6) [best, bestD] = [spot, dist];
    }
    // The finger has gone well past where the shape can go: it bumps up against what's in the way.
    const ox = wx - best[0];
    const oy = wy - best[1];
    const over = Math.hypot(ox, oy);
    if (over > 0.85 && !d.pressed) {
      d.pressed = true;
      const flat = Math.abs(ox) > Math.abs(oy);
      this.nudge = { id: d.id, dx: flat ? Math.sign(ox) : 0, dy: flat ? 0 : Math.sign(oy), at: performance.now() };
      sfx.blockBump();
      haptic(12);
      this.render();
    } else if (over < 0.45) d.pressed = false;
    if (best === d.pos) return;
    d.pos = best;
    sfx.blockStep(this.steps++);
    haptic(3);
    const s = this.state;
    const p = s.pieces[d.id];
    if (exitAt(s, p, best[0], best[1], occupancy(s, d.id))) {
      this.drag = null;
      this.commit(d.id, best);
    } else this.render();
  }

  private onUp(e: PointerEvent | null) {
    if (!this.drag) return;
    if (e && this.root.hasPointerCapture(e.pointerId)) this.root.releasePointerCapture(e.pointerId);
    this.drop();
  }

  private drop() {
    const d = this.drag!;
    this.drag = null;
    if (d.pos[0] !== d.from[0] || d.pos[1] !== d.from[1]) this.commit(d.id, d.pos);
    else this.render();
  }

  // ───────────────────────── drawing ─────────────────────────

  protected relayout() {
    const s = this.state;
    const W = this.root.clientWidth;
    const H = this.root.clientHeight;
    if (!s || !W || !H) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    this.cv.width = Math.round(W * dpr);
    this.cv.height = Math.round(H * dpr);
    const u = Math.min((W - 36) / (s.w + WALL * 2), (H - FOOT_ROOM - 36) / (s.h + WALL * 2), 84) * dpr;
    const top = Math.max(18 * dpr, (H * dpr - FOOT_ROOM * dpr - (s.h + WALL * 2) * u) / 2);
    this.view = { u, dpr, ox: (W * dpr - s.w * u) / 2, oy: top + WALL * u };
    const y = (this.view.oy + (s.h + WALL) * u) / dpr / H;
    const x0 = (this.view.ox - WALL * u) / dpr / W;
    this.hooks.occupied?.([{ x0, x1: 1 - x0, y }]);
    this.render();
  }

  /** A place across the tray (in cells) as a fraction of the screen's width, for the Hint Bunny. */
  private across(x: number) {
    const v = this.view;
    return (v.ox + x * v.u) / (this.cv.width || 1);
  }

  protected render() {
    if (!this.state || !this.view.u) return;
    this.renderInfo();
    if (!this.raf) this.raf = requestAnimationFrame(this.frame);
  }

  private frame = (now: number) => {
    this.raf = 0;
    const s = this.state;
    if (!s) return;
    const dt = Math.min(0.05, Math.max(0, (now - this.lastFrame) / 1000));
    this.lastFrame = now;
    let busy = false;

    const k = 1 - Math.exp(-dt * 42);
    const kl = 1 - Math.exp(-dt * 30);
    for (const p of s.pieces) {
      if (p.out) continue;
      const [tx, ty] = this.drag?.id === p.id ? this.drag.pos : [p.x, p.y];
      const at = this.shown.get(p.id) ?? [tx, ty];
      if (Math.abs(at[0] - tx) + Math.abs(at[1] - ty) > 0.004) {
        at[0] += (tx - at[0]) * k;
        at[1] += (ty - at[1]) * k;
        busy = true;
      } else [at[0], at[1]] = [tx, ty];
      this.shown.set(p.id, at);
      // Picked up shapes lift towards the finger and settle back down when let go.
      const want = this.drag?.id === p.id ? 1 : 0;
      const l = this.lifted.get(p.id) ?? 0;
      if (Math.abs(l - want) > 0.01) {
        this.lifted.set(p.id, l + (want - l) * kl);
        busy = true;
      } else this.lifted.set(p.id, want);
    }
    for (const [id, at] of this.pops) if (now - at > POP) this.pops.delete(id);
    for (const [g, at] of this.glows) if (now - at > GLOW) this.glows.delete(g);
    this.confetti = this.confetti.filter((c) => now - c.at < CONFETTI);
    if (this.nudge && now - this.nudge.at > NUDGE) this.nudge = null;
    if (this.pops.size || this.glows.size || this.confetti.length || this.nudge || now - this.born < 900) busy = true;
    this.leaving = this.leaving.filter((l) => now - l.at < LEAVE);
    if (this.leaving.length) busy = true;
    if (this.hintShown) {
      if (now > this.hintShown.until) this.hintShown = null;
      busy = true;
    }

    this.draw(now);
    if (busy && !this.paused) this.render();
  };

  private draw(now: number) {
    const s = this.state;
    const c = this.ctx;
    const v = this.view;
    const u = v.u;
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.clearRect(0, 0, this.cv.width, this.cv.height);
    const w = s.w * u;
    const h = s.h * u;
    const wall = WALL * u;

    // The tray, with a shadow under it and a faint grid.
    c.save();
    c.shadowColor = 'rgba(0,0,0,0.4)';
    c.shadowBlur = 16 * v.dpr;
    c.shadowOffsetY = 5 * v.dpr;
    c.fillStyle = '#3b4252';
    c.beginPath();
    c.roundRect(v.ox - wall, v.oy - wall, w + wall * 2, h + wall * 2, wall * 1.1);
    c.fill();
    c.restore();
    c.fillStyle = '#efe9dc';
    c.beginPath();
    c.roundRect(v.ox, v.oy, w, h, u * 0.08);
    c.fill();
    c.fillStyle = '#e2dac9';
    for (let y = 0; y < s.h; y++)
      for (let x = 0; x < s.w; x++) {
        c.beginPath();
        c.roundRect(v.ox + (x + 0.06) * u, v.oy + (y + 0.06) * u, u * 0.88, u * 0.88, u * 0.12);
        c.fill();
      }

    for (const g of s.gates) this.drawGate(g, now);
    for (const i of s.stones) this.drawStone(i % s.w, Math.floor(i / s.w));

    // Where the Hint Bunny says to put a shape.
    const hs = this.hintShown;
    if (hs && !s.pieces[hs.id].out) {
      const p = s.pieces[hs.id];
      c.globalAlpha = 0.35 + 0.2 * Math.sin(now / 180);
      this.drawPiece(p, hs.to[0], hs.to[1], 1, true);
      c.globalAlpha = 1;
    }

    // Lifted shapes last, so they're drawn over the rest.
    const order = s.pieces.filter((p) => !p.out).sort((a, b) => (this.lifted.get(a.id) ?? 0) - (this.lifted.get(b.id) ?? 0));
    for (const p of order) {
      let [x, y] = this.shown.get(p.id) ?? [p.x, p.y];
      const lift = this.lifted.get(p.id) ?? 0;
      let scale = 1 + 0.07 * lift;
      // A new level's shapes pop in one after another.
      const born = (now - this.born - p.id * 28) / 260;
      if (born < 1) scale *= born <= 0 ? 0 : backOut(born);
      // Let go: a quick squash-and-pop.
      const pop = this.pops.get(p.id);
      if (pop !== undefined) scale *= 1 + 0.08 * Math.sin((Math.PI * (now - pop)) / POP);
      // Pushed against something: a little nudge that way and back.
      const n = this.nudge;
      if (n?.id === p.id) {
        const k = Math.sin((Math.PI * (now - n.at)) / NUDGE) * 0.12;
        x += n.dx * k;
        y += n.dy * k;
      }
      if (scale > 0.01) this.drawPiece(p, x, y, scale, false, lift);
    }

    // Shapes on their way out slide through their gate and are gone beyond the wall.
    for (const l of this.leaving) {
      const k = (now - l.at) / LEAVE;
      const e = k * k;
      const [dx, dy] = DIR[l.gate.side];
      const [pw, ph] = extent(l.piece.cells);
      const far = (dx ? pw : ph) + WALL + 0.2;
      c.save();
      c.beginPath();
      c.rect(v.ox, v.oy, w, h);
      c.rect(...this.gateRect(l.gate, far));
      c.clip();
      c.globalAlpha = 1 - k * 0.5;
      this.drawPiece(l.piece, l.piece.x + dx * far * e, l.piece.y + dy * far * e, 1 + 0.06 * Math.sin(Math.PI * k), false);
      c.restore();
    }

    // Confetti from the gates shapes went out of.
    for (const burst of this.confetti) {
      const t = (now - burst.at) / 1000;
      if (t < 0) continue;
      c.globalAlpha = Math.max(0, 1 - (now - burst.at) / CONFETTI);
      for (const b of burst.bits) {
        const bx = v.ox + (b.x + b.vx * t) * u;
        const by = v.oy + (b.y + b.vy * t + 6 * t * t) * u;
        c.save();
        c.translate(bx, by);
        c.rotate(b.spin * t);
        c.fillStyle = b.colour;
        c.fillRect(-u * 0.07, -u * 0.035, u * 0.14, u * 0.07);
        c.restore();
      }
    }
    c.globalAlpha = 1;
  }

  /** A puff of confetti in the shape's colours, out through the gate, starting at `at`. */
  private burst(p: Piece, g: Gate, at: number) {
    const s = this.state;
    const [dx, dy] = DIR[g.side];
    const mid = g.at + g.len / 2;
    const x = dx ? (dx > 0 ? s.w + WALL : -WALL) : mid;
    const y = dy ? (dy > 0 ? s.h + WALL : -WALL) : mid;
    const bits: Bit[] = [];
    for (let i = 0; i < 14; i++) {
      const spread = (Math.random() - 0.5) * 2.2;
      const speed = 2.5 + Math.random() * 3.5;
      bits.push({
        x: x + (dx ? 0 : spread * 0.4),
        y: y + (dy ? 0 : spread * 0.4),
        vx: dx * speed + (dy ? spread * 2 : (Math.random() - 0.5) * 2),
        vy: dy * speed + (dx ? spread * 2 : (Math.random() - 0.5) * 2) - 1.5,
        spin: (Math.random() - 0.5) * 20,
        colour: i % 3 ? HUES[p.colour] : '#fff7d6',
      });
    }
    this.confetti.push({ bits, at });
  }

  /** The opening a gate makes through the wall (and `out` cells beyond), as x, y, w, h in canvas pixels. */
  private gateRect(g: Gate, out = WALL): [number, number, number, number] {
    const v = this.view;
    const u = v.u;
    const s = this.state;
    const a = g.at * u;
    const len = g.len * u;
    const d = out * u;
    if (g.side === 'top') return [v.ox + a, v.oy - d, len, d];
    if (g.side === 'bottom') return [v.ox + a, v.oy + s.h * u, len, d];
    if (g.side === 'left') return [v.ox - d, v.oy + a, d, len];
    return [v.ox + s.w * u, v.oy + a, d, len];
  }

  private drawGate(g: Gate, now: number) {
    const c = this.ctx;
    const u = this.view.u;
    const [x, y, w, h] = this.gateRect(g);
    c.fillStyle = HUES[g.colour];
    c.beginPath();
    c.roundRect(x + u * 0.04, y + u * 0.04, w - u * 0.08, h - u * 0.08, u * 0.08);
    c.fill();
    // Just used: it flashes and fades back.
    const lit = this.glows.get(g);
    if (lit !== undefined && now >= lit) {
      c.save();
      c.globalAlpha = 0.75 * (1 - (now - lit) / GLOW);
      c.fillStyle = '#fff';
      c.shadowColor = HUES[g.colour];
      c.shadowBlur = u * 0.6;
      c.fill();
      c.restore();
    }
    // Little arrows pointing the way out.
    const [dx, dy] = DIR[g.side];
    c.strokeStyle = 'rgba(255,255,255,0.9)';
    c.lineWidth = u * 0.05;
    c.lineCap = 'round';
    c.lineJoin = 'round';
    const a = u * 0.1;
    for (let i = 0; i < g.len; i++) {
      const cx = x + (dx ? w / 2 : (i + 0.5) * u);
      const cy = y + (dy ? h / 2 : (i + 0.5) * u);
      c.beginPath();
      c.moveTo(cx - dx * a + dy * a * 1.4, cy - dy * a + dx * a * 1.4);
      c.lineTo(cx + dx * a, cy + dy * a);
      c.lineTo(cx - dx * a - dy * a * 1.4, cy - dy * a - dx * a * 1.4);
      c.stroke();
    }
  }

  private drawStone(x: number, y: number) {
    const c = this.ctx;
    const v = this.view;
    const u = v.u;
    const px = v.ox + x * u;
    const py = v.oy + y * u;
    c.fillStyle = '#7d8494';
    c.beginPath();
    c.roundRect(px + u * 0.05, py + u * 0.05, u * 0.9, u * 0.9, u * 0.16);
    c.fill();
    c.fillStyle = '#9aa1b0';
    c.beginPath();
    c.roundRect(px + u * 0.05, py + u * 0.05, u * 0.9, u * 0.78, u * 0.16);
    c.fill();
    c.strokeStyle = 'rgba(59,66,82,0.55)';
    c.lineWidth = u * 0.05;
    c.beginPath();
    c.moveTo(px + u * 0.3, py + u * 0.3);
    c.lineTo(px + u * 0.7, py + u * 0.62);
    c.moveTo(px + u * 0.7, py + u * 0.3);
    c.lineTo(px + u * 0.3, py + u * 0.62);
    c.stroke();
  }

  /** A shape with its top-left cell at (x, y) in cells: a chunky block with a stud on every cell. */
  private drawPiece(p: Piece, x: number, y: number, scale: number, ghost: boolean, lift = 0) {
    const c = this.ctx;
    const v = this.view;
    const u = v.u;
    const [pw, ph] = extent(p.cells);
    const ox = v.ox + (x + (pw * (1 - scale)) / 2) * u;
    const oy = v.oy + (y + (ph * (1 - scale)) / 2) * u;
    const cu = u * scale;
    const has = (cx: number, cy: number) => p.cells.some(([a, b]) => a === cx && b === cy);
    const gap = cu * 0.08;
    const r = cu * 0.2;
    const lip = cu * 0.09;

    const body = (dy: number, colour: string) => {
      c.fillStyle = colour;
      for (const [cx, cy] of p.cells) {
        const px = ox + cx * cu;
        const py = oy + cy * cu + dy;
        c.beginPath();
        c.roundRect(px + gap, py + gap, cu - gap * 2, cu - gap * 2, r);
        c.fill();
        // Joined to its neighbours, so the cells read as one shape.
        if (has(cx + 1, cy)) c.fillRect(px + cu - gap - r, py + gap, (gap + r) * 2, cu - gap * 2);
        if (has(cx, cy + 1)) c.fillRect(px + gap, py + cu - gap - r, cu - gap * 2, (gap + r) * 2);
        if (has(cx + 1, cy) && has(cx, cy + 1) && has(cx + 1, cy + 1)) c.fillRect(px + cu - gap - r, py + cu - gap - r, (gap + r) * 2, (gap + r) * 2);
      }
    };

    if (ghost) {
      body(0, HUES[p.colour]);
      return;
    }
    if (lift > 0.02) {
      c.save();
      c.shadowColor = `rgba(0,0,0,${0.35 * lift})`;
      c.shadowBlur = 14 * v.dpr * lift;
      c.shadowOffsetY = 8 * v.dpr * lift;
      body(0, SHADES[p.colour]);
      c.restore();
    } else body(0, SHADES[p.colour]);
    body(-lip, HUES[p.colour]);
    // A stud on each cell; a shape that only slides one way has arrows instead.
    for (const [cx, cy] of p.cells) {
      const px = ox + (cx + 0.5) * cu;
      const py = oy + (cy + 0.5) * cu - lip;
      if (p.axis) {
        this.drawArrows(px, py, cu, p.axis === 'x');
        continue;
      }
      c.fillStyle = 'rgba(0,0,0,0.13)';
      c.beginPath();
      c.arc(px, py + cu * 0.03, cu * 0.2, 0, Math.PI * 2);
      c.fill();
      c.fillStyle = 'rgba(255,255,255,0.28)';
      c.beginPath();
      c.arc(px, py - cu * 0.01, cu * 0.19, 0, Math.PI * 2);
      c.fill();
    }
  }

  /** A double-headed arrow across a cell (or up and down it). */
  private drawArrows(x: number, y: number, u: number, flat: boolean) {
    const c = this.ctx;
    const a = u * 0.26;
    const b = u * 0.1;
    const pt = (along: number, side: number): [number, number] => (flat ? [x + along, y + side] : [x + side, y + along]);
    c.strokeStyle = 'rgba(255,255,255,0.85)';
    c.lineWidth = u * 0.07;
    c.lineCap = 'round';
    c.lineJoin = 'round';
    c.beginPath();
    c.moveTo(...pt(-a, 0));
    c.lineTo(...pt(a, 0));
    for (const end of [-a, a]) {
      const back = end - Math.sign(end) * b;
      c.moveTo(...pt(back, -b));
      c.lineTo(...pt(end, 0));
      c.lineTo(...pt(back, b));
    }
    c.stroke();
  }

  /** A word of help under the tray, until the first move: how to play, and what's new when it arrives. */
  private renderInfo() {
    const s = this.state;
    const tip = !s || s.over || s.moves > 0 ? '' : s.level === 1 ? 'escape.howTo' : s.level === 3 ? 'escape.makeRoom' : s.level === ONE_WAY_FROM ? 'escape.oneWay' : '';
    const text = tip ? t(tip as Key) : '';
    if (this.info.textContent !== text) this.info.textContent = text;
    this.info.hidden = !text;
  }
}

/** Overshoots a little and settles back: for things popping into place. */
function backOut(t: number) {
  const k = 1.70158;
  return 1 + (k + 1) * (t - 1) ** 3 + k * (t - 1) ** 2;
}
