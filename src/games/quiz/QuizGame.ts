import { type GameHooks, type HudStat, store } from '../../core/game';
import { TableGame } from '../../core/tableGame';
import { type Key, t } from '../../i18n';
import { GuestLobby, Lobby } from '../../net/lobby';
import { type GuestRoom, HostRoom, type RoomMsg, type Seat, local, showCode } from '../../net/room';
import { haptic, sfx } from '../../ui/feedback';
import { settings } from '../../ui/settings';
import { AI_NAMES, aiAnswer, aiMove, aiPick } from './ai';
import { draw, warm } from './questions';
import { CATS, HUB, type QuizState, RING, answer, ask, move, newGame, next, pick, roll, sliceCount, space, spokeSpace } from './rules';

const SAVE_KEY = 'ninnies.quiz.save.v1';
const SEATS_KEY = 'ninnies.quiz.seats.v1';
const MAX_PLAYERS = 6;

/** The six categories: colour, emoji and name key. */
export const CAT_COLOURS = ['#3d8fe0', '#ec6fa8', '#f2c230', '#9a6b3f', '#4cb860', '#f08a2c'];
const CAT_EMOJI = ['🌍', '🎬', '📜', '🎨', '🔬', '⚽'];
const catName = (c: number) => t(`quiz.cat.${c}` as Key);
const PLAYER_COLOURS = ['#e8504a', '#2bb5b0', '#8e6bbf', '#f5f1e6', '#3a3a3a', '#9ccc3c'];

/** What a player can do, sent by guests to the host. */
type Act = { a: 'roll' } | { a: 'go'; to: number } | { a: 'pick'; cat: number } | { a: 'answer'; i: number };

/** Board geometry, in SVG units around the middle. */
const STEP = 360 / RING;
const R_OUT = 97;
const R_IN = 77;
const HUB_R = 16;
const CELL = (R_IN - HUB_R) / 5;
const WALK_MS = 150;

const polar = (r: number, deg: number) => {
  const a = (deg * Math.PI) / 180;
  return [r * Math.sin(a), -r * Math.cos(a)];
};
const f = (n: number) => n.toFixed(2);

/** The middle of space n. */
function centre(n: number): [number, number] {
  if (n === HUB) return [0, 0];
  if (n < RING) return polar((R_OUT + R_IN) / 2, n * STEP) as [number, number];
  const s = Math.floor((n - RING) / 5);
  const j = (n - RING) % 5;
  return polar(R_IN - (j + 0.5) * CELL, s * 7 * STEP) as [number, number];
}

function boardSvg() {
  let out = '';
  for (let n = 0; n < RING; n++) {
    const sp = space(n);
    const big = sp.kind === 'big';
    const [r0, r1] = big ? [R_IN - 3, R_OUT + 2] : [R_IN, R_OUT];
    const a0 = (n - 0.5) * STEP;
    const a1 = (n + 0.5) * STEP;
    const [x0, y0] = polar(r1, a0);
    const [x1, y1] = polar(r1, a1);
    const [x2, y2] = polar(r0, a1);
    const [x3, y3] = polar(r0, a0);
    const fill = sp.kind === 'again' ? '#f4ead2' : CAT_COLOURS[(sp as { cat: number }).cat];
    out += `<path class="qz-space${big ? ' big' : ''}" data-n="${n}" fill="${fill}" d="M${f(x0)} ${f(y0)}A${r1} ${r1} 0 0 1 ${f(x1)} ${f(y1)}L${f(x2)} ${f(y2)}A${r0} ${r0} 0 0 0 ${f(x3)} ${f(y3)}Z"/>`;
    const [cx, cy] = centre(n);
    if (big) out += `<text x="${f(cx)}" y="${f(cy)}" class="qz-glyph big">${CAT_EMOJI[(sp as { cat: number }).cat]}</text>`;
    if (sp.kind === 'again') out += `<text x="${f(cx)}" y="${f(cy)}" class="qz-glyph again">⟳</text>`;
  }
  for (let s = 0; s < CATS; s++)
    for (let j = 0; j < 5; j++) {
      const n = spokeSpace(s, j);
      const sp = space(n) as { cat: number };
      out += `<rect class="qz-space" data-n="${n}" fill="${CAT_COLOURS[sp.cat]}" x="-6.5" y="${f(-(R_IN - j * CELL))}" width="13" height="${f(CELL)}" transform="rotate(${f(s * 7 * STEP)})"/>`;
    }
  // The middle: a wheel of the six colours.
  let hub = '';
  for (let c = 0; c < CATS; c++) hub += wedge(0, 0, HUB_R, c, CAT_COLOURS[c]);
  out += `<g class="qz-space hub" data-n="${HUB}">${hub}<circle r="${HUB_R}" fill="none"/></g>`;
  return out;
}

