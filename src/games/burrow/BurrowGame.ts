import { randomSeed } from '../../core/cards';
import { type GameHooks, store } from '../../core/game';
import { TableGame } from '../../core/tableGame';
import { t } from '../../i18n';
import { haptic, sfx, unlockAudio } from '../../ui/feedback';
import { BALL, type Block, type BurrowState, COLS, CORNER, DT, type Flight, type Length, MOUTH, VIEW, bestAngle, clampAngle, isBlock, land, launch, mouth, newGame, roof, sightLine, step } from './rules';

const SAVE_KEY = 'ninnies.burrow.save.v1';
/** Room kept clear under the shaft (CSS pixels) for the words and the Hint Bunny's ears. */
const FOOT_ROOM = 56;
/** How long a knocked block flashes, a falling one takes to drop away, and crumbs fly, in ms. */
const FLASH = 110;
const DROP = 520;
const CRUMBS = 480;

interface Crumb {
  x: number;
  y: number;
  vx: number;
  vy: number;
  at: number;
  colour: string;
}

export class BurrowGame extends TableGame<BurrowState> {
  readonly id = 'burrow' as const;
  readonly restartLabel = 'menu.restartGame' as const;

  private cv = document.createElement('canvas');
  private ctx = this.cv.getContext('2d')!;
  private info: HTMLElement;
  /** Canvas pixels per block, and where the shaft's top-left corner is. */
  private view = { u: 1, ox: 0, oy: 0, dpr: 1 };
  /** The foot of the view as drawn: it glides up to the state's `cam` after a shot. */
  private camY = 0;

  private flight: Flight | null = null;
  private aim: number | null = null;
  private drag: { x: number; y: number } | null = null;
  private hintShown: { angle: number; until: number } | null = null;
  private behind = 0;
  private lastFrame = 0;
  private raf = 0;
  /** Blocks just knocked (by cell), blocks dropping away, and crumbs of broken ones. */
  private flashes = new Map<number, number>();
  private drops: { c: number; r: number; block: Block; at: number }[] = [];
  private crumbs: Crumb[] = [];
  private knocks = 0;

  constructor(root: HTMLElement, hooks: GameHooks) {
    super(root, hooks, SAVE_KEY);
    root.classList.add('burrow-root');
    root.appendChild(this.cv);
    this.info = document.createElement('div');
    this.info.className = 'burrow-info';
    root.appendChild(this.info);
    root.addEventListener('pointerdown', (e) => this.onDown(e));
    root.addEventListener('pointermove', (e) => this.onMove(e));
    root.addEventListener('pointerup', (e) => this.onUp(e));
    root.addEventListener('pointercancel', () => this.dropAim());
  }

  static saved(): string | null {
    const s = store.get<BurrowState>(SAVE_KEY);
    return s && !s.over ? BurrowGame.describe(s) : null;
  }

  private static describe(s: BurrowState) {
    return t('burrow.saved', { rows: s.depth - s.cam, shots: s.shots });
  }

  // ───────────────────────── controller ─────────────────────────

  newGame(length: Length, seed = randomSeed()) {
    this.stopCascade();
    this.cancelAll();
    this.clearAir();
    this.state = newGame(length, seed);
    this.camY = 0;
    this.save();
    this.render();
    this.hooks.event?.('start');
  }

  restart() {
    this.newGame(this.state.length, this.state.seed);
  }

  again() {
    this.newGame(this.state.length);
  }

  status() {
    return BurrowGame.describe(this.state);
  }

  key() {
    return false;
  }

  refresh() {
    if (this.state) this.render();
  }

  undo() {
    // A shot played is played.
  }

  /** The Hint Bunny tries a fan of shots and shows the one that digs the most. */
  hint() {
    if (!this.canPlay()) return;
    this.hintShown = { angle: bestAngle(this.state), until: performance.now() + 2600 };
    this.hooks.hint?.({ from: 0.5 }, 'move');
    this.loop();
  }

  protected isFinished(s: BurrowState) {
    return s.over;
  }

  protected onResume() {
    this.clearAir();
    this.camY = this.state.cam;
  }

  /** Nothing in the air: no shot, no aim, no bits flying. */
  private clearAir() {
    this.flight = null;
    this.aim = null;
    this.drag = null;
    this.hintShown = null;
    this.flashes.clear();
    this.drops = [];
    this.crumbs = [];
  }

