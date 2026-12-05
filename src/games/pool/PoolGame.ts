import { randomSeed } from '../../core/cards';
import { type GameHooks, type HudStat, store } from '../../core/game';
import { TableGame } from '../../core/tableGame';
import { type Key, t } from '../../i18n';
import { haptic, sfx, unlockAudio } from '../../ui/feedback';
import { settings, updateSettings } from '../../ui/settings';
import { ADVISOR, type Plan, SKILLS, choosePlan } from './ai';
import { BallPainter, type Quat, colourOf, css, faceUp, roll } from './balls';
import { DT, GAP_CORNER, GAP_SIDE, LENGTH, POCKETS, R, ROLL, type Shot, V_MAX, WIDTH, newShot, run, sight, step, strike } from './physics';
import { FOOT, HEAD, type Opponent, type Outcome, type PoolState, type Variant, canPlace, legalTargets, newGame, remaining, resolve } from './rules';

const SAVE_KEY = 'ninnies.pool.save.v1';
/** The table's surround, in metres: the cushion's depth, and cushion and wood together. */
const CUSHION = 0.034;
const RAIL = 0.115;
/** Room kept clear under the table (CSS pixels) for the words and the Hint Bunny's ears. */
const FOOT_ROOM = 56;
/** Below this roll speed (m/s) a ball starts turning its number up as it comes to rest. */
const SETTLE = 0.5;
/** How long a pocketed ball takes to drop out of sight, and the cue to come through, in ms. */
const SINK = 240;
const THRUST = 90;

const FOE: Record<Exclude<Opponent, 'solo'>, string> = { easy: '🐻', medium: '🦊', hard: '🦉' };
const OPPONENTS: Opponent[] = ['solo', 'easy', 'medium', 'hard'];

/** Cloth to go with each table colour. */
const CLOTH: Record<string, string> = { felt: '#1f8a56', ocean: '#1d6fa8', wine: '#a02c3c', midnight: '#34507a', linen: '#2b8c7e' };

interface Aim {
  angle: number;
  power: number;
}

export class PoolGame extends TableGame<PoolState> {
  readonly id = 'pool' as const;
  readonly restartLabel = 'menu.restartGame' as const;

  private tableCv = document.createElement('canvas');
  private liveCv = document.createElement('canvas');
  private ctx = this.liveCv.getContext('2d')!;
  private info: HTMLElement;
  private painter = new BallPainter(16);
  /** How each ball is turned, and whether its picture needs redrawing. */
  private turned: Quat[] = Array.from({ length: 16 }, () => [1, 0, 0, 0]);
  private stale: boolean[] = new Array(16).fill(true);
  /** The axis (on screen) each ball was last rolling about. */
  private rolled: [number, number][] = Array.from({ length: 16 }, () => [0, 0]);
  /** Canvas pixels per metre, where the playing area starts, and which way the table lies. */
  private view = { s: 1, ox: 0, oy: 0, portrait: true, dpr: 1 };

  /** The shot being played out on the table. */
  private shot: Shot | null = null;
  private targets: number[] = [];
  private behind = 0;
  private lastFrame = 0;
  private raf = 0;
  /** Balls on their way down a pocket: when, from where, into which. */
  private sinking = new Map<number, { at: number; x: number; y: number; pocket: number }>();
  private clacks = 0;

  /** Your aim while you drag (or an opponent's, or the bunny's hint). */
  private aim: Aim | null = null;
  private drag: { kind: 'aim'; x: number; y: number } | { kind: 'place'; dx: number; dy: number } | null = null;
  /** The cue coming through after you let go. */
  private thrust: (Aim & { at: number }) | null = null;
  /** An opponent's shot being shown before it's played. */
  private foe: { plan: Plan; at: number; from: { x: number; y: number } } | null = null;
  private hintShown: { plan: Plan; until: number } | null = null;
  private picker: HTMLElement | null = null;

  constructor(root: HTMLElement, hooks: GameHooks) {
    super(root, hooks, SAVE_KEY);
    root.classList.add('pool-root');
    root.append(this.tableCv, this.liveCv);
    this.info = document.createElement('div');
    this.info.className = 'pool-info';
    root.appendChild(this.info);
    root.addEventListener('pointerdown', (e) => this.onDown(e));
    root.addEventListener('pointermove', (e) => this.onMove(e));
    root.addEventListener('pointerup', (e) => this.onUp(e));
    root.addEventListener('pointercancel', () => this.dropAim());
  }

  static saved(): string | null {
    const s = store.get<PoolState>(SAVE_KEY);
    return s && !s.over ? PoolGame.describe(s) : null;
  }

  private static describe(s: PoolState) {
    const game = t(`pool.${s.variant}` as Key);
    return s.opponent === 'solo' ? t('pool.savedSolo', { game, n: remaining(s, 0) }) : t('pool.saved', { game, who: FOE[s.opponent], mine: remaining(s, 0), theirs: remaining(s, 1) });
  }

