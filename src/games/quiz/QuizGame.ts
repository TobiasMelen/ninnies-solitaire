import { type GameHooks, type HudStat, store } from '../../core/game';
import { TableGame } from '../../core/tableGame';
import { type Key, t } from '../../i18n';
import { GuestLobby, Lobby, esc } from '../../net/lobby';
import { type GuestRoom, HostRoom, type RoomMsg, type Seat, local } from '../../net/room';
import { haptic, sfx } from '../../ui/feedback';
import { settings } from '../../ui/settings';
import { AI_NAMES, aiAnswer, aiMove, aiPick } from './ai';
import { CAT_COLOURS, CAT_DEEP, CAT_LIGHT, FULL, boardSvg, centre, f, highlightSvg, icon, pieceIcon, pieceSvg, wedge } from './board';
import { deal, take, warm } from './questions';
import { CATS, HUB, type QuizState, answer, askFromDeck, move, newGame, next, pick, roll, sliceCount, space } from './rules';

const SAVE_KEY = 'ninnies.quiz.save.v2';
const SEATS_KEY = 'ninnies.quiz.seats.v1';
const MAX_PLAYERS = 6;
/** Questions dealt per category at the start, and the pile size that gets topped up. */
const DEAL = 8;
const LOW = 3;

const catName = (c: number) => t(`quiz.cat.${c}` as Key);

/** What a player can do, sent by guests to the host. */
type Act = { a: 'roll' } | { a: 'go'; to: number } | { a: 'pick'; cat: number } | { a: 'answer'; i: number };

/** A guest's game in memory, so the start screen can offer to go back to it. */
let liveGuest = false;
/** How long an online player can leave their turn before the host may hand it to the computer. */
const IDLE_MS = 45000;
const WALK_MS = 260;
const LETTERS = ['A', 'B', 'C', 'D'];

/** The pips on a die face, as SVG. */
function pips(v: number) {
  const P: Record<number, [number, number][]> = {
    1: [[0, 0]],
    2: [
      [-1, -1],
      [1, 1],
    ],
    3: [
      [-1, -1],
      [0, 0],
      [1, 1],
    ],
    4: [
      [-1, -1],
      [1, -1],
      [-1, 1],
      [1, 1],
    ],
    5: [
      [-1, -1],
      [1, -1],
      [0, 0],
      [-1, 1],
      [1, 1],
    ],
    6: [
      [-1, -1],
      [1, -1],
      [-1, 0],
      [1, 0],
      [-1, 1],
      [1, 1],
    ],
  };
  return `<svg viewBox="-20 -20 40 40" aria-hidden="true">${(P[v] ?? []).map(([x, y]) => `<circle cx="${x * 10}" cy="${y * 10}" r="3.8"/>`).join('')}</svg>`;
}

/** The die's six faces (value, and how it's turned out from the middle of the cube). */
const FACES: [number, string][] = [
  [1, 'rotateY(0deg)'],
  [6, 'rotateY(180deg)'],
  [3, 'rotateY(90deg)'],
  [4, 'rotateY(-90deg)'],
  [5, 'rotateX(90deg)'],
  [2, 'rotateX(-90deg)'],
];
/** How to turn the cube so a value faces you. */
const FACE_TURN: Record<number, [number, number]> = { 1: [0, 0], 6: [0, 180], 3: [0, -90], 4: [0, 90], 5: [-90, 0], 2: [90, 0] };
/** How long the die tumbles, and the wait after an answer before it's revealed (ms). */
const ROLL_MS = 1500;
const SUSPENSE_MS = 2500;

export class QuizGame extends TableGame<QuizState> {
  readonly id = 'quiz' as const;
  readonly restartLabel = 'menu.restartGame' as const;

  private stage: HTMLElement;
  private svg: SVGSVGElement;
  private optsEl: SVGGElement;
  private fxEl: SVGGElement;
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
  private walkSeen = -1;
  private walking = false;
  private rolling = false;
  /** Whose turn was last announced. */
  private announced = -1;
  /** Questions on their way, so only the latest is used. */
  private ticket = 0;
  private topping = new Set<number>();
  /** An online player has left their turn a long while. */
  private idle = false;
  /** Dealing the questions before the first turn. */
  private dealing = false;
  /** The camera: the middle of the view and its size, in board units, and where it's headed. */
  private cam = { x: 0, y: 0, s: FULL * 2 };
  private camTo = { x: 0, y: 0, s: FULL * 2 };
  private camRaf = 0;
  private camAt = 0;
  /** What the card shows (question id, or 'pick'), so it's built once per question. */
  private cardKey = '';
  /** The answer held back for a moment before it's shown: which question, and once it's out. */
  private suspenseFor = '';
  private revealedFor = '';
  /** How much the card is about to grow (for the camera and the bunny, while it does). */
  private cardGrow = 0;
  /** How the die is turned (degrees), so each roll carries on tumbling the same way. */
  private dieTurn = { x: 0, y: 0 };