  /** Paused mid-shot: the balls finish their flight unseen, so the saved shaft is a settled one. */
  protected settle() {
    const s = this.state;
    if (this.flight) {
      while (step(s, this.flight));
      land(s, this.flight);
    }
    this.clearAir();
    this.camY = s.cam;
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
    const s = this.state;
    // (Not while the view is still climbing after the last shot.)
    return !!s && !this.paused && !s.over && !this.flight && Math.abs(s.cam - this.camY) < 0.05;
  }

  protected step() {
    const s = this.state;
    if (!s || this.paused) return;
    this.emitHud();
    this.render();
    if (s.over) this.finish();
  }

  private shoot(angle: number) {
    this.aim = null;
    this.behind = 0;
    this.flight = launch(this.state, angle);
    sfx.cue(0.5);
    haptic(8);
    this.render();
  }

  /** Every ball is home (or one is out in the daylight): count the shot and climb. */
  private landed() {
    const s = this.state;
    const before = s.cam;
    land(s, this.flight!);
    this.flight = null;
    this.save();
    this.emitHud();
    this.renderInfo();
    if (s.won) this.hooks.event?.('win');
    else if (s.over) this.hooks.event?.('stuck');
    else this.hooks.event?.(s.cam - before >= 3 ? 'complete' : s.cam > before ? 'suit' : 'move', 0.5);
    if (s.over) this.after('next', 300, () => this.step());
  }

  private finish() {
    const s = this.state;
    this.clearSave();
    if (s.won) sfx.win();
    else sfx.sad();
    this.after('result', s.won ? 1100 : 700, () =>
      this.hooks.finished({
        title: s.won ? t('burrow.won') : t('burrow.lost'),
        line: s.won ? t('burrow.wonLine', { shots: s.used }) : t('burrow.lostLine', { rows: s.depth - s.cam }),
        stats: [
          { label: t('burrow.shotsUsed'), value: String(s.used) },
          { label: t('burrow.balls'), value: String(s.balls) },
          { label: t('burrow.climbed'), value: String(s.won ? s.depth : s.cam) },
        ],
        celebrate: s.won,
      }),
    );
  }

  protected emitHud() {
    const s = this.state;
    if (!s) return;
    this.hooks.hud({
      stats: [
        { label: t('burrow.shots'), value: String(s.shots), hot: s.shots <= 2 },
        { label: t('burrow.balls'), value: String(s.balls) },
        { label: t('burrow.toGo'), value: String(Math.max(0, s.depth - s.cam - 3)) },
      ],
      canUndo: false,
      hasUndo: false,
    });
  }

  // ───────────────────────── your shot ─────────────────────────

  private onDown(e: PointerEvent) {
    unlockAudio();
    this.hintShown = null;
    if (!this.canPlay() || this.drag) return;
    try {
      this.root.setPointerCapture(e.pointerId);
    } catch {
      /* the pointer is already gone */
    }
    this.drag = { x: e.clientX, y: e.clientY };
    this.render();
  }

  private onMove(e: PointerEvent) {
    const d = this.drag;
    if (!d || !this.canPlay()) return;
    // Any drag draws a line through the burrow; the shot goes up along it. So pulling back
    // like a catapult and pointing where you want to go both work.
    let dx = e.clientX - d.x;
    let dy = e.clientY - d.y;
    if (Math.hypot(dx, dy) < 14) this.aim = null;
    else {
      if (dy > 0) [dx, dy] = [-dx, -dy];
      this.aim = clampAngle(Math.atan2(-dy, dx));
    }
    this.render();
  }

  private onUp(e: PointerEvent) {
    if (!this.drag) return;
    this.drag = null;
    if (this.root.hasPointerCapture(e.pointerId)) this.root.releasePointerCapture(e.pointerId);
    if (this.aim !== null && this.canPlay()) this.shoot(this.aim);
    else this.render();
  }

  private dropAim() {
    this.drag = null;
    this.aim = null;
    this.render();
  }

  // ───────────────────────── drawing ─────────────────────────

  protected relayout() {
    const W = this.root.clientWidth;
    const H = this.root.clientHeight;
    if (!W || !H) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    this.cv.width = Math.round(W * dpr);
    this.cv.height = Math.round(H * dpr);
    const u = Math.min((W - 8) / COLS, (H - FOOT_ROOM - 8) / VIEW, 84) * dpr;
    this.view = { u, dpr, ox: (W * dpr - COLS * u) / 2, oy: 4 * dpr };
    // The Hint Bunny keeps its head down here: only its ears show under the shaft.
    this.hooks.occupied?.([{ x0: 0, x1: 1, y: 1 }]);
    this.render();
  }