  // ───────────────────────── controller ─────────────────────────

  /** A new game; without an opponent named, it opens on choosing one. */
  newGame(variant: Variant, opponent?: Opponent, seed = randomSeed()) {
    this.stopCascade();
    this.cancelAll();
    this.clearTable();
    this.state = newGame(variant, opponent ?? (settings.poolOpponent as Opponent), seed);
    this.turned.forEach((q) => q.splice(0, 4, 1, 0, 0, 0));
    this.stale.fill(true);
    this.save();
    this.render();
    this.hooks.event?.('start');
    if (!opponent) this.showPicker();
  }

  /** Who to play: on your own, or one of three opponents. Tap one and the table is yours. */
  private showPicker() {
    this.picker?.remove();
    const el = document.createElement('div');
    el.className = 'ls-lineup pool-pick';
    const now = this.state.opponent;
    el.innerHTML = `<div class="ls-lineup-card"><h2>${t('pool.pickOpponent')}</h2><div class="suit-pick animals pool-opps">${OPPONENTS.map(
      (o) => `<button type="button" data-opp="${o}"${o === now ? ' class="current"' : ''}><b>${o === 'solo' ? '🎯' : FOE[o]}</b><small>${t(o === 'solo' ? 'pool.solo' : (`level.${o}` as Key))}</small></button>`,
    ).join('')}</div><p class="ls-lineup-tip">${t('pool.pickTip')}</p></div>`;
    el.addEventListener('pointerdown', (e) => e.stopPropagation());
    el.addEventListener('click', (e) => {
      const b = (e.target as HTMLElement).closest<HTMLElement>('[data-opp]');
      if (!b) return;
      const opponent = b.dataset.opp as Opponent;
      updateSettings({ poolOpponent: opponent });
      this.state = newGame(this.state.variant, opponent, this.state.seed);
      this.save();
      this.picker = null;
      el.classList.add('leaving');
      el.addEventListener('animationend', () => el.remove(), { once: true });
      this.emitHud();
      this.render();
    });
    this.root.appendChild(el);
    this.picker = el;
  }

  restart() {
    this.newGame(this.state.variant, this.state.opponent, this.state.seed);
  }

  again() {
    this.newGame(this.state.variant, this.state.opponent);
  }

  status() {
    return PoolGame.describe(this.state);
  }

  key() {
    return false;
  }

  refresh() {
    if (!this.state) return;
    this.drawTable();
    this.render();
  }

  undo() {
    // A shot played is played.
  }

  /** The Hint Bunny's shot: where to put the cue ball (if it's in hand) and the line to play. */
  hint() {
    if (!this.canPlay()) return;
    const plan = choosePlan(this.state, ADVISOR);
    this.hintShown = { plan, until: performance.now() + 2800 };
    const at = plan.place ?? this.state.balls[0];
    this.hooks.hint?.({ from: this.toScreen(at.x, at.y)[0] / this.liveCv.width }, 'move');
    this.loop();
  }

  protected isFinished(s: PoolState) {
    return s.over;
  }

  protected onResume() {
    this.clearTable();
    this.turned.forEach((q) => q.splice(0, 4, 1, 0, 0, 0));
    this.stale.fill(true);
  }

  /** Nothing in the air: no aim, no shot in flight, no opponent mid-thought. */
  private clearTable() {
    this.picker?.remove();
    this.picker = null;
    this.shot = null;
    this.aim = null;
    this.drag = null;
    this.thrust = null;
    this.foe = null;
    this.hintShown = null;
    this.sinking.clear();
    this.rolled.forEach((a) => (a[0] = a[1] = 0));
  }