  constructor(root: HTMLElement, hooks: GameHooks) {
    super(root, hooks, SAVE_KEY);
    root.classList.add('quiz-root');
    root.innerHTML = `<div class="qz-stage"><svg class="qz-svg" viewBox="${-FULL} ${-FULL} ${FULL * 2} ${FULL * 2}">${boardSvg()}<g class="qz-opts"></g><g class="qz-fx"></g><g class="qz-tokens"></g></svg><div class="qz-banner"></div></div>
      <div class="qz-panel"></div><div class="qz-card"><div class="qz-q"></div></div>`;
    this.stage = root.querySelector('.qz-stage')!;
    this.svg = root.querySelector('svg')!;
    this.optsEl = root.querySelector('.qz-opts')!;
    this.fxEl = root.querySelector('.qz-fx')!;
    this.tokensEl = root.querySelector('.qz-tokens')!;
    this.panel = root.querySelector('.qz-panel')!;
    this.card = root.querySelector('.qz-card')!;
    this.svg.addEventListener('click', (e) => {
      const n = (e.target as Element).closest<SVGElement>('[data-n]')?.dataset.n;
      if (n !== undefined) this.input({ a: 'go', to: Number(n) });
    });
    this.panel.innerHTML = `<span class="qz-medal"></span><div class="qz-turn"><b></b><small></small></div>
      <button type="button" class="qz-die" aria-label="${t('quiz.roll')}"><span class="qz-bounce"><span class="qz-cube">${FACES.map(([v, turn]) => `<i style="transform:${turn} translateZ(var(--half))">${pips(v)}</i>`).join('')}</span></span></button>
      <button type="button" class="qz-takeover" hidden></button>`;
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

  /** A game to continue: a hosted one saved here, or one joined (still in memory). */
  static saved(): string | null {
    if (liveGuest) return t('lobby.guestStatus');
    const s = store.get<QuizState>(SAVE_KEY);
    if (!s || s.phase === 'over') return null;
    return QuizGame.describe(s);
  }

  private static describe(s: QuizState) {
    const best = Math.max(...s.players.map(sliceCount));
    return t('quiz.saved', { n: s.players.length, best, goal: s.goal });
  }

  get active() {
    return Boolean(this.state) || Boolean(this.guest);
  }

  // ───────────────────────── who plays where ─────────────────────────

  private get seats(): Seat[] {
    return this.state?.seats ?? [];
  }

  /** Whether this phone plays seat p (for a guest, theirs; for the host, its own players). */
  private mine(p: number) {
    if (this.guest) return this.guest.last?.you === p;
    return local(this.seats[p]);
  }

  /** Players on this phone. */
  private here() {
    return this.guest ? 1 : this.seats.filter((x) => local(x)).length;
  }

  private name(p: number) {
    const s = this.seats[p];
    if (!s) return '';
    if (this.mine(p) && this.here() <= 1) return t('you');
    return esc(s.name);
  }

  // ───────────────────────── controller ─────────────────────────

  /** A new game opens on the lobby: who's playing, here, online, or the computer. */
  newGame() {
    this.leaveGuest();
    this.stopCascade();
    this.cancelAll();
    this.lobby?.close();
    // Keep the room open between games, with the people in it.
    const keep = this.room;
    this.room = null;
    if (keep) keep.started = false;
    const seats: Seat[] = keep?.seats ??
      store.get<Seat[]>(SEATS_KEY)?.filter((s) => s.kind !== 'online') ?? [
        { kind: 'me', name: '' },
        { kind: 'ai', name: AI_NAMES[0], level: 1 },
        { kind: 'ai', name: AI_NAMES[1], level: 1 },
      ];
    this.state = newGame(seats.length >= 2 ? seats : [seats[0], { kind: 'ai', name: AI_NAMES[0], level: 1 }], this.goal());
    this.fresh();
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
      pawn: (i) => pieceIcon(i),
      tip: t('quiz.lobbyTip'),
      onChange: (list) => {
        this.state = newGame(list, this.goal());
        this.fresh();
        this.render(false);
        this.emitHud();
      },
      onStart: (list, room) => void this.start(list, room),
    });
  }

  private goal() {
    return settings.quizShort ? 3 : CATS;
  }

  /** Forget what was shown of the last game. */
  private fresh() {
    this.shown = [];
    this.walkSeen = -1;
    this.walking = false;
    this.announced = -1;
    this.cardKey = '';
    this.suspenseFor = '';
    this.revealedFor = '';
    this.cardGrow = 0;
    this.card.classList.remove('open');
    this.fxEl.innerHTML = '';
  }

  private async start(seats: Seat[], room: HostRoom | null) {
    this.lobby = null;
    store.set(SEATS_KEY, seats);
    // Deal the questions first, so every one shows the moment it's asked.
    this.dealing = true;
    this.renderPanel();
    const deck = await deal(DEAL);
    this.dealing = false;
    this.state = newGame(seats, this.goal(), deck);
    this.fresh();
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
    if (!this.guest) this.newGame();
  }

  status() {
    if (this.guest) return t('lobby.guestStatus');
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
    this.fresh();
    s.deck ??= Array.from({ length: CATS }, () => []);
    // Reopen the room under the same code: guests still on the page find their way back.
    if (s.room && s.seats.some((x) => x.kind === 'online')) {
      this.room = new HostRoom('quiz', s.seats, MAX_PLAYERS, s.room);
      this.room.list(false);
      this.room.started = true;
      this.room.onAct = (p, a) => this.act(p, a as Act);
      this.room.state = s;
      this.room.publish();
    }
  }

  protected save() {
    if (!this.guest) super.save();
  }

  protected clearSave() {
    if (!this.guest) super.clearSave();
  }

  protected settle() {
    this.walking = false;
    this.rolling = false;
    this.revealedFor = this.suspenseFor;
    this.cardGrow = 0;
  }

  protected cascadeCards() {
    return [];
  }

  protected cardSize() {
    return { cw: 60, ch: 84 };
  }

  protected relayout() {
    if (!this.state) return;
    this.render(false);
    this.aim(true);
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
    liveGuest = true;
    this.state = undefined as unknown as QuizState;
    this.fresh();
    this.tokensEl.innerHTML = '';
    this.optsEl.innerHTML = '';
    this.showGuestLobby(onLeave);
    room.onRoom = (m) => this.fromHost(m, onLeave);
    room.onLine = (up) => !up && this.state && this.hooks.toast(t('lobby.reconnecting'));
  }

  private showGuestLobby(onLeave: () => void) {
    this.guestLobby = new GuestLobby(
      this.root,
      this.guest!,
      (i) => pieceIcon(i),
      (s) => ({ name: esc(s.name), about: t('quiz.aiAbout') }),
      () => {
        this.leaveGuest();
        onLeave();
      },
    );
  }

  private fromHost(m: RoomMsg, onLeave: () => void) {
    if (m.game !== 'quiz') return;
    if (!m.started || !m.state) {
      if (!this.guestLobby) {
        // Back in the lobby for the next game.
        this.state = undefined as unknown as QuizState;
        this.fresh();
        this.showGuestLobby(onLeave);
      }
      this.guestLobby!.draw(m);
      return;
    }
    if (this.guestLobby) {
      this.guestLobby.close();
      this.guestLobby = null;
      this.fresh();
      this.hooks.event?.('start');
    }
    const before = this.state;
    this.state = m.state as QuizState;
    this.react(before);
    if (!this.paused) this.step();
  }

  private leaveGuest() {
    liveGuest = false;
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
      if (a.a === 'answer') {
        this.card.querySelectorAll('button[data-i]').forEach((b) => b.toggleAttribute('disabled', true));
        this.card.querySelector(`button[data-i="${a.i}"]`)?.classList.add('chosen');
      }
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
    else if (a.a === 'go' && s.phase === 'move' && s.options[a.to]) {
      move(s, a.to);
      this.ask();
    } else if (a.a === 'pick' && s.phase === 'pick' && a.cat >= 0 && a.cat < CATS) {
      pick(s, a.cat);
      this.ask();
    } else if (a.a === 'answer' && s.phase === 'ask' && a.i >= 0 && a.i < 4) answer(s, a.i);
    else return;
    this.react(before);
    this.changed();
  }

  /** A question from the deck, straight away (fetched only if that pile ran out). */
  private ask() {
    const s = this.state;
    if (s.phase !== 'fetch' || s.cat === null) return;
    const cat = s.cat;
    askFromDeck(s);
    this.topUp(cat);
  }

  /** Keep each pile stocked, quietly, as it's used. */
  private topUp(cat: number) {
    const s = this.state;
    if (s.deck[cat].length >= LOW || this.topping.has(cat)) return;
    this.topping.add(cat);
    take(cat, DEAL).then((qs) => {
      this.topping.delete(cat);
      if (this.state !== s || !qs.length) return;
      const have = new Set(s.deck[cat].map((q) => q.id));
      s.deck[cat].push(...qs.filter((q) => !have.has(q.id)));
      this.save();
      if (this.room) {
        this.room.state = s;
        this.room.publish();
      }
      if (s.phase === 'fetch' && !this.paused) this.step();
    });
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

  /** Moments for what just changed (on every phone). */
  private react(before: QuizState | undefined) {
    const s = this.state;
    if (!before) return;
    if (s.roll && !before.roll) this.spinDie(s.roll);
  }

  /** The answer comes out after the wait: how it went, with a sound and (for a slice) a sparkle. */
  private revealed() {
    const s = this.state;
    if (!s.q) return;
    const right = s.chose === s.q.answer;
    if (right) sfx.complete();
    else sfx.sad();
    haptic(right ? 10 : 25);
    if (s.won) {
      this.hooks.event?.('complete', 0.5);
      this.sliceWon(s.turn, s.cat ?? 0);
    } else if (right && this.mine(s.turn)) this.hooks.event?.('suit', 0.5);
  }

  protected step() {
    const s = this.state;
    if (!s || this.paused) return;
    this.emitHud();
    this.render();
    if (this.guest) return;
    if (s.phase === 'over') return this.finish();
    // Let the token arrive first.
    if (this.walking || this.rolling) return this.after('step', WALK_MS, () => this.step());
    if (s.phase === 'fetch') return this.fetchQuestion();
    if (s.phase === 'reveal') {
      if (this.pending('next')) return;
      const ms = (s.q?.why ? 5000 : 3200) + (s.final || s.won ? 1200 : 0);
      return this.after('next', this.suspense() + (settings.quizFast ? ms * 0.6 : ms), () => {
        next(s);
        this.changed();
      });
    }
    const seat = s.seats[s.turn];
    this.idle = false;
    if (seat.kind === 'online') this.after('idle', IDLE_MS, () => ((this.idle = true), this.renderPanel()));
    else this.cancel('idle');
    if (seat.kind !== 'ai') return;
    const level = seat.level ?? 1;
    const p = s.turn;
    if (s.phase === 'roll') this.after('ai', 1600, () => this.act(p, { a: 'roll' }));
    if (s.phase === 'move') this.after('ai', 1900, () => this.act(p, { a: 'go', to: aiMove(s, level) }));
    if (s.phase === 'pick') this.after('ai', 1800, () => this.act(p, { a: 'pick', cat: aiPick() }));
    if (s.phase === 'ask' && s.q) {
      const q = s.q;
      this.after('ai', 3500 + Math.random() * 3000, () => this.act(p, { a: 'answer', i: aiAnswer(q, level) }));
    }
  }

  /** The pile ran out: fetch more and ask (or, with none to be had, on to the next player). */
  private fetchQuestion() {
    const s = this.state;
    const ticket = ++this.ticket;
    const cat = s.cat ?? 0;
    take(cat, DEAL).then((qs) => {
      if (ticket !== this.ticket || this.state !== s || s.phase !== 'fetch') return;
      s.deck[cat].push(...qs);
      if (!askFromDeck(s)) {
        this.hooks.toast(t('quiz.offline'));
        next(s);
      }
      this.changed();
    });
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

  private finish() {
    const s = this.state;
    const w = s.winner ?? 0;
    this.clearSave();
    const youWon = this.mine(w);
    if (youWon) sfx.win();
    this.hooks.event?.(youWon ? 'win' : 'stuck');
    this.confetti();
    this.after('result', 3000, () =>
      this.hooks.finished({
        title: youWon && this.here() <= 1 ? t('win.won') : t('quiz.wins', { who: this.name(w) }),
        line: t('quiz.resultLine', { n: s.asked }),
        stats: s.seats.map((_, p) => ({ label: this.name(p), value: `${s.right[p]} ✓` })),
        celebrate: false,
        again: this.guest ? undefined : t('quiz.again'),
      }),
    );
  }

  // ───────────────────────── the camera ─────────────────────────

  /** Point the camera at what's happening: the whole wheel, where you can go, or your token. */
  private aim(now = false) {
    const s = this.state;
    if (!s) return;
    const me = s.players[s.turn];
    const at = centre(this.shown[s.turn] ?? me?.pos ?? HUB);
    let view = { x: 0, y: 0, s: FULL * 2 };
    if (this.walking) view = { x: at[0], y: at[1], s: 150 };
    else if (s.phase === 'move' && !this.rolling) {
      const pts = [at, ...Object.keys(s.options).map((n) => centre(Number(n)))];
      const xs = pts.map((p) => p[0]);
      const ys = pts.map((p) => p[1]);
      const size = Math.max(130, Math.max(...xs) - Math.min(...xs) + 44, Math.max(...ys) - Math.min(...ys) + 44);
      view = { x: (Math.max(...xs) + Math.min(...xs)) / 2, y: (Math.max(...ys) + Math.min(...ys)) / 2, s: size };
    } else if (['pick', 'fetch', 'ask', 'reveal'].includes(s.phase) && this.card.classList.contains('open')) {
      view = { x: at[0], y: at[1], s: 120 };
      // Keep the token in the part of the table the card leaves uncovered.
      const st = this.stage.getBoundingClientRect();
      const cr = this.card.querySelector('.qz-q')!.getBoundingClientRect();
      const scale = Math.min(st.width, st.height) / view.s;
      if (scale > 0 && cr.height) {
        const wide = cr.left > st.left + st.width * 0.3;
        const free = wide ? { x: (st.left + cr.left) / 2, y: st.top + st.height / 2 } : { x: st.left + st.width / 2, y: (st.top + cr.top - this.cardGrow) / 2 };
        view.x -= (free.x - (st.left + st.width / 2)) / scale;
        view.y -= (free.y - (st.top + st.height / 2)) / scale;
      }
    }
    // Don't wander off the table.
    const lim = Math.max(0, FULL - view.s / 2 + 30);
    view.x = Math.max(-lim, Math.min(lim, view.x));
    view.y = Math.max(-lim, Math.min(lim, view.y));
    this.camTo = view;
    if (now || matchMedia('(prefers-reduced-motion: reduce)').matches) {
      this.cam = { ...view };
      this.setView();
      return;
    }
    if (!this.camRaf) {
      this.camAt = performance.now();
      this.camRaf = requestAnimationFrame((ms) => this.glide(ms));
    }
  }

  private glide(now: number) {
    const dt = Math.min(64, now - this.camAt);
    this.camAt = now;
    const k = 1 - Math.exp(-dt / 420);
    const c = this.cam;
    const to = this.camTo;
    c.x += (to.x - c.x) * k;
    c.y += (to.y - c.y) * k;
    c.s += (to.s - c.s) * k;
    this.setView();
    if (Math.abs(to.x - c.x) + Math.abs(to.y - c.y) + Math.abs(to.s - c.s) > 0.05) this.camRaf = requestAnimationFrame((ms) => this.glide(ms));
    else this.camRaf = 0;
  }

  private setView() {
    const c = this.cam;
    this.svg.setAttribute('viewBox', `${f(c.x - c.s / 2)} ${f(c.y - c.s / 2)} ${f(c.s)} ${f(c.s)}`);
  }

  // ───────────────────────── moments ─────────────────────────

  /** Roll the die: it tumbles over a few times and lands with `value` facing up. */
  private spinDie(value: number) {
    const cube = this.panel.querySelector<HTMLElement>('.qz-cube')!;
    const bounce = this.panel.querySelector<HTMLElement>('.qz-bounce')!;
    const [bx, by] = FACE_TURN[value];
    // On to the next turn that shows the value, after at least a couple of whole turns.
    const onTo = (from: number, base: number, turns: number) => base + 360 * Math.ceil((from + 360 * turns - base) / 360);
    this.dieTurn = { x: onTo(this.dieTurn.x, bx, 2), y: onTo(this.dieTurn.y, by, 1) };
    this.rolling = true;
    sfx.shuffle();
    cube.style.transform = `rotateX(${this.dieTurn.x}deg) rotateY(${this.dieTurn.y}deg)`;
    bounce.classList.remove('rolling');
    void bounce.offsetWidth;
    bounce.classList.add('rolling');
    this.panel.querySelector('.qz-die')!.classList.remove('ready');
    this.after('die', ROLL_MS, () => {
      this.rolling = false;
      sfx.drop();
      haptic(8);
      this.render();
    });
  }

  /** How long an answer is held back. */
  private suspense() {
    return settings.quizFast ? SUSPENSE_MS * 0.6 : SUSPENSE_MS;
  }

  /** A slice won: it glows into the token with a burst of sparks. */
  private sliceWon(p: number, cat: number) {
    const at = centre(this.state.players[p].pos);
    let sparks = '';
    for (let k = 0; k < 8; k++) {
      const a = (k / 8) * Math.PI * 2;
      const r = 9 + Math.random() * 6;
      sparks += `<circle class="qz-spark" r="${(0.6 + Math.random() * 0.6).toFixed(2)}" fill="${k % 2 ? CAT_LIGHT[cat] : '#fbe7a6'}" style="--dx:${f(Math.cos(a) * r)}px;--dy:${f(Math.sin(a) * r)}px;--d:${Math.round(Math.random() * 120)}ms"/>`;
    }
    const g = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    g.setAttribute('transform', `translate(${f(at[0])} ${f(at[1])})`);
    g.innerHTML = `<g class="qz-slice-fly">${wedge(4.3, cat, `url(#qz-d${cat})`, 'stroke="#fbe7a6" stroke-width=".4"')}</g>${sparks}`;
    this.fxEl.appendChild(g);
    window.setTimeout(() => g.remove(), 1800);
  }

  /** The winner's confetti, in the six colours. */
  private confetti() {
    const el = document.createElement('div');
    el.className = 'qz-confetti';
    const colours = [...CAT_COLOURS, '#fbe7a6'];
    el.innerHTML = Array.from({ length: 70 }, (_, i) => {
      const c = colours[i % colours.length];
      return `<i style="--x:${(Math.random() * 100).toFixed(1)}%;--r:${Math.round(Math.random() * 720 - 360)}deg;--d:${Math.round(Math.random() * 900)}ms;--t:${(2.2 + Math.random() * 1.6).toFixed(2)}s;background:${c}"></i>`;
    }).join('');
    this.stage.appendChild(el);
    window.setTimeout(() => el.remove(), 5000);
  }

  /** A word across the table for a moment: whose turn it is. */
  private banner(text: string, colour: number) {
    const el = this.root.querySelector<HTMLElement>('.qz-banner')!;
    el.innerHTML = `<span>${pieceIcon(colour, this.state.players[colour]?.slices)}<b>${text}</b></span>`;
    el.classList.remove('show');
    void el.offsetWidth;
    el.classList.add('show');
  }

  // ───────────────────────── showing it ─────────────────────────

  protected emitHud() {
    const s = this.state;
    if (!s) return this.hooks.hud({ stats: [], canUndo: false, hasUndo: false });
    const stats: HudStat[] = s.seats.map((_, p) => ({
      label: this.name(p),
      value: `${sliceCount(s.players[p])}/${s.goal}`,
      top: `<svg viewBox="-6 -6 12 12" class="qz-pie">${s.players[p].slices.map((on, c) => wedge(5.5, c, on ? CAT_COLOURS[c] : 'rgba(255,255,255,0.16)')).join('')}</svg>`,
      hot: p === s.turn && s.phase !== 'over',
    }));
    this.hooks.hud({ stats, canUndo: false, hasUndo: false });
  }

  protected render(animate = true) {
    const s = this.state;
    if (!s) return;
    this.renderTokens(animate);
    this.renderOptions();
    this.renderPanel();
    this.renderCard();
    this.liftBunny();
    this.aim(!animate);
    // A new turn: say whose.
    // The phone passing between players on it: say whose turn it is.
    if (s.phase === 'roll' && s.turn !== this.announced && !this.walking && !this.lobby) {
      this.announced = s.turn;
      if (this.here() > 1 && this.mine(s.turn)) this.banner(t('lobby.turnOf', { name: this.name(s.turn) }), s.turn);
    }
  }

  /** Seat the Hint Bunny on top of the panel when it runs along the bottom (not beside the wheel). */
  private liftBunny() {
    const host = this.root.parentElement?.style;
    // Above the question card while it's up (its place, not where it is mid-slide).
    const q = this.card.querySelector<HTMLElement>('.qz-q')!;
    const top = this.card.classList.contains('open') && this.card.offsetLeft < this.root.clientWidth / 3 ? this.card.offsetTop + q.offsetTop - this.cardGrow : this.panel.offsetTop;
    const below = this.root.clientHeight - top + (top === this.panel.offsetTop ? -6 : 4);
    if (this.panel.offsetLeft > this.root.clientWidth / 2 || !this.state) host?.removeProperty('--bunny-lift');
    else host?.setProperty('--bunny-lift', `${Math.round(below)}px`);
  }

  private renderTokens(animate: boolean) {
    const s = this.state;
    // Start from where everyone is (a new game, or a jump without animation), but never under a walk.
    if (this.shown.length !== s.players.length || (!animate && !this.walking)) {
      this.shown = s.players.map((p) => p.pos);
      this.walkSeen = s.walkId;
    }
    // A new walk: hop the token along it, a space at a time.
    if (s.walkId !== this.walkSeen && s.walk.length) {
      this.walkSeen = s.walkId;
      const who = s.turn;
      const path = [...s.walk];
      this.walking = true;
      const stepOn = () => {
        const at = path.shift();
        if (at === undefined) {
          this.walking = false;
          sfx.drop();
          haptic(6);
          this.render();
          return;
        }
        this.shown[who] = at;
        sfx.move(1, 0.08);
        this.drawTokens(who);
        this.aim();
        this.after('walk', WALK_MS, stepOn);
      };
      stepOn();
      return;
    }
    if (!this.walking) this.shown = s.players.map((p) => p.pos);
    this.drawTokens();
  }

  private drawTokens(hopper = -1) {
    const s = this.state;
    // Players sharing a space sit around its middle.
    const at = new Map<number, number[]>();
    this.shown.forEach((n, p) => at.set(n, [...(at.get(n) ?? []), p]));
    let els = [...this.tokensEl.querySelectorAll<SVGGElement>('.qz-token')];
    if (els.length !== s.players.length) {
      this.tokensEl.innerHTML = s.players.map((_, p) => `<g class="qz-token" data-p="${p}"><g class="qz-hop"></g></g>`).join('');
      els = [...this.tokensEl.querySelectorAll<SVGGElement>('.qz-token')];
    }
    s.players.forEach((pl, p) => {
      // Each player has their own spot round a shared space (always in the middle), so pieces
      // don't shuffle about as others come and go.
      const here = at.get(this.shown[p])!;
      const [cx, cy] = centre(this.shown[p]);
      const spread = this.shown[p] === HUB ? 8 : here.length > 1 ? 4.6 : 0;
      const a = (p / s.players.length) * Math.PI * 2 - Math.PI / 2;
      const el = els[p];
      el.style.transform = `translate(${f(cx + spread * Math.cos(a))}px,${f(cy + spread * Math.sin(a))}px)`;
      el.classList.toggle('turn', p === s.turn && s.phase !== 'over');
      const key = pl.slices.map(Number).join('');
      const hop = el.firstElementChild as SVGGElement;
      if (hop.dataset.key !== key) {
        hop.dataset.key = key;
        hop.innerHTML = pieceSvg(p, pl.slices);
      }
      if (p === hopper) {
        hop.classList.remove('hopping');
        void hop.getBoundingClientRect();
        hop.classList.add('hopping');
      }
    });
  }

  private renderOptions() {
    const s = this.state;
    const show = s.phase === 'move' && !this.rolling && !this.walking;
    const key = show ? `${s.walkId}:${Object.keys(s.options).join(',')}:${this.mine(s.turn)}` : '';
    if (this.optsEl.dataset.key === key) return;
    this.optsEl.dataset.key = key;
    this.optsEl.classList.toggle('tap', show && this.mine(s.turn));
    this.optsEl.innerHTML = show ? Object.keys(s.options).map((n) => highlightSvg(Number(n))).join('') : '';
  }

  /** The panel is built once (so the die can tumble); each render updates its words and state. */
  private renderPanel() {
    const s = this.state;
    const P = this.panel;
    const medal = P.querySelector<HTMLElement>('.qz-medal')!;
    const name = P.querySelector<HTMLElement>('.qz-turn b')!;
    const line = P.querySelector<HTMLElement>('.qz-turn small')!;
    const die = P.querySelector<HTMLButtonElement>('.qz-die')!;
    const takeover = P.querySelector<HTMLButtonElement>('.qz-takeover')!;
    P.classList.toggle('dealing', this.dealing);
    if (this.dealing || !s) {
      medal.innerHTML = '';
      name.textContent = this.dealing ? t('quiz.dealing') : '';
      line.innerHTML = this.dealing ? '<span class="lobby-dots"></span>' : '';
      die.disabled = true;
      die.classList.remove('ready');
      takeover.hidden = true;
      return;
    }
    const p = s.turn;
    const mine = this.mine(p);
    const who = this.name(p);
    let words = '';
    if (this.rolling) words = t('quiz.rollingDie');
    else if (s.phase === 'roll') words = mine ? t('quiz.tapToRoll') : t('quiz.rolling', { who });
    else if (s.phase === 'move') words = mine ? t('quiz.pickSpace') : t('quiz.moving', { who });
    else if (s.phase === 'pick') words = mine ? t('quiz.pickCat') : t('quiz.picking', { who });
    else if (s.phase === 'fetch' || s.phase === 'ask') words = t('quiz.asking', { cat: catName(s.cat ?? 0) });
    else if (s.phase === 'reveal') words = this.revealedFor !== s.q?.id ? t('quiz.waitForIt') : s.q && s.chose === s.q.answer ? t('quiz.right') : t('quiz.wrong');
    else if (s.phase === 'over') words = t('quiz.wins', { who: s.winner !== null ? this.name(s.winner) : '' });
    const key = `${p}:${s.players[p].slices.map(Number).join('')}`;
    if (medal.dataset.key !== key) {
      medal.dataset.key = key;
      medal.innerHTML = pieceIcon(p, s.players[p].slices);
    }
    const ready = sliceCount(s.players[p]) >= s.goal && s.phase !== 'over';
    name.innerHTML = `${who}${ready ? ` <em>${t('quiz.headIn')}</em>` : ''}`;
    line.innerHTML = words;
    const canRoll = mine && s.phase === 'roll' && !this.walking && !this.rolling;
    die.disabled = !canRoll;
    die.classList.toggle('ready', canRoll);
    const idle = this.idle && !this.guest && s.seats[p]?.kind === 'online';
    takeover.hidden = !idle;
    if (idle) takeover.innerHTML = t('quiz.takeOver', { who });
  }

  private renderCard() {
    const s = this.state;
    const c = this.card;
    const q = c.querySelector<HTMLElement>('.qz-q')!;
    const open = !this.walking && !this.rolling && ['pick', 'fetch', 'ask', 'reveal'].includes(s.phase);
    if (!open) {
      if (c.classList.contains('open')) {
        c.classList.remove('open');
        this.cardKey = '';
      }
      return;
    }
    const mine = this.mine(s.turn);
    const cat = s.cat ?? 0;
    const key = s.phase === 'pick' ? `pick:${s.turn}` : s.q ? s.q.id : 'fetch';
    if (key !== this.cardKey) {
      this.cardKey = key;
      if (s.phase === 'pick') {
        q.style.setProperty('--cat', '#c99a3c');
        q.style.setProperty('--cat-deep', '#6b4a14');
        q.innerHTML = `<header><span>${t('quiz.middle')}</span></header>
          <p class="qz-text">${mine ? t('quiz.pickCat') : t('quiz.picking', { who: this.name(s.turn) })}</p>
          <div class="qz-cats">${Array.from({ length: CATS }, (_, k) => `<button type="button" data-cat="${k}" style="--cat:${CAT_COLOURS[k]};--cat-deep:${CAT_DEEP[k]}"${mine ? '' : ' disabled'}><span class="qz-emblem"><svg viewBox="-6 -6 12 12">${icon(k)}</svg></span>${catName(k)}</button>`).join('')}</div>`;
      } else {
        q.style.setProperty('--cat', CAT_COLOURS[cat]);
        q.style.setProperty('--cat-deep', CAT_DEEP[cat]);
        const badge = s.final ? t('quiz.final') : space(s.players[s.turn].pos).kind === 'big' && !s.players[s.turn].slices[cat] ? t('quiz.forSlice') : '';
        const head = `<header><span class="qz-emblem"><svg viewBox="-6 -6 12 12">${icon(cat)}</svg></span><span>${catName(cat)}</span>${badge ? `<b>${badge}</b>` : ''}</header>`;
        q.innerHTML = s.q
          ? `${head}<p class="qz-text">${esc(s.q.text)}</p>
            <div class="qz-choices">${s.q.choices.map((choice, i) => `<button type="button" data-i="${i}"><i>${LETTERS[i]}</i><span>${esc(choice)}</span></button>`).join('')}</div>
            <p class="qz-answering"></p><div class="qz-after"></div>`
          : `${head}<p class="qz-text qz-loading"><span class="lobby-dots"></span></p>`;
      }
    }
    // What changes within a question: who may answer, the wait once they have, then how it went.
    if (s.q && s.phase !== 'pick') {
      const reveal = s.phase === 'reveal';
      if (reveal && this.suspenseFor !== s.q.id) this.holdBack();
      const out = reveal && this.revealedFor === s.q.id;
      const waiting = reveal && !out;
      q.classList.toggle('waiting', waiting);
      q.querySelectorAll<HTMLButtonElement>('button[data-i]').forEach((b) => {
        const i = Number(b.dataset.i);
        b.disabled = reveal || !mine;
        b.classList.toggle('locked', waiting && i === s.chose);
        b.classList.toggle('right', out && i === s.q!.answer);
        b.classList.toggle('wrong', out && i === s.chose && i !== s.q!.answer);
        b.classList.toggle('dim', out && i !== s.q!.answer && i !== s.chose);
      });
      const answering = q.querySelector<HTMLElement>('.qz-answering');
      if (answering) answering.innerHTML = waiting ? (mine && this.here() <= 1 ? t('quiz.lockedIn') : t('quiz.lockedInWho', { who: this.name(s.turn) })) : !mine && !reveal ? t('quiz.answering', { who: this.name(s.turn) }) : '';
      q.querySelector('.qz-after')?.classList.toggle('shown', out);
    }
    if (!c.classList.contains('open')) {
      c.classList.add('open');
      this.liftBunny();
      // The camera moves once the card's in place.
      window.setTimeout(() => this.aim(), 120);
    }
  }

  /**
   * An answer's in: hold it back a moment. The card quietly makes room for what comes after (so
   * nothing jumps when it's out), a few soft ticks, then the answer.
   */
  private holdBack() {
    const s = this.state;
    const q = s.q!;
    const id = q.id;
    this.suspenseFor = id;
    const after = this.card.querySelector<HTMLElement>('.qz-after');
    if (after) {
      const right = s.chose === q.answer;
      const cat = s.cat ?? 0;
      after.innerHTML = `<p class="${right ? 'right' : 'wrong'}">${right ? (s.final ? t('quiz.winner') : s.won ? t('quiz.wonSlice', { cat: catName(cat) }) : t('quiz.right')) : t('quiz.wrongWas', { answer: esc(q.choices[q.answer]) })}</p>${q.why ? `<p class="qz-why">${esc(q.why)}</p>` : ''}`;
      after.style.height = '0px';
      const h = after.scrollHeight;
      void after.offsetHeight;
      after.style.height = `${h}px`;
      // Room for it, as far as the card can grow.
      const qEl = this.card.querySelector<HTMLElement>('.qz-q')!;
      this.cardGrow = Math.max(0, Math.min(h, qEl.offsetTop + this.card.offsetTop - 12));
      this.aim();
      this.liftBunny();
    }
    const ms = this.suspense();
    for (let k = 1; k * 600 < ms; k++) this.after(`tick${k}`, k * 600, () => sfx.ui(false));
    this.after('suspense', ms, () => {
      if (this.state?.q?.id !== id) return;
      this.revealedFor = id;
      this.cardGrow = 0;
      this.revealed();
      this.render();
    });
  }
}