  /** A place in the shaft, in canvas pixels. */
  private px(x: number, y: number): [number, number] {
    const v = this.view;
    return [v.ox + x * v.u, v.oy + (this.camY + VIEW - y) * v.u];
  }

  protected render() {
    if (!this.state || !this.view.u) return;
    this.renderInfo();
    this.loop();
  }

  private loop() {
    if (!this.raf) this.raf = requestAnimationFrame(this.frame);
  }

  private frame = (now: number) => {
    this.raf = 0;
    const s = this.state;
    if (!s) return;
    const dt = Math.min(0.05, Math.max(0, (now - this.lastFrame) / 1000));
    this.lastFrame = now;
    let busy = false;
    this.knocks = 0;

    if (this.flight && !this.paused) {
      busy = true;
      // A long shot hurries itself along.
      const hurry = this.flight.t < 4 ? 1 : this.flight.t < 8 ? 2 : 4;
      this.behind += dt * hurry;
      let flying = true;
      while (this.behind >= DT && flying) {
        flying = step(s, this.flight, this.hear);
        this.behind -= DT;
      }
      if (!flying) this.landed();
    }

    // The view glides up to where the digging has got to.
    if (Math.abs(s.cam - this.camY) > 0.002) {
      this.camY += (s.cam - this.camY) * (1 - Math.exp(-dt * 7));
      busy = true;
    } else this.camY = s.cam;

    for (const [i, at] of this.flashes) if (now - at > FLASH) this.flashes.delete(i);
    this.drops = this.drops.filter((d) => now - d.at < DROP);
    this.crumbs = this.crumbs.filter((c) => now - c.at < CRUMBS);
    if (this.flashes.size || this.drops.length || this.crumbs.length) busy = true;
    if (this.hintShown) {
      if (now > this.hintShown.until) this.hintShown = null;
      else busy = true;
    }

    this.draw(now);
    if (busy && !this.paused) this.loop();
  };

  /** What the digging sounds and looks like as it happens. */
  private hear = (kind: 'hit' | 'break' | 'fall' | 'ball' | 'shot' | 'home' | 'out', c: number, r: number, was?: Block) => {
    const now = performance.now();
    if (kind === 'hit') {
      this.flashes.set(r * COLS + c, now);
      if (this.knocks++ < 2) sfx.clack(0.12);
    } else if (kind === 'break' && was) {
      this.crumble(c, r, was, now);
      if (this.knocks++ < 4) sfx.cushion(0.6);
      haptic(6);
    } else if (kind === 'fall' && was) {
      this.drops.push({ c, r, block: was, at: now });
      if (this.knocks++ < 5) sfx.pocket();
    } else if (kind === 'ball' || kind === 'shot') {
      sfx.ui(false);
      haptic(10);
      this.emitHud();
    }
  };

  private crumble(c: number, r: number, block: Block, now: number) {
    const colour = this.colour(block.hp + 1);
    for (let k = 0; k < 7; k++) {
      const a = Math.random() * Math.PI * 2;
      const v = 1.5 + Math.random() * 3;
      this.crumbs.push({ x: c + 0.5, y: r + 0.5, vx: Math.cos(a) * v, vy: Math.sin(a) * v + 1.5, at: now, colour });
    }
  }

  /** Earth is sandy where a few knocks will do, through orange and red to purple where it's hard. */
  private colour(hp: number) {
    const k = Math.min(1, hp / (this.state.balls * 1.5 + 4));
    return `hsl(${Math.round((48 - 110 * k + 360) % 360)} ${Math.round(72 - 14 * k)}% ${Math.round(60 - 20 * k)}%)`;
  }