  /** Paused mid-shot: the balls finish their run unseen, so the saved table is a settled one. */
  protected settle() {
    const s = this.state;
    if (this.foe) Object.assign(s.balls[0], this.foe.from);
    if (this.thrust) this.strikeNow(this.thrust);
    if (this.shot) {
      run(s.balls, this.shot);
      resolve(s, this.shot, this.targets);
      this.turned.forEach((q, n) => n > 0 && faceUp(q, 1) > 0 && (this.stale[n] = true));
    }
    const picking = this.picker;
    this.clearTable();
    this.picker = picking;
    if (picking) this.root.appendChild(picking);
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

  private foeName() {
    const o = this.state.opponent;
    return o === 'solo' ? '' : FOE[o];
  }

  /** It's yours to shoot: your turn, the table at rest, nothing else going on. */
  private canPlay() {
    const s = this.state;
    return !!s && !this.paused && !s.over && s.turn === 0 && !this.shot && !this.thrust && !this.foe && !this.picker;
  }

  protected step() {
    const s = this.state;
    if (!s || this.paused) return;
    this.emitHud();
    this.render();
    if (s.over) return this.finish();
    if (s.turn === 0 || s.opponent === 'solo') return;
    // A moment to look the table over, then the shot is shown before it's played.
    this.after('foe', settings.poolFast ? 350 : 800, () => {
      const plan = choosePlan(s, SKILLS[s.opponent as Exclude<Opponent, 'solo'>]);
      this.foe = { plan, at: performance.now(), from: { x: s.balls[0].x, y: s.balls[0].y } };
      this.render();
    });
  }

  private strikeNow(a: Aim) {
    const s = this.state;
    this.thrust = null;
    this.aim = null;
    this.targets = legalTargets(s);
    this.shot = newShot();
    this.behind = 0;
    strike(s.balls, a.angle, a.power);
    sfx.cue(a.power);
    this.renderInfo();
    haptic(a.power > 0.6 ? 14 : 8);
  }

  /** The table has come to rest: judge the shot, say what happened, and move on. */
  private landed() {
    const s = this.state;
    const who = s.turn;
    const out = resolve(s, this.shot!, this.targets);
    this.shot = null;
    this.save();
    this.announce(who, out);
    this.emitHud();
    this.renderInfo();
    this.after('next', out.foul || s.over ? 900 : 350, () => this.step());
  }

  private announce(who: number, out: Outcome) {
    const s = this.state;
    const solo = s.opponent === 'solo';
    const foe = this.foeName();
    if (s.over && s.variant === 'eight' && s.winner !== who) this.hooks.toast(t('pool.eightEarly'));
    else if (out.foul) {
      const next = solo || s.over ? '' : ` · ${who === 0 ? t('pool.foeInHand', { who: foe }) : t('pool.youInHand')}`;
      this.hooks.toast(t(`pool.foul.${out.foul}` as Key) + next);
    } else if (out.took) this.hooks.toast(who === 0 ? t(`pool.youAre.${out.took}` as Key) : t(`pool.foeIs.${out.took}` as Key, { who: foe }));
    else if (out.respotted.length) this.hooks.toast(t('pool.respot', { n: out.respotted[0] }));
    if (who !== 0) return;
    const x = this.toScreen(s.balls[0].x, s.balls[0].y)[0] / this.liveCv.width;
    if (out.foul) this.hooks.event?.('invalid', x);
    else if (out.potted.length) this.hooks.event?.(out.potted.length > 1 ? 'complete' : 'suit', x);
    else this.hooks.event?.('move', x);
  }

  private finish() {
    const s = this.state;
    this.clearSave();
    const youWon = s.winner === 0;
    if (youWon) sfx.win();
    this.hooks.event?.(youWon ? 'win' : 'stuck');
    this.after('result', 700, () =>
      this.hooks.finished({
        title: youWon ? t('win.won') : s.winner === 1 ? t('pool.wins', { who: this.foeName() }) : t('pool.lost'),
        line: t(`pool.${s.variant}` as Key),
        stats: [
          { label: t('pool.shots'), value: String(s.shots[0]) },
          { label: t('pool.potted'), value: String(s.potted[0].length) },
          { label: t('pool.fouls'), value: String(s.fouls[0]) },
        ],
        celebrate: youWon,
      }),
    );
  }

  protected emitHud() {
    const s = this.state;
    if (!s) return;
    let stats: HudStat[];
    if (s.opponent === 'solo') {
      stats = [
        { label: t('pool.shots'), value: String(s.shots[0]) },
        { label: t('pool.left'), value: String(remaining(s, 0)) },
        { label: t('pool.fouls'), value: String(s.fouls[0]) },
      ];
    } else {
      // Eight-ball: balls each still needs, under their group. Nine-ball: balls each has pocketed.
      const side = (p: number): HudStat => ({
        label: p ? this.foeName() : t('you'),
        value: String(s.variant === 'eight' ? remaining(s, p) : s.potted[p].length),
        top: s.groups ? `<span class="pool-group">${t(`pool.${s.groups[p]}` as Key)}</span>` : undefined,
        hot: !s.over && s.turn === p,
      });
      stats = [side(0), side(1)];
    }
    this.hooks.hud({ stats, canUndo: false, hasUndo: false });
  }

  // ───────────────────────── your shot ─────────────────────────

  /** A pointer event's place on the canvas, in canvas pixels. */
  private point(e: PointerEvent): [number, number] {
    const r = this.liveCv.getBoundingClientRect();
    return [(e.clientX - r.left) * this.view.dpr, (e.clientY - r.top) * this.view.dpr];
  }

  private onDown(e: PointerEvent) {
    unlockAudio();
    this.hintShown = null;
    if (!this.canPlay() || this.drag) return;
    const s = this.state;
    const [x, y] = this.point(e);
    try {
      this.root.setPointerCapture(e.pointerId);
    } catch {
      /* the pointer is already gone */
    }
    // On the cue ball while it's in hand: move it. Anywhere else: pull back to shoot.
    const [cx, cy] = this.toScreen(s.balls[0].x, s.balls[0].y);
    const reach = Math.max(R * this.view.s * 2.2, 24 * this.view.dpr);
    if (s.inHand && Math.hypot(x - cx, y - cy) < reach) {
      this.drag = { kind: 'place', dx: cx - x, dy: cy - y };
      sfx.pick();
    } else this.drag = { kind: 'aim', x, y };
    this.render();
  }

  private onMove(e: PointerEvent) {
    const d = this.drag;
    if (!d || !this.canPlay()) return;
    const s = this.state;
    const [x, y] = this.point(e);
    if (d.kind === 'place') {
      const [tx, ty] = this.toTable(x + d.dx, y + d.dy);
      // Keep it on the table (behind the line, for the break); it can't be put down on a ball.
      const px = Math.max(R, Math.min(s.breaking ? HEAD.x : LENGTH - R, tx));
      const py = Math.max(R, Math.min(WIDTH - R, ty));
      if (canPlace(s, px, py)) Object.assign(s.balls[0], { x: px, y: py });
    } else {
      // Pull back like a cue: the shot goes the opposite way, harder the further you pull.
      const { dpr, portrait } = this.view;
      const bx = d.x - x;
      const by = d.y - y;
      const pull = Math.hypot(bx, by) / dpr;
      const full = Math.max(120, Math.min(220, Math.min(this.root.clientWidth, this.root.clientHeight) * 0.42));
      const dead = 12;
      if (pull < dead) this.aim = null;
      else {
        const angle = portrait ? Math.atan2(bx, -by) : Math.atan2(by, bx);
        this.aim = { angle, power: Math.pow(Math.min(1, (pull - dead) / full), 1.35) };
      }
    }
    this.render();
  }

  private onUp(e: PointerEvent) {
    const d = this.drag;
    this.drag = null;
    if (!d) return;
    if (this.root.hasPointerCapture(e.pointerId)) this.root.releasePointerCapture(e.pointerId);
    if (d.kind === 'place') {
      sfx.drop();
      this.save();
    } else if (this.aim && this.canPlay()) {
      this.thrust = { ...this.aim, at: performance.now() };
    }
    this.render();
  }

  private dropAim() {
    this.drag = null;
    this.aim = null;
    this.render();
  }

  // ───────────────────────── the table ─────────────────────────

  private toScreen(x: number, y: number): [number, number] {
    const v = this.view;
    return v.portrait ? [v.ox + y * v.s, v.oy + (LENGTH - x) * v.s] : [v.ox + x * v.s, v.oy + y * v.s];
  }

  private toTable(sx: number, sy: number): [number, number] {
    const v = this.view;
    return v.portrait ? [LENGTH - (sy - v.oy) / v.s, (sx - v.ox) / v.s] : [(sx - v.ox) / v.s, (sy - v.oy) / v.s];
  }

  /** A direction on the table, as one on screen. */
  private turn(x: number, y: number): [number, number] {
    return this.view.portrait ? [y, -x] : [x, y];
  }

  protected relayout() {
    const W = this.root.clientWidth;
    const H = this.root.clientHeight;
    if (!W || !H) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    for (const cv of [this.tableCv, this.liveCv]) {
      cv.width = Math.round(W * dpr);
      cv.height = Math.round(H * dpr);
    }
    const roomW = W - 8;
    const roomH = H - FOOT_ROOM - 6;
    const portrait = roomH > roomW;
    const long = portrait ? roomH : roomW;
    const short = portrait ? roomW : roomH;
    const s = Math.min(long / (LENGTH + 2 * RAIL), short / (WIDTH + 2 * RAIL), 640) * dpr;
    const across = (portrait ? WIDTH : LENGTH) * s;
    const down = (portrait ? LENGTH : WIDTH) * s;
    this.view = { s, portrait, dpr, ox: (W * dpr - across) / 2, oy: 6 * dpr + (roomH * dpr - down) / 2 };
    if (this.painter.resize(R * s)) this.stale.fill(true);
    // The Hint Bunny keeps its head down here: only its ears show under the table.
    this.hooks.occupied?.([{ x0: 0, x1: 1, y: 1 }]);
    this.drawTable();
    this.render();
  }

  /** The table itself, drawn once: wood, cloth, cushions, pockets. */
  private drawTable() {
    const c = this.tableCv.getContext('2d')!;
    const v = this.view;
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.clearRect(0, 0, this.tableCv.width, this.tableCv.height);
    // Draw in metres, the table turned to stand on end on a tall screen.
    if (v.portrait) c.setTransform(0, -v.s, v.s, 0, v.ox, v.oy + LENGTH * v.s);
    else c.setTransform(v.s, 0, 0, v.s, v.ox, v.oy);
    const cloth = CLOTH[settings.table] ?? CLOTH.felt;

    c.shadowColor = 'rgba(0,0,0,0.45)';
    c.shadowBlur = 18 * v.dpr;
    c.shadowOffsetY = 6 * v.dpr;
    const wood = c.createLinearGradient(0, -RAIL, 0, WIDTH + RAIL);
    wood.addColorStop(0, '#7a4a24');
    wood.addColorStop(0.5, '#5f3718');
    wood.addColorStop(1, '#4a2a12');
    c.fillStyle = wood;
    c.beginPath();
    c.roundRect(-RAIL, -RAIL, LENGTH + 2 * RAIL, WIDTH + 2 * RAIL, 0.075);
    c.fill();
    c.shadowColor = 'transparent';
    c.strokeStyle = 'rgba(255,225,170,0.22)';
    c.lineWidth = 0.006;
    c.beginPath();
    c.roundRect(-RAIL + 0.012, -RAIL + 0.012, LENGTH + 2 * RAIL - 0.024, WIDTH + 2 * RAIL - 0.024, 0.065);
    c.stroke();

    c.fillStyle = cloth;
    c.fillRect(-CUSHION, -CUSHION, LENGTH + 2 * CUSHION, WIDTH + 2 * CUSHION);
    // Brighter under the lamp, darker towards the cushions.
    const lamp = c.createRadialGradient(LENGTH / 2, WIDTH / 2, 0.1, LENGTH / 2, WIDTH / 2, LENGTH * 0.62);
    lamp.addColorStop(0, 'rgba(255,255,255,0.1)');
    lamp.addColorStop(1, 'rgba(0,0,0,0.16)');
    c.fillStyle = lamp;
    c.fillRect(-CUSHION, -CUSHION, LENGTH + 2 * CUSHION, WIDTH + 2 * CUSHION);

    // The head string and the foot spot.
    c.strokeStyle = 'rgba(255,255,255,0.16)';
    c.lineWidth = 0.004;
    c.beginPath();
    c.moveTo(HEAD.x, 0);
    c.lineTo(HEAD.x, WIDTH);
    c.stroke();
    c.fillStyle = 'rgba(255,255,255,0.3)';
    c.beginPath();
    c.arc(FOOT.x, FOOT.y, 0.008, 0, Math.PI * 2);
    c.fill();

    for (const p of POCKETS) {
      const [hx, hy, hr] = this.hole(p);
      const g = c.createRadialGradient(hx, hy, hr * 0.4, hx, hy, hr);
      g.addColorStop(0, '#000');
      g.addColorStop(1, '#17110b');
      c.fillStyle = g;
      c.beginPath();
      c.arc(hx, hy, hr, 0, Math.PI * 2);
      c.fill();
    }

    // Cushions: six strips of cloth, cut back at an angle where the pockets are.
    const strip = (ax: number, ay: number, bx: number, by: number, flareA: number, flareB: number) => {
      const len = Math.hypot(bx - ax, by - ay);
      const ux = (bx - ax) / len;
      const uy = (by - ay) / len;
      // Outwards is away from the middle of the table.
      const ox = ay === by ? 0 : ax === 0 ? -1 : 1;
      const oy = ay === by ? (ay === 0 ? -1 : 1) : 0;
      c.beginPath();
      c.moveTo(ax, ay);
      c.lineTo(bx, by);
      c.lineTo(bx + ox * CUSHION + ux * flareB * CUSHION, by + oy * CUSHION + uy * flareB * CUSHION);
      c.lineTo(ax + ox * CUSHION - ux * flareA * CUSHION, ay + oy * CUSHION - uy * flareA * CUSHION);
      c.closePath();
      c.fillStyle = cloth;
      c.fill();
      c.fillStyle = 'rgba(0,0,0,0.24)';
      c.fill();
      c.strokeStyle = 'rgba(255,255,255,0.2)';
      c.lineWidth = 0.004;
      c.beginPath();
      c.moveTo(ax, ay);
      c.lineTo(bx, by);
      c.stroke();
    };
    for (const y of [0, WIDTH]) {
      strip(GAP_CORNER, y, LENGTH / 2 - GAP_SIDE, y, 0.9, 0.3);
      strip(LENGTH / 2 + GAP_SIDE, y, LENGTH - GAP_CORNER, y, 0.3, 0.9);
    }
    for (const x of [0, LENGTH]) strip(x, GAP_CORNER, x, WIDTH - GAP_CORNER, 0.9, 0.9);

    // Diamonds along the rails.
    c.fillStyle = 'rgba(255,236,200,0.75)';
    const mid = -(RAIL + CUSHION) / 2;
    const diamond = (x: number, y: number) => {
      c.beginPath();
      c.arc(x, y, 0.0075, 0, Math.PI * 2);
      c.fill();
    };
    for (let k = 1; k < 8; k++) if (k !== 4) for (const y of [mid, WIDTH - mid]) diamond((LENGTH * k) / 8, y);
    for (let k = 1; k < 4; k++) for (const x of [mid, LENGTH - mid]) diamond(x, (WIDTH * k) / 4);
  }

  /** Where a pocket's hole is drawn (in metres): a little outside its mouth. */
  private hole(p: { x: number; y: number; side: boolean }): [number, number, number] {
    const out = (v: number, max: number) => (v === 0 ? -1 : v === max ? 1 : 0);
    if (p.side) return [p.x, p.y + out(p.y, WIDTH) * R * 0.95, R * 1.75];
    return [p.x + out(p.x, LENGTH) * R * 0.45, p.y + out(p.y, WIDTH) * R * 0.45, R * 2.05];
  }

  // ───────────────────────── drawing ─────────────────────────

  /** Draw the table as it is now, and keep drawing for as long as anything on it is moving. */
  protected render() {
    if (!this.state || !this.view.s) return;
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
    this.clacks = 0;

    // An opponent's shot: the cue ball put down (if in hand), the cue drawn back, then through.
    if (this.foe && !this.paused) {
      const { plan, at, from } = this.foe;
      const placing = plan.place ? 380 : 0;
      const aiming = settings.poolFast ? 380 : 900;
      const e = now - at;
      busy = true;
      if (plan.place && e < placing) {
        const k = 1 - Math.pow(1 - e / placing, 3);
        s.balls[0].x = from.x + (plan.place.x - from.x) * k;
        s.balls[0].y = from.y + (plan.place.y - from.y) * k;
      } else {
        if (plan.place) Object.assign(s.balls[0], plan.place);
        this.aim = { angle: plan.angle, power: plan.power * Math.min(1, (e - placing) / (aiming * 0.7)) };
        if (e >= placing + aiming) {
          this.foe = null;
          this.thrust = { angle: plan.angle, power: plan.power, at: now };
        }
      }
    }
    if (this.thrust && !this.paused) {
      busy = true;
      if (now - this.thrust.at >= THRUST) this.strikeNow(this.thrust);
    }

    if (this.shot && !this.paused) {
      busy = true;
      const before = s.balls.map((b) => [b.wx, b.wy]);
      this.behind += dt;
      let steps = 0;
      let moving = true;
      while (this.behind >= DT && moving) {
        moving = step(s.balls, this.shot, this.hear);
        this.behind -= DT;
        steps++;
      }
      // Each ball turns as far as its roll carried it.
      s.balls.forEach((b, n) => {
        if (!b.on) return;
        const [sx, sy] = this.turn((b.wx + before[n][0]) / 2, (b.wy + before[n][1]) / 2);
        const speed = Math.hypot(sx, sy);
        if (speed < 1e-6) return;
        this.rolled[n] = [-sy / speed, sx / speed];
        roll(this.turned[n], -sy / speed, sx / speed, (speed * steps * DT) / R);
        this.stale[n] = true;
      });
      if (!moving) this.landed();
    }

    // Slowing to a stop, a ball turns a little further than its roll alone would take it (never
    // back), so that its number is facing up as it comes to rest.
    for (let n = 1; n < s.balls.length; n++) {
      const b = s.balls[n];
      if (!b.on) continue;
      const speed = Math.hypot(b.wx, b.wy);
      if (speed >= SETTLE) continue;
      // Still rolling: be there by the time it stops. At rest: finish off gently.
      const rate = speed > 0 ? 3 / Math.max(0.05, speed / ROLL) : 9;
      const most = dt * Math.max(7, (0.8 * speed) / R);
      if (faceUp(this.turned[n], 1 - Math.exp(-dt * rate), this.rolled[n][0], this.rolled[n][1], most) > 0) {
        this.stale[n] = true;
        busy = true;
      }
    }
    for (const [n, sink] of this.sinking) {
      if (now - sink.at > SINK) this.sinking.delete(n);
      else busy = true;
    }
    if (this.hintShown) {
      if (now > this.hintShown.until) this.hintShown = null;
      else busy = true;
    }

    this.draw(now);
    if (busy && !this.paused) this.loop();
  };

  /** What the table sounds like, and balls starting down a pocket. */
  private hear = (kind: 'ball' | 'rail' | 'pocket', strength: number, a: number, b: number) => {
    if (kind === 'pocket') {
      const ball = this.state.balls[a];
      this.sinking.set(a, { at: performance.now(), x: ball.x, y: ball.y, pocket: b });
      sfx.pocket();
      haptic(12);
      return;
    }
    // A break is dozens of clicks in a moment: the loudest few say it all.
    if (strength < 0.06 || this.clacks++ > 3) return;
    const k = Math.min(1, strength / (V_MAX * 0.6));
    if (kind === 'ball') sfx.clack(k);
    else sfx.cushion(k);
  };

  private draw(now: number) {
    const s = this.state;
    const c = this.ctx;
    const v = this.view;
    const r = R * v.s;
    c.clearRect(0, 0, this.liveCv.width, this.liveCv.height);

    const mine = this.canPlay();
    const targets = mine && !s.breaking ? legalTargets(s) : [];
    const hint = this.hintShown;

    // Shadows first, so no ball's shadow falls over another ball.
    const S = this.painter.size;
    for (let n = 0; n < s.balls.length; n++) {
      const b = s.balls[n];
      if (!b.on) continue;
      const [x, y] = this.toScreen(b.x, b.y);
      c.drawImage(this.painter.shadow, x - S + r * 0.22, y - S + r * 0.3);
    }

    // The balls you may hit wear a faint ring (when that's fewer than all of them).
    if (targets.length && (s.variant === 'nine' || s.groups || targets[0] === 8)) {
      c.strokeStyle = 'rgba(255,255,255,0.6)';
      c.lineWidth = 1.5 * v.dpr;
      for (const n of targets) {
        const [x, y] = this.toScreen(s.balls[n].x, s.balls[n].y);
        c.beginPath();
        c.arc(x, y, r + 2.5 * v.dpr, 0, Math.PI * 2);
        c.stroke();
      }
    }

    if (hint) this.drawAim(hint.plan.place ?? s.balls[0], { angle: hint.plan.angle, power: hint.plan.power }, true);
    else if (this.aim && !this.thrust) this.drawAim(s.balls[0], this.aim, false);

    for (let n = 0; n < s.balls.length; n++) {
      const b = s.balls[n];
      const sink = this.sinking.get(n);
      if (!b.on && !sink) continue;
      if (this.stale[n]) {
        this.painter.paint(n, this.turned[n]);
        this.stale[n] = false;
      }
      if (sink && !(n === 0 && b.on)) {
        // Down the pocket: sliding into the hole, shrinking and dimming.
        const k = Math.min(1, (now - sink.at) / SINK);
        const [hx, hy] = this.hole(POCKETS[sink.pocket]);
        const [x, y] = this.toScreen(sink.x + (hx - sink.x) * k, sink.y + (hy - sink.y) * k);
        c.globalAlpha = 1 - k * k;
        this.painter.draw(c, n, x, y, 1 - 0.4 * k);
        c.globalAlpha = 1;
        continue;
      }
      const [x, y] = this.toScreen(b.x, b.y);
      this.painter.draw(c, n, x, y);
    }

    // The cue ball in hand: a ring to say it can be picked up.
    if (mine && s.inHand && !this.aim) {
      const [x, y] = this.toScreen(s.balls[0].x, s.balls[0].y);
      c.strokeStyle = 'rgba(255,213,74,0.9)';
      c.lineWidth = 2 * v.dpr;
      c.setLineDash([5 * v.dpr, 4 * v.dpr]);
      c.beginPath();
      c.arc(x, y, r + 5 * v.dpr, 0, Math.PI * 2);
      c.stroke();
      c.setLineDash([]);
    }

    if (this.thrust) this.drawCue(s.balls[0], this.thrust.angle, this.thrust.power * (1 - Math.min(1, (now - this.thrust.at) / THRUST)));
    else if (hint) this.drawCue(hint.plan.place ?? s.balls[0], hint.plan.angle, hint.plan.power);
    else if (this.aim) this.drawCue(s.balls[0], this.aim.angle, this.aim.power);
  }

  /** The sight line: where the cue ball goes, the ball it meets, and where each heads after. */
  private drawAim(from: { x: number; y: number }, aim: Aim, ghostCue: boolean) {
    const s = this.state;
    const c = this.ctx;
    const v = this.view;
    const r = R * v.s;
    const balls = ghostCue ? [{ ...s.balls[0], ...from }, ...s.balls.slice(1)] : s.balls;
    const hit = sight(balls, aim.angle);
    const wrong = hit.ball !== null && !legalTargets(s).includes(hit.ball);
    const [x0, y0] = this.toScreen(from.x, from.y);
    const [x1, y1] = this.toScreen(hit.x, hit.y);
    const [dx, dy] = this.turn(Math.cos(aim.angle), Math.sin(aim.angle));
    const ink = wrong ? '255,120,105' : '255,255,255';
    c.lineCap = 'round';

    if (ghostCue) {
      c.strokeStyle = 'rgba(255,255,255,0.8)';
      c.lineWidth = 1.5 * v.dpr;
      c.beginPath();
      c.arc(x0, y0, r, 0, Math.PI * 2);
      c.stroke();
    }
    c.strokeStyle = `rgba(${ink},0.75)`;
    c.lineWidth = 1.6 * v.dpr;
    c.beginPath();
    c.moveTo(x0 + dx * r, y0 + dy * r);
    c.lineTo(x1 - dx * r, y1 - dy * r);
    c.stroke();
    // Where the cue ball will be when it arrives.
    c.fillStyle = `rgba(${ink},0.16)`;
    c.beginPath();
    c.arc(x1, y1, r, 0, Math.PI * 2);
    c.fill();
    c.stroke();

    if (!settings.poolGuide) return;
    const [nx, ny] = this.turn(hit.nx, hit.ny);
    const reach = (0.35 + 0.65 * aim.power) * v.s;
    if (hit.ball === null) {
      // Off the cushion.
      c.strokeStyle = `rgba(${ink},0.4)`;
      c.beginPath();
      c.moveTo(x1, y1);
      c.lineTo(x1 + nx * reach * 0.22, y1 + ny * reach * 0.22);
      c.stroke();
      return;
    }
    // The struck ball leaves along the line of centres, in its own colour...
    const [bx, by] = this.toScreen(s.balls[hit.ball].x, s.balls[hit.ball].y);
    const go = reach * (0.12 + 0.5 * hit.full);
    c.strokeStyle = wrong ? `rgba(${ink},0.8)` : css(colourOf(hit.ball));
    c.lineWidth = 3.2 * v.dpr;
    c.beginPath();
    c.moveTo(bx + nx * r, by + ny * r);
    c.lineTo(bx + nx * (r + go), by + ny * (r + go));
    c.stroke();
    c.strokeStyle = 'rgba(255,255,255,0.85)';
    c.lineWidth = 1.2 * v.dpr;
    c.stroke();
    // ...and the cue ball glances off across it.
    const along = dx * nx + dy * ny;
    const tx = dx - nx * along;
    const ty = dy - ny * along;
    const glance = Math.hypot(tx, ty);
    if (glance > 0.05) {
      c.strokeStyle = `rgba(${ink},0.45)`;
      c.lineWidth = 1.6 * v.dpr;
      c.beginPath();
      c.moveTo(x1, y1);
      c.lineTo(x1 + (tx / glance) * reach * 0.3 * glance, y1 + (ty / glance) * reach * 0.3 * glance);
      c.stroke();
    }
  }

  /** The cue, behind the cue ball and drawn back by the power of the shot. */
  private drawCue(at: { x: number; y: number }, angle: number, power: number) {
    const c = this.ctx;
    const v = this.view;
    const r = R * v.s;
    const [x, y] = this.toScreen(at.x, at.y);
    const [dx, dy] = this.turn(Math.cos(angle), Math.sin(angle));
    const gap = r * (1.25 + power * 5.5);
    const len = 0.95 * v.s;
    c.save();
    c.translate(x, y);
    c.rotate(Math.atan2(dy, dx) + Math.PI);
    c.shadowColor = 'rgba(0,0,0,0.4)';
    c.shadowBlur = 4 * v.dpr;
    c.shadowOffsetY = 3 * v.dpr;
    const tip = r * 0.17;
    const butt = r * 0.38;
    const shaft = c.createLinearGradient(gap, 0, gap + len, 0);
    shaft.addColorStop(0, '#f0dcae');
    shaft.addColorStop(0.58, '#d9b877');
    shaft.addColorStop(0.6, '#3b2414');
    shaft.addColorStop(1, '#1d120a');
    c.fillStyle = shaft;
    c.beginPath();
    c.moveTo(gap, -tip);
    c.lineTo(gap + len, -butt);
    c.lineTo(gap + len, butt);
    c.lineTo(gap, tip);
    c.closePath();
    c.fill();
    c.shadowColor = 'transparent';
    // Ferrule and chalked tip.
    c.fillStyle = '#f4f1e8';
    c.fillRect(gap, -tip, r * 0.5, tip * 2);
    c.fillStyle = '#3f7fb5';
    c.fillRect(gap - r * 0.12, -tip, r * 0.14, tip * 2);
    // How hard: a bar along the butt, filling from green to red.
    c.fillStyle = `hsl(${Math.round(120 - 120 * power)} 85% 55%)`;
    c.fillRect(gap + len * 0.62, -butt * 0.35, len * 0.34 * power, butt * 0.7);
    c.restore();
  }

  /** The words under the table: whose shot it is and what they're on. */
  private renderInfo() {
    const s = this.state;
    let text = '';
    if (!s || s.over || this.picker || this.shot) text = '';
    else if (s.turn !== 0) text = t('pool.foeShooting', { who: this.foeName() });
    else if (s.breaking) text = t('pool.yourBreak');
    else if (s.inHand) text = t('pool.inHand');
    else if (s.variant === 'nine') text = t('pool.hitLowest', { n: legalTargets(s)[0] });
    else if (legalTargets(s)[0] === 8) text = t('pool.onEight');
    else if (s.opponent === 'solo') text = t('pool.clearTable');
    else text = s.groups ? t(`pool.youAre.${s.groups[0]}` as Key) : t('pool.openTable');
    if (this.info.textContent !== text) this.info.textContent = text;
    this.info.hidden = !text;
  }
}