/** One sixth of a circle (slice c), as a path. */
function wedge(cx: number, cy: number, r: number, c: number, fill: string) {
  const [x0, y0] = polar(r, c * 60 - 30);
  const [x1, y1] = polar(r, c * 60 + 30);
  return `<path fill="${fill}" d="M${f(cx)} ${f(cy)}L${f(cx + x0)} ${f(cy + y0)}A${r} ${r} 0 0 1 ${f(cx + x1)} ${f(cy + y1)}Z"/>`;
}

/** A player's token: their colour round a little wheel of the slices they've won. */
function tokenSvg(p: number, slices: boolean[]) {
  const inner = slices.map((on, c) => wedge(0, 0, 4.3, c, on ? CAT_COLOURS[c] : 'rgba(255,255,255,0.85)')).join('');
  return `<circle r="6" fill="${PLAYER_COLOURS[p]}" stroke="rgba(0,0,0,0.55)" stroke-width="0.7"/>${inner}<circle r="4.3" fill="none" stroke="rgba(0,0,0,0.35)" stroke-width="0.4"/>`;
}

/** A small pie of won slices, for the scores. */
const pieSvg = (slices: boolean[]) => `<svg viewBox="-6 -6 12 12" class="qz-pie">${slices.map((on, c) => wedge(0, 0, 5.5, c, on ? CAT_COLOURS[c] : 'rgba(255,255,255,0.18)')).join('')}</svg>`;

/** A guest's game in memory (its room code), so the start screen can offer to go back to it. */
let liveGuest: string | null = null;
/** How long an online player can leave their turn before the host may hand it to the computer. */
const IDLE_MS = 45000;

const DIE = ['⚀', '⚁', '⚂', '⚃', '⚄', '⚅'];
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

export class QuizGame extends TableGame<QuizState> {
  readonly id = 'quiz' as const;
  readonly restartLabel = 'menu.restartGame' as const;

  private svg: SVGSVGElement;
  private tokensEl: SVGGElement;
  private panel: HTMLElement;
  private card: HTMLElement;
  /** Hosting: the room guests play in (none for a game on this phone only). */
  private room: HostRoom | null = null;
  /** Guesting: the room, and the lobby shown until the host starts. */
  private guest: GuestRoom | null = null;
  private guestLobby: GuestLobby | null = null;
  private lobby: Lobby | null = null;
  /** Where each token is drawn (it walks after where it is). */
  private shown: number[] = [];
  private walkSeen = 0;
  private walking = false;
  private rolling = false;
  /** Whose turn was last announced, so a turn change on this phone gets a banner. */
  private announced = -1;
  /** Counts question fetches, so only the latest is used. */
  private ticket = 0;
  /** An online player has left their turn a long while. */
  private idle = false;