  private draw(now: number) {
    const s = this.state;
    const c = this.ctx;
    const v = this.view;
    const u = v.u;
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.clearRect(0, 0, this.cv.width, this.cv.height);

    // The shaft: a tall slot of dark soil.
    const w = COLS * u;
    const h = VIEW * u;
    c.save();
    c.shadowColor = 'rgba(0,0,0,0.45)';
    c.shadowBlur = 16 * v.dpr;
    c.shadowOffsetY = 5 * v.dpr;
    const soil = c.createLinearGradient(0, v.oy, 0, v.oy + h);
    soil.addColorStop(0, '#2c1f15');
    soil.addColorStop(1, '#4a3524');
    c.fillStyle = soil;
    c.beginPath();
    c.roundRect(v.ox - 3 * v.dpr, v.oy - 3 * v.dpr, w + 6 * v.dpr, h + 6 * v.dpr, 10 * v.dpr);
    c.fill();
    c.restore();

    c.save();
    c.beginPath();
    c.roundRect(v.ox, v.oy, w, h, 7 * v.dpr);
    c.clip();

    // Daylight, once the surface is in view.
    if (this.camY + VIEW > s.depth - 0.01) {
      const [, grass] = this.px(0, s.depth);
      const sky = c.createLinearGradient(0, v.oy, 0, grass);
      sky.addColorStop(0, '#6db9f2');
      sky.addColorStop(1, '#c9ecff');
      c.fillStyle = sky;
      c.fillRect(v.ox, v.oy - u, w, grass - v.oy + u);
      c.fillStyle = '#5fae3f';
      c.fillRect(v.ox, grass - u * 0.12, w, u * 0.2);
    }

    c.textAlign = 'center';
    c.textBaseline = 'middle';
    const first = Math.max(0, Math.floor(this.camY));
    const last = Math.min(s.depth - 1, Math.ceil(this.camY + VIEW));
    for (let r = first; r <= last; r++) {
      for (let col = 0; col < COLS; col++) {
        const i = r * COLS + col;
        const cell = s.cells[i];
        if (!cell) continue;
        const [x, y] = this.px(col, r + 1);
        if (isBlock(cell)) this.drawBlock(cell, x, y, 1, this.flashes.has(i));
        else this.drawItem(cell.item, x + u / 2, y + u / 2, now);
      }
    }

    // Blocks that lost their hold drop away; crumbs of broken ones scatter.
    for (const d of this.drops) {
      const k = (now - d.at) / DROP;
      const [x, y] = this.px(d.c, d.r + 1 - 9 * k * k);
      c.globalAlpha = 1 - k;
      this.drawBlock(d.block, x, y, 1 - 0.15 * k, false);
    }
    for (const p of this.crumbs) {
      const e = (now - p.at) / 1000;
      const [x, y] = this.px(p.x + p.vx * e, p.y + p.vy * e - 9 * e * e);
      c.globalAlpha = 1 - (now - p.at) / CRUMBS;
      c.fillStyle = p.colour;
      c.fillRect(x - u * 0.06, y - u * 0.06, u * 0.12, u * 0.12);
    }
    c.globalAlpha = 1;

    // Earth out of reach above fades into the dark.
    if (roof(s) < s.depth) {
      const fog = c.createLinearGradient(0, v.oy, 0, v.oy + u * 0.9);
      fog.addColorStop(0, 'rgba(20,13,8,0.95)');
      fog.addColorStop(1, 'rgba(20,13,8,0)');
      c.fillStyle = fog;
      c.fillRect(v.ox, v.oy, w, u * 0.9);
    }

    const shown = this.hintShown?.angle ?? this.aim;
    if (shown !== null && !this.flight) this.drawSight(shown, !!this.hintShown);

    // The burrow's mouth, and how many balls are in it.
    const m = mouth(s);
    const [mx, my] = this.px(m.x, this.camY + MOUTH);
    c.fillStyle = '#6b4a2e';
    c.beginPath();
    c.ellipse(mx, my + u * 0.5, u * 0.95, u * 0.62, 0, Math.PI, 0);
    c.fill();
    c.fillStyle = '#1c130c';
    c.beginPath();
    c.ellipse(mx, my + u * 0.5, u * 0.4, u * 0.36, 0, Math.PI, 0);
    c.fill();
    const waiting = this.flight ? this.flight.waiting : s.balls;
    if (waiting > 0) {
      this.drawBall(mx, my);
      c.fillStyle = 'rgba(255,246,220,0.9)';
      c.font = `700 ${u * 0.3}px system-ui, sans-serif`;
      c.textAlign = 'left';
      c.fillText(`×${waiting}`, mx + u * 0.45, my + u * 0.05);
    }

    if (this.flight) {
      for (const b of this.flight.balls) {
        if (!b.live) continue;
        const [x, y] = this.px(b.x, b.y);
        this.drawBall(x, y);
      }
    }
    c.restore();
  }