  constructor(root: HTMLElement, hooks: GameHooks) {
    super(root, hooks, SAVE_KEY);
    root.classList.add('quiz-root');
    root.innerHTML = `<div class="qz-board"><svg viewBox="-102 -102 204 204">${boardSvg()}<g class="qz-tokens"></g></svg></div><div class="qz-panel"></div><div class="qz-card" hidden></div>`;
    this.svg = root.querySelector('svg')!;
    this.tokensEl = root.querySelector('.qz-tokens')!;
    this.panel = root.querySelector('.qz-panel')!;
    this.card = root.querySelector('.qz-card')!;
    this.svg.addEventListener('click', (e) => {
      const n = (e.target as Element).closest<SVGElement>('[data-n]')?.dataset.n;
      if (n !== undefined) this.input({ a: 'go', to: Number(n) });
    });
    this.panel.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).closest('.qz-die')) this.input({ a: 'roll' });
      if ((e.target as HTMLElement).closest('.qz-takeover')) this.takeOver();
    });
    this.card.addEventListener('click', (e) => {
      const b = (e.target as HTMLElement).closest<HTMLElement>('button[data-i], button[data-cat]');
      if (!b || b.hasAttribute('disabled')) return;
      if (b.dataset.i !== undefined) this.input({ a: 'answer', i: Number(b.dataset.i) });
      else this.input({ a: 'pick', cat: Number(b.dataset.cat) });
    });
  }

  /** A game on the table to continue: a hosted one saved here, or one joined (still in memory). */
  static saved(): string | null {
    if (liveGuest) return t('lobby.guestStatus', { code: showCode(liveGuest) });
    const s = store.get<QuizState>(SAVE_KEY);
    if (!s || s.phase === 'over') return null;
    return QuizGame.describe(s);
  }

  private static describe(s: QuizState) {
    const best = Math.max(...s.players.map(sliceCount));
    return t('quiz.saved', { n: s.players.length, best, goal: s.goal });
  }

  // ───────────────────────── who plays where ─────────────────────────

  get active() {
    return Boolean(this.state) || Boolean(this.guest);
  }

  private get seats(): Seat[] {
    return this.state?.seats ?? [];
  }

  /** The seat this phone plays, if any (for a guest, theirs; for the host, its own players). */
  private mine(p: number) {
    if (this.guest) return this.guest.last?.you === p;
    return local(this.seats[p]);
  }

  private name(p: number) {
    const s = this.seats[p];
    if (!s) return '';
    if (this.guest ? this.guest.last?.you === p : s.kind === 'me') return t('you');
    return esc(s.name);
  }

  // ───────────────────────── controller ─────────────────────────

  /** A new game opens on the lobby: who's playing, here, online, or the computer. */
  newGame() {
    this.leaveGuest();
    this.stopCascade();
    this.cancelAll();
    this.lobby?.close();
    const seats: Seat[] = store.get<Seat[]>(SEATS_KEY)?.filter((s) => s.kind !== 'online') ?? [
      { kind: 'me', name: '' },
      { kind: 'ai', name: AI_NAMES[0], level: 1 },
      { kind: 'ai', name: AI_NAMES[1], level: 1 },
    ];
    // Keep the room open between games, with the people in it.
    const keep = this.room;
    if (keep) seats.splice(0, seats.length, ...keep.seats);
    this.room = null;
    if (keep) keep.started = false;
    this.state = newGame(seats.length >= 2 ? seats : [seats[0], { kind: 'ai', name: AI_NAMES[0], level: 1 }], this.goal());
    this.render(false);
    warm();
    this.lobby = new Lobby(this.root, {
      game: 'quiz',
      title: t('quiz.name'),
      max: MAX_PLAYERS,
      seats: this.state.seats,
      room: keep,
      newAi: (list) => {
        const used = new Set(list.map((s) => s.name));
        return { kind: 'ai', name: AI_NAMES.find((n) => !used.has(n)) ?? AI_NAMES[0], level: 1 };
      },
      aiText: (s) => ({ name: esc(s.name), about: t('quiz.aiAbout') }),
      pawn: (i) => `<svg viewBox="-7 -7 14 14">${tokenSvg(i, Array(CATS).fill(false))}</svg>`,
      tip: t('quiz.lobbyTip'),
      onChange: (list) => {
        this.state = newGame(list, this.goal());
        this.render(false);
        this.emitHud();
      },
      onStart: (list, room) => this.start(list, room),
    });
  }

  private goal() {
    return settings.quizShort ? 3 : CATS;
  }

  private start(seats: Seat[], room: HostRoom | null) {
    this.lobby = null;
    store.set(SEATS_KEY, seats);
    this.state = newGame(seats, this.goal());
    this.shown = [];
    this.announced = -1;
    if (room) {
      this.room = room;
      this.state.room = room.code;
      room.started = true;
      room.onAct = (p, a) => this.act(p, a as Act);
    }
    this.hooks.event?.('start');
    this.changed();
  }

  restart() {
    this.again();
  }

  again() {
    if (this.guest) return;
    this.newGame();
  }

  status() {
    if (this.guest) return t('lobby.guestStatus', { code: showCode(this.guest.code) });
    return QuizGame.describe(this.state);
  }

  key(e: KeyboardEvent) {
    const s = this.state;
    if (!s || !this.mine(s.turn)) return false;
    if (e.key === ' ' && s.phase === 'roll') {
      this.input({ a: 'roll' });
      return true;
    }
    if (s.phase === 'ask' && /^[1-4]$/.test(e.key)) {
      this.input({ a: 'answer', i: Number(e.key) - 1 });
      return true;
    }
    return false;
  }

  refresh() {
    if (this.state) this.render(false);
  }

  undo() {}

  hint() {
    this.hooks.toast(t('quiz.noHint'));
  }

  protected isFinished(s: QuizState) {
    return s.phase === 'over';
  }

  protected onResume() {
    const s = this.state;
    this.shown = [];
    this.announced = -1;
    // Reopen the room under the same code: guests still on the page find their way back.
    if (s.room && s.seats.some((x) => x.kind === 'online')) {
      this.room = new HostRoom('quiz', s.seats, s.room);
      this.room.started = true;
      this.room.onAct = (p, a) => this.act(p, a as Act);
      this.room.state = s;
      this.room.publish();
    }
    // A question that was on its way is fetched again.
    if (s.phase === 'ask' && !s.q) s.phase = 'fetch';
  }

  protected save() {
    if (!this.guest) super.save();
  }

  protected settle() {
    this.walking = false;
    this.rolling = false;
  }

  protected cascadeCards() {
    return [];
  }

  protected cardSize() {
    return { cw: 60, ch: 84 };
  }

  protected relayout() {
    if (this.state) this.render(false);
  }

  /** Seat the Hint Bunny on top of the panel when it runs along the bottom (not beside the wheel). */
  private liftBunny() {
    const host = this.root.parentElement?.style;
    const below = this.root.clientHeight - this.panel.offsetTop;
    if (this.panel.offsetLeft > this.root.clientWidth / 2 || !this.state) host?.removeProperty('--bunny-lift');
    else host?.setProperty('--bunny-lift', `${Math.round(below - 6)}px`);
  }

  // ───────────────────────── joining someone else's game ─────────────────────────

  /** Play in someone else's room: show their lobby, then their game as it goes. */
  join(room: GuestRoom, onLeave: () => void) {
    this.lobby?.close();
    this.lobby = null;
    this.room?.close();
    this.room = null;
    this.cancelAll();
    this.leaveGuest();
    this.guest = room;
    liveGuest = room.code;
    this.state = undefined as unknown as QuizState;
    this.shown = [];
    this.announced = -1;
    this.card.hidden = true;
    this.panel.innerHTML = '';
    this.tokensEl.innerHTML = '';
    this.guestLobby = new GuestLobby(this.root, room, (i) => `<svg viewBox="-7 -7 14 14">${tokenSvg(i, Array(CATS).fill(false))}</svg>`, (s) => ({ name: esc(s.name), about: t('quiz.aiAbout') }), () => {
      this.leaveGuest();
      onLeave();
    });
    room.onRoom = (m) => this.fromHost(m);
    room.onLine = (up) => !up && this.state && this.hooks.toast(t('lobby.reconnecting'));
  }

  private fromHost(m: RoomMsg) {
    if (m.game !== 'quiz') return;
    if (!m.started || !m.state) {
      if (!this.guestLobby) {
        // Back in the lobby for the next game.
        this.state = undefined as unknown as QuizState;
        this.card.hidden = true;
        this.guestLobby = new GuestLobby(this.root, this.guest!, (i) => `<svg viewBox="-7 -7 14 14">${tokenSvg(i, Array(CATS).fill(false))}</svg>`, (s) => ({ name: esc(s.name), about: t('quiz.aiAbout') }), () => this.leaveGuest());
      }
      this.guestLobby.draw(m);
      return;
    }
    if (this.guestLobby) {
      this.guestLobby.close();
      this.guestLobby = null;
      this.hooks.event?.('start');
    }
    const before = this.state;
    this.state = m.state as QuizState;
    this.react(before);
    if (!this.paused) this.step();
  }

  private leaveGuest() {
    liveGuest = null;
    this.guest?.close();
    this.guest = null;
    this.guestLobby?.close();
    this.guestLobby = null;
  }

  // ───────────────────────── playing ─────────────────────────

  /** A tap on this phone: the host plays it, a guest sends it over. */
  private input(a: Act) {
    const s = this.state;
    if (!s || this.paused || !this.mine(s.turn) || this.walking || this.rolling) return;
    if (a.a === 'roll' && s.phase !== 'roll') return;
    if (a.a === 'go' && (s.phase !== 'move' || !s.options[a.to])) return;
    if (a.a === 'answer' && s.phase !== 'ask') return;
    if (a.a === 'pick' && s.phase !== 'pick') return;
    if (this.guest) {
      // Show the tap straight away; the host's answer follows.
      if (a.a === 'answer') this.card.querySelectorAll('button[data-i]').forEach((b) => b.toggleAttribute('disabled', true));
      if (a.a === 'roll') this.spinDie();
      this.guest.act(a);
      return;
    }
    this.act(s.turn, a);
  }

  /** The host plays a move from seat p (here, a guest's, or the computer's). */
  private act(p: number, a: Act) {
    const s = this.state;
    if (!s || this.guest || p !== s.turn) return;
    const before = structuredClone(s);
    if (a.a === 'roll' && s.phase === 'roll') roll(s, 1 + Math.floor(Math.random() * 6));
    else if (a.a === 'go' && s.phase === 'move' && s.options[a.to]) move(s, a.to);
    else if (a.a === 'pick' && s.phase === 'pick' && a.cat >= 0 && a.cat < CATS) pick(s, a.cat);
    else if (a.a === 'answer' && s.phase === 'ask' && a.i >= 0 && a.i < 4) answer(s, a.i);
    else return;
    this.react(before);
    this.changed();
  }

  /** Save, tell the guests, and carry on. */
  private changed() {
    this.save();
    if (this.room) {
      this.room.state = this.state;
      this.room.publish();
    }
    if (!this.paused) this.step();
  }

  /** Sounds and moments for what just changed (on every phone). */
  private react(before: QuizState | undefined) {
    const s = this.state;
    if (!before) return;
    if (s.roll && !before.roll) this.spinDie(s.roll);
    if (s.phase === 'reveal' && before.phase === 'ask' && s.q) {
      const right = s.chose === s.q.answer;
      if (right) sfx.complete();
      else sfx.sad();
      haptic(right ? 10 : 25);
      if (s.won) this.hooks.event?.('complete', 0.5);
      else if (right && this.mine(s.turn)) this.hooks.event?.('suit', 0.5);
    }
  }

  protected step() {
    const s = this.state;
    if (!s || this.paused) return;
    this.emitHud();
    this.render();
    if (this.guest) return;
    if (s.phase === 'over') return this.finish();
    // Let the token arrive first.
    if (this.walking) return this.after('step', WALK_MS, () => this.step());
    if (s.phase === 'fetch') return this.fetchQuestion();
    if (s.phase === 'reveal') {
      const ms = (s.q?.why ? 3600 : 2200) + (s.final ? 1000 : 0);
      return this.after('next', settings.quizFast ? ms * 0.6 : ms, () => {
        next(s);
        this.changed();
      });
    }
    const seat = s.seats[s.turn];
    this.idle = false;
    if (seat.kind === 'online') this.after('idle', IDLE_MS, () => ((this.idle = true), this.render()));
    else this.cancel('idle');
    if (seat.kind !== 'ai') return;
    const level = seat.level ?? 1;
    const p = s.turn;
    if (s.phase === 'roll') this.after('ai', 900, () => this.act(p, { a: 'roll' }));
    if (s.phase === 'move') this.after('ai', 1300, () => this.act(p, { a: 'go', to: aiMove(s, level) }));
    if (s.phase === 'pick') this.after('ai', 1000, () => this.act(p, { a: 'pick', cat: aiPick() }));
    if (s.phase === 'ask' && s.q) {
      const q = s.q;
      this.after('ai', 2200 + Math.random() * 2200, () => this.act(p, { a: 'answer', i: aiAnswer(q, level) }));
    }
  }

  /** An online player gone quiet: the computer plays their seat from here on. */
  private takeOver() {
    const s = this.state;
    const seat = s?.seats[s.turn];
    if (!s || this.guest || seat?.kind !== 'online') return;
    s.seats[s.turn] = { kind: 'ai', name: `${seat.name} 🤖`, level: 1 };
    if (this.room) this.room.seats = s.seats;
    this.idle = false;
    this.changed();
  }

  private fetchQuestion() {
    const s = this.state;
    const ticket = ++this.ticket;
    const cat = s.cat ?? 0;
    draw(cat).then((q) => {
      if (ticket !== this.ticket || this.state !== s || s.phase !== 'fetch') return;
      if (!q) {
        // Offline with nothing saved for this category: on to the next player.
        this.hooks.toast(t('quiz.offline'));
        s.q = null;
        next(s);
      } else ask(s, q);
      this.changed();
    });
  }

  private finish() {
    const s = this.state;
    const w = s.winner ?? 0;
    this.clearSave();
    const youWon = this.mine(w);
    if (youWon) sfx.win();
    this.hooks.event?.(youWon ? 'win' : 'stuck');
    this.after('result', 1400, () =>
      this.hooks.finished({
        title: youWon && !this.guest && s.seats.filter((x) => local(x)).length > 1 ? t('quiz.wins', { who: esc(s.seats[w].name) }) : youWon ? t('win.won') : t('quiz.wins', { who: this.name(w) }),
        line: t('quiz.resultLine', { n: s.asked }),
        stats: s.seats.map((_, p) => ({ label: this.name(p), value: `${s.right[p]} ✓` })),
        celebrate: false,
        again: this.guest ? undefined : t('quiz.again'),
      }),
    );
  }

  // ───────────────────────── showing it ─────────────────────────

  protected emitHud() {
    const s = this.state;
    if (!s) return this.hooks.hud({ stats: [], canUndo: false, hasUndo: false });
    const stats: HudStat[] = s.seats.map((_, p) => ({
      label: this.name(p),
      value: `${sliceCount(s.players[p])}/${s.goal}`,
      top: pieSvg(s.players[p].slices),
      hot: p === s.turn,
    }));
    this.hooks.hud({ stats, canUndo: false, hasUndo: false });
  }

  private spinDie(value?: number) {
    this.rolling = true;
    sfx.shuffle();
    const die = () => this.panel.querySelector('.qz-die');
    let n = 0;
    const tick = () => {
      const el = die();
      if (el) el.textContent = DIE[Math.floor(Math.random() * 6)];
      if (++n < 7) return this.after('die', 60, tick);
      this.rolling = false;
      if (value && el) el.textContent = DIE[value - 1];
      this.render();
    };
    tick();
  }

  protected render(animate = true) {
    const s = this.state;
    if (!s) return;
    this.renderTokens(animate);
    this.renderOptions();
    this.renderPanel();
    this.renderCard();
    this.liftBunny();
    // A turn passing between players on this phone: say whose it is.
    if (s.turn !== this.announced && s.phase === 'roll') {
      this.announced = s.turn;
      const here = s.seats.filter((x) => local(x)).length > 1;
      if (here && this.mine(s.turn) && !this.guest) this.hooks.toast(t('lobby.turnOf', { name: esc(s.seats[s.turn].name) }));
    }
  }

  private renderTokens(animate: boolean) {
    const s = this.state;
    if (this.shown.length !== s.players.length || !animate) {
      this.shown = s.players.map((p) => p.pos);
      this.walkSeen = s.walkId;
      this.walking = false;
    }
    // A new walk: step the token along it, a space at a time.
    if (s.walkId !== this.walkSeen && s.walk.length) {
      this.walkSeen = s.walkId;
      const who = s.players.findIndex((p) => p.pos === s.walk[s.walk.length - 1]);
      const p = who === s.turn || who < 0 ? s.turn : who;
      const path = [...s.walk];
      this.walking = true;
      const stepOn = () => {
        const at = path.shift();
        if (at === undefined) {
          this.walking = false;
          sfx.drop();
          this.render();
          return;
        }
        this.shown[p] = at;
        sfx.move();
        this.drawTokens();
        this.after('walk', WALK_MS, stepOn);
      };
      stepOn();
      return;
    }
    if (!this.walking) this.shown = s.players.map((p) => p.pos);
    this.drawTokens();
  }

  private drawTokens() {
    const s = this.state;
    // Players sharing a space sit around its middle.
    const at = new Map<number, number[]>();
    this.shown.forEach((n, p) => at.set(n, [...(at.get(n) ?? []), p]));
    let html = '';
    s.players.forEach((pl, p) => {
      const here = at.get(this.shown[p])!;
      const k = here.indexOf(p);
      const [cx, cy] = centre(this.shown[p]);
      const spread = here.length > 1 ? (this.shown[p] === HUB ? 8 : 4.5) : 0;
      const a = (k / here.length) * Math.PI * 2;
      const x = cx + spread * Math.cos(a);
      const y = cy + spread * Math.sin(a);
      html += `<g class="qz-token${p === s.turn ? ' turn' : ''}" style="transform:translate(${f(x)}px,${f(y)}px)" data-p="${p}">${tokenSvg(p, pl.slices)}</g>`;
    });
    // Keep the elements so moves glide (CSS transition on transform).
    const old = new Map([...this.tokensEl.querySelectorAll<SVGGElement>('.qz-token')].map((g) => [g.dataset.p, g]));
    if (old.size !== s.players.length) {
      this.tokensEl.innerHTML = html;
      return;
    }
    const tmp = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    tmp.innerHTML = html;
    tmp.querySelectorAll<SVGGElement>('.qz-token').forEach((g) => {
      const el = old.get(g.dataset.p)!;
      el.setAttribute('style', g.getAttribute('style')!);
      el.setAttribute('class', g.getAttribute('class')!);
      el.innerHTML = g.innerHTML;
    });
    // The player whose turn it is on top.
    const top = old.get(String(s.turn));
    if (top) this.tokensEl.appendChild(top);
  }

  private renderOptions() {
    const s = this.state;
    const show = s.phase === 'move' && !this.rolling;
    const mine = this.mine(s.turn);
    this.svg.querySelectorAll<SVGElement>('[data-n]').forEach((el) => {
      const on = show && Boolean(s.options[Number(el.dataset.n)]);
      el.classList.toggle('opt', on);
      el.classList.toggle('tap', on && mine);
    });
  }

  private renderPanel() {
    const s = this.state;
    const p = s.turn;
    const mine = this.mine(p);
    const who = this.name(p);
    let line = '';
    if (s.phase === 'roll') line = mine ? t('quiz.tapToRoll') : t('quiz.rolling', { who });
    else if (s.phase === 'move') line = mine ? t('quiz.pickSpace') : t('quiz.moving', { who });
    else if (s.phase === 'pick') line = mine ? t('quiz.pickCat') : t('quiz.picking', { who });
    else if (s.phase === 'fetch' || s.phase === 'ask') line = t('quiz.asking', { cat: catName(s.cat ?? 0) });
    else if (s.phase === 'reveal') line = s.q && s.chose === s.q.answer ? t('quiz.right') : t('quiz.wrong');
    else if (s.phase === 'over') line = t('quiz.wins', { who: s.winner !== null ? this.name(s.winner) : '' });
    if (this.rolling) line = t('quiz.rollingDie');
    const ready = sliceCount(s.players[p]) >= s.goal;
    const dieFace = s.roll ? DIE[s.roll - 1] : '🎲';
    const canRoll = mine && s.phase === 'roll' && !this.walking;
    const dieEl = this.panel.querySelector('.qz-die');
    // Leave the die alone mid-spin.
    if (this.rolling && dieEl) {
      this.panel.querySelector('.qz-line')!.innerHTML = line;
      return;
    }
    this.panel.innerHTML = `<div class="qz-who" style="--pc:${PLAYER_COLOURS[p]}"><span class="qz-dot"></span><b>${who}</b>${ready ? `<small>${t('quiz.headIn')}</small>` : ''}</div>
      <button type="button" class="qz-die${canRoll ? ' ready' : ''}"${canRoll ? '' : ' disabled'} aria-label="${t('quiz.roll')}">${dieFace}</button>
      <p class="qz-line">${line}</p>${this.idle && !this.guest && s.seats[p]?.kind === 'online' ? `<button type="button" class="qz-takeover">${t('quiz.takeOver', { who })}</button>` : ''}`;
  }

  private renderCard() {
    const s = this.state;
    const c = this.card;
    if (this.walking || this.rolling || !['pick', 'fetch', 'ask', 'reveal'].includes(s.phase)) {
      c.hidden = true;
      c.dataset.key = '';
      return;
    }
    const mine = this.mine(s.turn);
    // Only redraw when something changed, so the card's entrance plays once.
    const key = `${s.phase}:${s.q?.id ?? ''}:${s.chose}:${s.turn}:${mine}`;
    if (c.dataset.key === key && !c.hidden) return;
    const fresh = c.hidden || !c.dataset.key || c.dataset.key.split(':')[1] !== (s.q?.id ?? '') || s.phase === 'pick';
    c.dataset.key = key;
    c.hidden = false;
    c.classList.toggle('fresh', fresh);
    if (s.phase === 'pick') {
      c.style.setProperty('--cat', '#f4ead2');
      c.innerHTML = `<div class="qz-q"><h3>${t('quiz.middle')}</h3><p class="qz-text">${mine ? t('quiz.pickCat') : t('quiz.picking', { who: this.name(s.turn) })}</p>
        <div class="qz-cats">${Array.from({ length: CATS }, (_, k) => `<button type="button" data-cat="${k}" style="--cat:${CAT_COLOURS[k]}"${mine ? '' : ' disabled'}>${CAT_EMOJI[k]} ${catName(k)}</button>`).join('')}</div></div>`;
      return;
    }
    const cat = s.cat ?? 0;
    c.style.setProperty('--cat', CAT_COLOURS[cat]);
    const head = `<header><span>${CAT_EMOJI[cat]} ${catName(cat)}</span>${s.final ? `<b>${t('quiz.final')}</b>` : space(s.players[s.turn].pos).kind === 'big' && !s.players[s.turn].slices[cat] ? `<b>${t('quiz.forSlice')}</b>` : ''}</header>`;
    if (s.phase === 'fetch' || !s.q) {
      c.innerHTML = `<div class="qz-q">${head}<p class="qz-text qz-loading"><span class="lobby-dots"></span></p></div>`;
      return;
    }
    const q = s.q;
    const reveal = s.phase === 'reveal';
    const buttons = q.choices
      .map((choice, i) => {
        const cls = reveal ? (i === q.answer ? 'right' : i === s.chose ? 'wrong' : 'dim') : '';
        return `<button type="button" data-i="${i}" class="${cls}"${!reveal && mine ? '' : ' disabled'}>${esc(choice)}</button>`;
      })
      .join('');
    const who = mine ? '' : `<p class="qz-answering">${reveal ? '' : t('quiz.answering', { who: this.name(s.turn) })}</p>`;
    const after = reveal ? `<p class="qz-after ${s.chose === q.answer ? 'right' : 'wrong'}">${s.chose === q.answer ? (s.final ? t('quiz.winner') : s.won ? t('quiz.wonSlice', { cat: catName(cat) }) : t('quiz.right')) : t('quiz.wrongWas', { answer: esc(q.choices[q.answer]) })}</p>${q.why ? `<p class="qz-why">${esc(q.why)}</p>` : ''}` : '';
    c.innerHTML = `<div class="qz-q">${head}<p class="qz-text">${esc(q.text)}</p><div class="qz-choices">${buttons}</div>${who}${after}</div>`;
  }
}