  /** A block with its top-left corner at (x, y). */
  private drawBlock(b: Block, x: number, y: number, scale: number, flash: boolean) {
    const c = this.ctx;
    const u = this.view.u;
    const inset = u * 0.035 + (u * (1 - scale)) / 2 - (flash ? u * 0.03 : 0);
    const size = u - inset * 2;
    const sharp = u * 0.09;
    const round = u * CORNER - inset;
    // Corners in the order the canvas wants them: top-left, top-right, bottom-right, bottom-left.
    const radii = [b.round & 4, b.round & 8, b.round & 2, b.round & 1].map((on) => (on ? round : sharp));
    c.beginPath();
    c.roundRect(x + inset, y + inset, size, size, radii);
    c.fillStyle = flash ? '#fff3cf' : this.colour(b.hp);
    c.fill();
    // Lit from above, shaded below.
    const shade = c.createLinearGradient(0, y, 0, y + u);
    shade.addColorStop(0, 'rgba(255,255,255,0.22)');
    shade.addColorStop(0.5, 'rgba(255,255,255,0)');
    shade.addColorStop(1, 'rgba(0,0,0,0.22)');
    c.fillStyle = shade;
    c.fill();
    if (b.pin) {
      // A root: ringed, to say it holds up what hangs from it.
      c.strokeStyle = 'rgba(40,24,10,0.85)';
      c.lineWidth = u * 0.07;
      c.stroke();
      c.strokeStyle = 'rgba(255,240,200,0.55)';
      c.lineWidth = u * 0.025;
      c.stroke();
    }
    c.fillStyle = flash ? '#5a3a16' : '#fff';
    c.font = `800 ${u * (b.hp > 99 ? 0.32 : 0.4)}px system-ui, -apple-system, sans-serif`;
    c.textAlign = 'center';
    c.fillText(String(b.hp), x + u / 2, y + u / 2 + u * 0.02);
  }

  private drawItem(kind: 'ball' | 'shot', x: number, y: number, now: number) {
    const c = this.ctx;
    const u = this.view.u;
    const pulse = 1 + 0.08 * Math.sin(now / 260);
    c.strokeStyle = kind === 'ball' ? 'rgba(255,246,220,0.75)' : 'rgba(255,170,70,0.85)';
    c.lineWidth = u * 0.035;
    c.beginPath();
    c.arc(x, y, u * 0.3 * pulse, 0, Math.PI * 2);
    c.stroke();
    if (kind === 'ball') this.drawBall(x, y);
    else {
      c.font = `${u * 0.36}px system-ui, sans-serif`;
      c.textAlign = 'center';
      c.fillText('🥕', x, y + u * 0.03);
    }
  }

  private drawBall(x: number, y: number) {
    const c = this.ctx;
    const r = BALL * this.view.u;
    const g = c.createRadialGradient(x - r * 0.35, y - r * 0.4, r * 0.1, x, y, r);
    g.addColorStop(0, '#ffffff');
    g.addColorStop(1, '#e2d3ae');
    c.fillStyle = g;
    c.beginPath();
    c.arc(x, y, r, 0, Math.PI * 2);
    c.fill();
  }

  /** The dotted line the first ball would take, as far as its second bounce. */
  private drawSight(angle: number, hint: boolean) {
    const c = this.ctx;
    const u = this.view.u;
    const path = sightLine(this.state, angle);
    c.strokeStyle = hint ? 'rgba(255,213,74,0.95)' : 'rgba(255,255,255,0.85)';
    c.lineWidth = u * 0.05;
    c.lineCap = 'round';
    c.setLineDash([u * 0.02, u * 0.2]);
    c.beginPath();
    path.forEach(([x, y], i) => {
      const [sx, sy] = this.px(x, y);
      if (i) c.lineTo(sx, sy);
      else c.moveTo(sx, sy);
    });
    c.stroke();
    c.setLineDash([]);
  }

  /** A word of help under the shaft, until the first shot has been played. */
  private renderInfo() {
    const s = this.state;
    const text = s && !s.over && !this.flight && s.used === 0 ? t('burrow.howTo') : '';
    if (this.info.textContent !== text) this.info.textContent = text;
    this.info.hidden = !text;
  }
}
