import { notifyTurn } from '../../ui/notify';
import { t } from '../../i18n';
import { type Card, randomSeed } from '../../core/cards';
import { type GameHooks, type HudStat, INTRO_MS, store } from '../../core/game';
import { GuestLobby, Lobby, esc } from '../../net/lobby';
import { type GuestRoom, HostRoom, type RoomMsg, type Seat as PlayerSeat } from '../../net/room';
import { TableGame } from '../../core/tableGame';
import { CardLayer, MOVE_MS, type Placement } from '../../ui/cardLayer';
import { haptic, sfx, unlockAudio } from '../../ui/feedback';
import { flash } from '../../ui/fx';
import { CardDrag, fanHand } from '../../ui/hand';
import { settings } from '../../ui/settings';
import { ADVISOR, LEVELS, chooseCard, choosePassCards, skillFor } from './ai';
import {
  type HeartsOptions,
  type HeartsState,
  type Play,
  type Seat,
  SEATS,
  choosePass,
  isQueenOfSpades,
  leaders,
  legalPlays,
  newGame,
  playCard,
  startHand,
  trickPoints,
  viewFrom,
  whyIllegal,
} from './rules';

export const PLAYERS = (
  [
    ['you', '🙂'],
    ['animal.fox', '🦊'],
    ['animal.owl', '🦉'],
    ['animal.bear', '🐻'],
  ] as const
).map(([key, emoji]) => ({
  emoji,
  /** In the current language. */
  get name() {
    return t(key);
  },
}));

/** Computer players by the animal they are (their seat when nobody's joined). */
const ANIMALS = ['', 'fox', 'owl', 'bear'];
/** The seats round the table in the lobby: a suit each. */
const PAWNS = ['♣', '♦', '♠', '♥'];

/** A guest's game in memory (its room code), so the start screen can offer to go back to it. */
let liveGuest: string | null = null;

const SAVE_KEY = 'ninnies.hearts.save.v1';
/** How far the back row of a two-row hand sits above the front row, in card heights. */
const BACK_ROW = 0.52;
/** How long the deal takes once it starts: 52 cards 18 ms apart, plus the last one's flight. */
const DEAL_MS = 51 * 18 + MOVE_MS;
const PASS_ARROW = { left: '←', right: '→', across: '↑', none: '' } as const;
const PASS_TO = { left: 1, right: 3, across: 2, none: 0 } as const;

interface Layout {
  W: number;
  H: number;
  cw: number;
  ch: number;
  /** Top of the hand's cards (the fan's middle); in portrait, of the front row. */
  handY: number;
  /** Portrait: two rows, ♣♦ behind and ♠♥ in front. */
  rows: 1 | 2;
  raise: number;
  opp: { x: number; y: number; dx: number; dy: number }[];
  oppScale: number;
  trick: { x: number; y: number }[];
  trickScale: number;
  pile: { x: number; y: number }[];
  badge: { x: number; y: number }[];
  center: { x: number; y: number };
}

const options = (): HeartsOptions => ({
  passing: settings.heartsPassing,
  target: settings.heartsShort ? 50 : 100,
  moonSubtracts: settings.heartsMoonSubtract,
});

export class HeartsGame extends TableGame<HeartsState> {
  readonly id = 'hearts' as const;
  readonly restartLabel = 'menu.restartGame' as const;

  private layer: CardLayer;
  private L!: Layout;
  private selected = new Set<number>();
  private raised: number | null = null;
  /** A finished trick held on the table for a moment before it is swept to the winner. */
  private sweeping: Play[] | null = null;
  private receivedUntil = 0;
  /** After passing: the player looks over the cards they got before play starts. */
  private review = false;
  /** Who leads has been shown for this hand. */
  private announced = false;
  private announcing = false;
  /** A card in an opponent's hand turned face up for a moment (the opening 2♣). */
  private showing: number | null = null;
  /** A jump-scare is on screen; play waits for it. */
  private scaring = false;
  private scareEl: HTMLElement | null = null;
  private scareCard: HTMLElement | null = null;

  private badges: HTMLElement[] = [];
  private passBar: HTMLElement;
  private passBtn: HTMLButtonElement;
  private passText: HTMLElement;
  private brokenEl: HTMLElement;
  /** Where a card dragged out of the hand is played: the middle of the table. */
  private trickZone: HTMLElement;
  private drag: CardDrag<Card, true>;
  private dialog: HTMLDialogElement;

  /** Hosting: the lobby before a game starts, and the room guests play in (none on this phone only). */
  private lobby: Lobby | null = null;
  private room: HostRoom | null = null;
  /** Guesting: the room, and the lobby shown until the host starts. */
  private guest: GuestRoom | null = null;
  private guestLobby: GuestLobby | null = null;
  /** A guest's pass or card is on its way to the host. */
  private sent = false;
  /** The last snapshot from the host, to skip repeats. */
  private lastRaw = '';
  /** Guesting: the hand whose scores have been shown. */
  private roundShown = -1;
  /** The score sheet is being put away without moving the game on (the host's moved on already). */
  private quietClose = false;

  constructor(root: HTMLElement, hooks: GameHooks) {
    super(root, hooks, SAVE_KEY);
    root.classList.add('hearts-root');
    this.layer = new CardLayer(root);
    for (const seat of SEATS) {
      const b = document.createElement('div');
      b.className = 'hearts-seat';
      b.dataset.seat = String(seat);
      // Totals live in the toolbar; badges only show what each player has taken this hand.
      b.innerHTML = `<span class="emo">${PLAYERS[seat].emoji}</span><small class="pts"></small>`;
      root.appendChild(b);
      this.badges.push(b);
    }
    this.brokenEl = this.el('hearts-broken', '<span class="heart">♥︎</span> <span class="label"></span>');

    this.passBar = this.el('hearts-pass', '<span class="pass-text"></span><button type="button" class="btn primary pass-btn" disabled>Pass</button>');
    this.passText = this.passBar.querySelector('.pass-text')!;
    this.passBtn = this.passBar.querySelector('.pass-btn')!;
    this.passBtn.addEventListener('click', () => this.confirmPass());

    this.dialog = document.createElement('dialog');
    this.dialog.className = 'sheet center hearts-round';
    document.body.appendChild(this.dialog);
    this.dialog.addEventListener('close', () => this.afterRound());

    this.trickZone = this.el('hearts-trick-zone', '');
    root.addEventListener('pointerdown', (e) => this.onDown(e));
    this.drag = new CardDrag<Card, true>(root, this.layer, {
      cardSize: () => this.L,
      targets: () => [{ el: this.trickZone, target: true }],
      tap: (card) => this.tapToPlay(card),
      drop: (card, onTable) => {
        if (onTable && this.myTurnNow()) return this.play(0, card);
        this.render(); // back into the hand
      },
    });
  }

  // ───────────────────────── controller ─────────────────────────

  static saved(): string | null {
    if (liveGuest) return t('lobby.guestStatus');
    const s = store.get<HeartsState>(SAVE_KEY);
    if (!s || s.phase === 'gameOver') return null;
    return t('hearts.saved', { n: s.handNo + 1, pts: s.scores[0] });
  }

  get active() {
    return Boolean(this.state) || Boolean(this.guest);
  }

  status() {
    if (this.guest) return t('lobby.guestStatus');
    const s = this.state;
    return t('hearts.status', { n: s.handNo + 1, scores: SEATS.map((i) => `${this.short(i)} ${s.scores[i]}`).join('  ') });
  }

  /**
   * A new game opens on who's playing: you and three computer players. People who join from
   * their own phones take a computer player's seat; with nobody joined, Start is today's game.
   */
  newGame(seed = randomSeed()) {
    this.leaveGuest();
    this.stopCascade();
    this.cancelAll();
    this.lobby?.close();
    this.closeRound();
    // Keep the room open between games, with the people in it.
    const keep = this.room;
    this.room = null;
    if (keep) keep.started = false;
    this.state = newGame(seed, options());
    this.resetHandUi();
    this.stack();
    this.hooks.event?.('start');
    const seats: PlayerSeat[] = keep?.seats ?? [
      { kind: 'me', name: '' },
      ...([1, 2, 3] as Seat[]).map((i): PlayerSeat => ({ kind: 'ai', name: '', style: ANIMALS[i], level: LEVELS.indexOf(skillFor(seed, i)) })),
    ];
    this.lobby = new Lobby(this.root, {
      game: 'hearts',
      title: t('hearts.lineup'),
      max: 4,
      fixed: true,
      phone: false,
      seats,
      room: keep,
      // A guest taken out: an animal not at the table yet sits down instead.
      newAi: (list) => ({ kind: 'ai', name: '', style: ANIMALS.find((a) => a && !list.some((x) => x.kind === 'ai' && x.style === a)) ?? 'fox', level: 1 }),
      aiText: (x) => this.aiText(x),
      pawn: (i) => this.pawn(i),
      tip: t('hearts.lineupTip'),
      onStart: (list, room) => this.start(list, room),
    });
  }

  private aiText(x: PlayerSeat) {
    const a = PLAYERS[Math.max(1, ANIMALS.indexOf(x.style ?? ''))];
    return { name: `${a.emoji} ${a.name}`, about: t('lobby.addAi') };
  }

  private pawn(i: number) {
    return `<span class="hearts-pawn${i % 2 ? ' red' : ''}">${PAWNS[i] ?? ''}</span>`;
  }

  /** Off we go: who sits where goes into the game, then the deal. */
  private start(seats: PlayerSeat[], room: HostRoom | null) {
    this.lobby = null;
    const s = this.state;
    s.players = seats.map((x) => ({ ...x }));
    if (room) {
      this.room = room;
      s.room = room.code;
      room.started = true;
      room.onAct = (p, a) => this.fromGuest(p, a);
    }
    this.save();
    this.emitHud();
    this.dealIn(0);
    this.after('next', DEAL_MS, () => this.step());
  }

  /** Tell the guests how things stand. */
  private publish() {
    if (!this.room) return;
    this.room.state = this.state;
    this.room.publish();
  }

  protected save() {
    if (this.guest) return;
    super.save();
    this.publish();
  }

  protected clearSave() {
    if (!this.guest) super.clearSave();
  }

  restart() {
    if (!this.guest) this.newGame(this.state.seed);
  }

  again() {
    if (!this.guest) this.newGame();
  }

  refresh() {
    if (!this.state) return;
    // Rule options apply from the next hand; the target applies to new games only.
    if (!this.guest) this.state.options = { ...options(), target: this.state.options.target };
    this.layer.setCourts(settings.courts);
    this.render(false);
  }

  undo() {
    /* Hearts has no undo. */
  }

  key(e: KeyboardEvent) {
    if (e.key === 'Enter' && this.state?.phase === 'pass' && this.selected.size === 3) {
      this.confirmPass();
      return true;
    }
    return false;
  }

  hint() {
    const s = this.state;
    if (!s || this.cascade || this.lobby || this.guestLobby) return;
    if (s.phase === 'pass') {
      if (s.passes[0] || this.sent) return;
      const pick = choosePassCards(s.hands[0], Math.random, ADVISOR);
      this.selected = new Set(pick.map((c) => c.id));
      this.render();
      pick.forEach((c) => flash(this.layer.els.get(c.id)!, 'hinted', 1600));
      this.hooks.hint?.({ from: this.handFraction(pick[0].id) }, 'move');
      this.updatePassBar();
      return;
    }
    if (s.phase !== 'play' || s.turn !== 0 || this.sweeping) {
      this.hooks.toast(t('hearts.waitTurn'));
      return;
    }
    const card = chooseCard(s, 0, Math.random, ADVISOR);
    this.raised = card.id;
    this.render();
    flash(this.layer.els.get(card.id)!, 'hinted', 1600);
    this.hooks.hint?.({ from: this.handFraction(card.id), to: 0.5 }, 'move');
  }

  // ───────────────────────── flow ─────────────────────────

  private speed() {
    return settings.heartsFast ? 280 : 620;
  }

  protected isFinished(s: HeartsState) {
    return s.phase === 'gameOver';
  }

  protected onResume() {
    this.resetHandUi();
    // Reopen the room under the same code: guests still on the page find their way back.
    const s = this.state;
    if (s.room && s.players?.some((x) => x.kind === 'online')) {
      this.room = new HostRoom('hearts', s.players as PlayerSeat[], 4, s.room);
      this.room.started = true;
      this.room.onAct = (p, a) => this.fromGuest(p, a);
      this.publish();
    }
  }

  /** Pausing mid-moment: finish it now so the game resumes cleanly from the state alone. */
  protected settle() {
    this.drag.cancel();
    this.review = false;
    this.announcing = false;
    this.showing = null;
    this.sweeping = null; // the rules already moved the trick to its winner
    this.sent = false; // a guest can send again (the host checks it's still to do)
    this.endScare();
  }

  /** Decide what happens next: wait for the player, let an opponent play, or finish the hand. */
  protected step() {
    this.cancel('next');
    const s = this.state;
    if (!s || this.paused || this.lobby || this.guestLobby || this.sweeping || this.cascade || this.review || this.announcing || this.scaring) return;
    if (s.phase === 'play' && !this.announced) {
      this.announceLeader();
      return;
    }
    this.updatePassBar();
    this.emitHud();
    this.nudge();
    const over = s.phase === 'handOver' || s.phase === 'gameOver';
    if (this.guest) {
      // The host plays everyone else; a guest only shows the scores once.
      if (over && this.roundShown !== s.handNo) this.after('next', 300, () => this.showRound());
    } else if (s.phase === 'pass') {
      this.aiPasses();
    } else if (s.phase === 'play' && this.isAi(s.turn)) {
      // Cards follow each other at the computer's own pace; a new trick waits for the guests to have seen the last swept.
      this.afterSynced('next', this.speed() * (0.8 + Math.random() * 0.5), s.trick.length ? null : this.room, () => {
        const seat = s.turn;
        if (this.state === s && this.isAi(seat)) this.play(seat, chooseCard(s, seat, Math.random, this.skill(seat)));
      });
    } else if (over) {
      this.after('next', 300, () => this.showRound());
    }
    this.render();
  }

  /** Played online and it's your pass or play: say so, if you're looking elsewhere. */
  private nudge() {
    const s = this.state;
    if (!this.room && !this.guest) return;
    const yours = s.phase === 'pass' ? !s.passes[0] : s.phase === 'play' && s.turn === 0;
    const key = `${s.seed}.${s.handNo}.${s.phase}.${s.trickNo}.${s.trick.length}`;
    if (!yours || key === this.nudged) return;
    this.nudged = key;
    notifyTurn(t('hearts.name'));
  }
  private nudged = '';

  /** Computer players choose what to pass (people choose their own). */
  private aiPasses() {
    const s = this.state;
    if (s.phase !== 'pass') return;
    for (const seat of [1, 2, 3] as Seat[]) if (this.isAi(seat) && !s.passes[seat]) choosePass(s, seat, choosePassCards(s.hands[seat], Math.random, this.skill(seat)));
  }

  private skill(seat: Seat) {
    const level = this.state.players?.[seat]?.level;
    return level !== undefined && LEVELS[level] ? LEVELS[level] : skillFor(this.state.seed, seat);
  }

  private play(seat: Seat, card: Card) {
    const s = this.state;
    if (this.guest) {
      // A guest's card goes to the host, who plays it; it stays lifted until it does.
      if (seat !== 0 || this.sent) return;
      this.raised = card.id;
      this.send({ play: card.id });
      return;
    }
    const before = [...s.trick, { seat, card }];
    const breaking = card.suit === 'H' && !s.heartsBroken;
    const winner = playCard(s, seat, card);
    if (breaking) this.heartsBroken();
    if (isQueenOfSpades(card)) this.queenScare(card);
    this.raised = null;
    if (seat === 0) {
      sfx.move(1, 0.12);
      haptic(8);
    } else {
      sfx.drop();
    }
    if (winner === null) {
      this.save();
      this.render();
      // A scare holds play until it's over (it calls step itself).
      if (!this.scaring) this.step();
      return;
    }
    // Leave the full trick on the table for a beat, then sweep it to the winner.
    this.save();
    this.sweeping = before;
    this.render();
    this.emitHud();
    const wait = this.speed() + 450 + (this.scaring ? 1500 : 0);
    this.after('sweep', wait, () => this.sweep(winner, before));
  }

  private sweep(winner: Seat, trick: Play[]) {
    this.sweeping = null;
    sfx.undo();
    const cards = trick.map((p) => p.card);
    const pts = trickPoints(cards);
    const hadQueen = cards.some(isQueenOfSpades);
    if (winner === 0 && pts) sfx.deflate();
    if (winner === 0) {
      if (hadQueen) this.hooks.event?.('stuck', 0.5);
      else if (pts) this.hooks.event?.('invalid', 0.5);
      else this.hooks.event?.('suit', 0.5);
    } else if (hadQueen) {
      this.hooks.event?.('complete', this.seatFraction(winner));
    }
    this.save();
    this.render();
    this.after('next', 380, () => this.step());
  }

  private confirmPass() {
    const s = this.state;
    if (s.phase !== 'pass' || this.selected.size !== 3 || s.passes[0] || this.sent) return;
    const mine = s.hands[0].filter((c) => this.selected.has(c.id));
    if (this.guest) return this.send({ pass: mine.map((c) => c.id) });
    this.aiPasses();
    choosePass(s, 0, mine);
    this.selected.clear();
    this.passed();
  }

  /**
   * A guest's pass or card, to the host. Until the host's answer shows it done, it's sent again
   * now and then (the line may have dropped it while reconnecting); the host ignores repeats.
   */
  private send(a: unknown, tries = 10) {
    this.sent = true;
    this.guest?.act(a);
    this.render();
    this.after('resend', 5000, () => {
      if (tries > 1) return this.send(a, tries - 1);
      this.sent = false;
      this.render();
    });
  }

  /** Someone passed: once everyone has, the cards change hands. */
  private passed() {
    this.save();
    if (this.state.phase === 'play') this.startReview();
    else this.render();
  }

  /** Hold a moment: the cards that arrived stay lifted so the player sees what they got. */
  private startReview() {
    this.review = true;
    sfx.deal(0);
    sfx.deal(0.08);
    sfx.deal(0.16);
    this.render();
    this.after('beat', 1800, () => this.endReview());
  }

  private endReview() {
    if (!this.review) return;
    this.cancel('beat');
    this.review = false;
    this.render();
    this.step();
  }

  /** A beat before the first trick: the 2♣ turns face up in the starting player's hand. */
  private announceLeader() {
    const s = this.state;
    this.announced = true;
    this.announcing = true;
    this.passBar.hidden = true;
    const two = s.hands[s.turn].find((c) => c.suit === 'C' && c.rank === 2);
    this.showing = two?.id ?? null;
    if (s.turn === 0) this.raised = this.showing;
    this.render();
    this.after('beat', 1000, () => this.endAnnounce());
  }

  private endAnnounce() {
    if (!this.announcing) return;
    this.cancel('beat');
    this.announcing = false;
    this.showing = null;
    this.step();
  }

  private heartsBroken() {
    sfx.heartsBreak();
    haptic([30, 30, 60]);
    flash(this.brokenEl, 'crack', 900);
  }

  /** The Queen of Spades: the table drains of colour and the queen shudders where she lies. */
  private queenScare(card: Card) {
    if (this.scaring) return;
    this.scaring = true;
    sfx.queenScare();
    // Impacts: two heavy hits with the timpani, then the long organ stab.
    haptic([40, 50, 40, 60, 160]);
    const dim = document.createElement('div');
    dim.className = 'queen-dim';
    this.root.appendChild(dim);
    this.scareEl = dim;
    this.scareCard = this.layer.els.get(card.id) ?? null;
    this.scareCard?.classList.add('queen-shake');
    this.after('scare', 1300, () => {
      this.endScare();
      this.step();
    });
  }

  private endScare() {
    this.scareEl?.remove();
    this.scareEl = null;
    this.scareCard?.classList.remove('queen-shake');
    this.scareCard = null;
    this.scaring = false;
  }

  private showRound() {
    const s = this.state;
    const last = s.history.at(-1)!;
    const moon = s.moon !== null ? `<p class="moon">🌙 ${s.moon === 0 ? `${PLAYERS[0].emoji} ${t('hearts.youShotMoon')}` : t('hearts.shotMoon', { who: esc(this.full(s.moon)) })}</p>` : '';
    if (this.guest) this.roundShown = s.handNo;
    const over = s.phase === 'gameOver';
    const best = leaders(s);
    const rows = SEATS.map(
      (i) => `<tr class="${best.includes(i) ? 'lead' : ''}"><td>${esc(this.full(i))}</td><td>${last[i] > 0 ? '+' : ''}${last[i]}</td><td><b>${s.scores[i]}</b></td></tr>`,
    ).join('');
    this.dialog.innerHTML = `<form method="dialog">
      <h2>${over ? t('hearts.finalScores') : t('hearts.handN', { n: s.handNo + 1 })}</h2>${moon}
      <table class="round-table"><thead><tr><th></th><th>${t('hearts.colHand')}</th><th>${t('hearts.colTotal')}</th></tr></thead><tbody>${rows}</tbody></table>
      <div class="actions"><button value="next" class="btn primary">${over ? t('hearts.seeResults') : t('hearts.nextHand')}</button></div>
    </form>`;
    if (s.moon === 0) this.hooks.event?.('win');
    else if (last[0] === 0) this.hooks.event?.('complete', 0.5);
    if (!this.dialog.open) this.dialog.showModal();
  }

  private afterRound() {
    const s = this.state;
    if (this.quietClose) {
      this.quietClose = false;
      return;
    }
    if (!s) return;
    if (s.phase === 'gameOver') return this.finish();
    // A guest's next hand comes from the host.
    if (s.phase !== 'handOver' || this.guest) return;
    startHand(s);
    this.resetHandUi();
    this.save();
    // Wait for the score sheet to finish closing: its view transition would hide the deal.
    this.dealIn(INTRO_MS);
    this.after('next', INTRO_MS + DEAL_MS, () => this.step());
  }

  private finish() {
    const s = this.state;
    const best = leaders(s);
    const youWon = best.includes(0);
    const result = {
      title: youWon ? t('win.won') : t('hearts.wins', { who: best.map((i) => this.full(i)).join(' & ') }),
      line: t('hearts.resultLine', { n: s.handNo + 1, target: s.options.target }),
      stats: SEATS.map((i) => ({ label: esc(this.short(i)), value: String(s.scores[i]) })),
      celebrate: youWon,
    };
    this.clearSave();
    if (youWon) {
      sfx.win();
      this.hooks.event?.('win');
      this.celebrate(() => this.hooks.finished(result));
    } else {
      sfx.invalid();
      this.hooks.event?.('stuck');
      this.hooks.finished(result);
    }
  }

  // ───────────────────────── who plays where ─────────────────────────

  private kind(seat: number) {
    return this.state?.players?.[seat]?.kind ?? (seat ? 'ai' : 'me');
  }

  private isAi(seat: number) {
    return this.kind(seat) === 'ai';
  }

  /** A computer player's animal (Fox, Owl, Bear). */
  private animal(seat: number) {
    return PLAYERS[Math.max(1, ANIMALS.indexOf(this.state?.players?.[seat]?.style ?? ANIMALS[seat]))];
  }

  /** In a few characters: you, a computer player's emoji, or a person's name. */
  private short(seat: number) {
    if (seat === 0) return PLAYERS[0].emoji;
    return this.isAi(seat) ? this.animal(seat).emoji : this.state.players?.[seat]?.name || t('lobby.host');
  }

  /** In full: "🙂 You", "🦊 Fox", or a person's name. */
  private full(seat: number) {
    if (seat === 0) return `${PLAYERS[0].emoji} ${PLAYERS[0].name}`;
    if (!this.isAi(seat)) return this.short(seat);
    const a = this.animal(seat);
    return `${a.emoji} ${a.name}`;
  }

  // ───────────────────────── joining someone else's game ─────────────────────────

  /** Play in someone else's room: show their lobby, then the game from your own seat. */
  join(room: GuestRoom, onLeave: () => void) {
    this.lobby?.close();
    this.lobby = null;
    this.room?.close();
    this.room = null;
    this.cancelAll();
    this.stopCascade();
    this.closeRound();
    this.leaveGuest();
    this.guest = room;
    liveGuest = room.code;
    this.state = undefined as unknown as HeartsState;
    this.resetHandUi();
    this.stack();
    this.passBar.hidden = true;
    this.hooks.hud({ stats: [], canUndo: false, hasUndo: false });
    this.showGuestLobby(onLeave);
    room.onRoom = (m) => this.fromHost(m, onLeave);
    room.onLine = (up) => !up && this.state && this.hooks.toast(t('lobby.reconnecting'));
  }

  private showGuestLobby(onLeave: () => void) {
    this.guestLobby = new GuestLobby(
      this.root,
      this.guest!,
      (i) => this.pawn(i),
      (x) => this.aiText(x),
      () => {
        this.leaveGuest();
        onLeave();
      },
    );
  }

  private leaveGuest() {
    liveGuest = null;
    this.guest?.close();
    this.guest = null;
    this.guestLobby?.close();
    this.guestLobby = null;
    this.sent = false;
    this.lastRaw = '';
    this.roundShown = -1;
  }

  /** A snapshot from the host: turned so your seat is at the bottom, then shown as it changed. */
  private fromHost(m: RoomMsg, onLeave: () => void) {
    this.showHost(m, onLeave);
    // Shown once the cards have landed and any trick's been swept.
    return this.whenIdle(() => Boolean(this.sweeping || this.scaring || this.pending('next') || this.pending('sweep')));
  }

  private showHost(m: RoomMsg, onLeave: () => void) {
    if (m.game !== 'hearts') return;
    if (!m.started || !m.state || m.you === null) {
      this.closeRound();
      if (!this.guestLobby) this.showGuestLobby(onLeave);
      this.guestLobby!.draw(m);
      return;
    }
    const raw = JSON.stringify(m.state);
    if (raw === this.lastRaw) return;
    this.lastRaw = raw;
    const view = viewFrom(m.state as HeartsState, m.you);
    const before = this.state;
    const fromLobby = Boolean(this.guestLobby);
    if (this.guestLobby) {
      this.guestLobby.close();
      this.guestLobby = null;
      this.hooks.event?.('start');
    }
    // What was sent has arrived once there's nothing left for this player to do.
    const waiting = view.phase === 'pass' ? !view.passes[0] : view.phase === 'play' && view.turn === 0;
    if (!waiting || before?.handNo !== view.handNo) {
      this.cancel('resend');
      this.sent = false;
    }

    if (!before || fromLobby || before.seed !== view.seed || before.handNo !== view.handNo) {
      // A new hand (or a first look at the table): deal it if it's just been dealt.
      this.cancelAll();
      this.endScare();
      this.closeRound();
      this.state = view;
      this.resetHandUi();
      this.roundShown = -1;
      this.emitHud();
      if (!view.trickNo && !view.trick.length && !this.paused) {
        this.dealIn(0);
        this.after('next', DEAL_MS, () => this.step());
      } else {
        this.render(false);
        this.step();
      }
      return;
    }

    if (this.sweeping) {
      this.cancel('sweep');
      this.sweeping = null;
    }
    const seen = new Set(before.trick.map((p) => p.card.id));
    const done = view.trickNo > before.trickNo;
    const plays = [...(done ? view.lastTrick : []), ...view.trick].filter((p) => !seen.has(p.card.id));
    const passDone = before.phase === 'pass' && view.phase !== 'pass';
    this.state = view;
    if (view.passes[0] || passDone) this.selected.clear();
    if (this.paused) return;
    if (passDone) this.startReview();
    if (!plays.length) {
      this.render();
      this.step();
      return;
    }
    // Cards played meanwhile: the moments before play are over.
    this.cancel('beat');
    this.review = false;
    this.announcing = false;
    this.showing = null;
    this.announced = true;
    this.raised = null;
    if (plays.some((p) => p.card.suit === 'H') && !before.heartsBroken) this.heartsBroken();
    const queen = plays.find((p) => isQueenOfSpades(p.card));
    if (queen) this.queenScare(queen.card);
    if (plays.some((p) => p.seat === 0)) {
      sfx.move(1, 0.12);
      haptic(8);
    } else sfx.drop();
    this.emitHud();
    if (!done) {
      this.render();
      if (!this.scaring) this.step();
      return;
    }
    // Leave the full trick on the table for a beat, then sweep it to the winner.
    this.sweeping = view.lastTrick;
    this.render();
    this.emitHud();
    const winner = view.lastWinner ?? 0;
    this.after('sweep', this.speed() + 450 + (this.scaring ? 1500 : 0), () => this.sweep(winner, view.lastTrick));
  }

  private closeRound() {
    if (!this.dialog.open) return;
    this.quietClose = true;
    this.dialog.close();
  }

  /** A guest's player passed or played: check it with the rules, then do it for their seat. */
  private fromGuest(p: number, a: unknown) {
    const s = this.state;
    if (!s || this.guest || this.lobby || this.paused || this.kind(p) !== 'online') return;
    const seat = p as Seat;
    const m = a as { pass?: unknown; play?: unknown } | null;
    if (Array.isArray(m?.pass)) {
      if (s.phase !== 'pass' || s.passes[seat]) return;
      const ids = new Set(m.pass.map(Number));
      const cards = s.hands[seat].filter((c) => ids.has(c.id));
      if (ids.size !== 3 || cards.length !== 3) return;
      this.aiPasses();
      choosePass(s, seat, cards);
      this.passed();
      return;
    }
    if (typeof m?.play === 'number') {
      // Still showing the last trick: play it once that's swept away.
      if (this.sweeping) return this.after(`guest${p}`, 250, () => this.fromGuest(p, a));
      const card = legalPlays(s, seat).find((c) => c.id === m.play);
      if (card) this.play(seat, card);
    }
  }

  /** All the cards face down in the middle of the table (before a deal). */
  private stack() {
    if (!this.L) this.relayout();
    if (!this.L) return;
    const { center, cw, ch } = this.L;
    const s = this.state;
    if (s) for (const c of [...s.hands.flat(), ...s.taken.flat(), ...s.trick.map((p) => p.card)]) this.layer.sync({ ...c, faceUp: false });
    for (const [id] of this.layer.els) {
      this.layer.place(id, { x: center.x - cw / 2, y: center.y - ch / 2, z: 10 + id, faceUp: false }, true);
      this.clearMarks(id);
    }
  }

  private resetHandUi() {
    this.cancel('beat');
    this.announcing = false;
    this.showing = null;
    this.selected.clear();
    this.raised = null;
    this.sweeping = null;
    this.review = false;
    // A restored game that's already under way doesn't need the "who leads" beat again.
    const s = this.state;
    this.announced = !!s && (s.trickNo > 0 || s.trick.length > 0);
  }

  protected emitHud() {
    const s = this.state;
    if (!s) return;
    const stats: HudStat[] = SEATS.map((i) => ({
      label: i === 0 ? t('you') : esc(this.short(i)),
      value: String(s.scores[i]),
      hot: s.phase === 'play' && s.turn === i && !this.sweeping,
    }));
    this.hooks.hud({ stats, canUndo: false, hasUndo: false });
  }

  // ───────────────────────── input ─────────────────────────

  private onDown(e: PointerEvent) {
    unlockAudio();
    const s = this.state;
    if (!s || this.cascade) return;
    const cardEl = (e.target as HTMLElement).closest<HTMLElement>('.card');
    const card = cardEl ? s.hands[0].find((c) => c.id === Number(cardEl.dataset.id)) : undefined;
    if (!card) {
      if (this.raised !== null) {
        this.raised = null;
        this.render();
      }
      return;
    }
    e.preventDefault();

    if (this.review) return this.endReview();
    if (this.announcing) this.endAnnounce();
    if (s.phase === 'pass') {
      if (s.passes[0] || this.sent) return;
      if (this.selected.has(card.id)) this.selected.delete(card.id);
      else if (this.selected.size < 3) this.selected.add(card.id);
      else {
        this.layer.wiggle([card.id]);
        haptic(12);
        return;
      }
      sfx.pick();
      haptic(5);
      this.updatePassBar();
      this.render();
      return;
    }

    if (s.phase !== 'play' || this.sweeping || this.drag.active) return;
    const why = whyIllegal(s, 0, card);
    if (why) {
      this.layer.wiggle([card.id]);
      sfx.invalid();
      haptic([15, 40, 15]);
      if (s.turn === 0) {
        this.hooks.toast(why);
        this.hooks.event?.('invalid', this.handFraction(card.id));
      }
      return;
    }
    // A tap or a drag onto the table; decided on move or release.
    this.drag.begin(e, card, card.id);
  }

  private myTurnNow() {
    const s = this.state;
    return s.phase === 'play' && s.turn === 0 && !this.sweeping && !this.paused && !this.sent;
  }

  /** First tap lifts the card, a second tap plays it (unless single tap is enough). */
  private tapToPlay(card: Card) {
    if (!this.myTurnNow()) return;
    if (this.raised === card.id || settings.heartsOneTap) {
      this.play(0, card);
    } else {
      this.raised = card.id;
      sfx.pick();
      haptic(5);
      this.render();
    }
  }

  private updatePassBar() {
    const s = this.state;
    if (this.announcing) return;
    if (this.review) {
      const from = SEATS.find((seat) => seat !== 0 && (seat + PASS_TO[s.passDir]) % 4 === 0) ?? 0;
      this.passBar.hidden = false;
      this.passBtn.hidden = true;
      this.passText.textContent = t('hearts.from', { who: this.short(from) });
      return;
    }
    const show = s.phase === 'pass' && !this.paused;
    this.passBar.hidden = !show;
    this.passBtn.hidden = false;
    if (!show) return;
    if (s.passes[0] || this.sent) {
      // Passed: waiting for the people still choosing.
      this.passBtn.hidden = true;
      this.passText.textContent = t('hearts.waitingPass');
      return;
    }
    const to = PASS_TO[s.passDir];
    const arrow = PASS_ARROW[s.passDir];
    this.passText.textContent = t(s.passDir === 'right' ? 'hearts.passToRight' : 'hearts.passTo', { arrow, who: this.short(to) });
    this.passBtn.disabled = this.selected.size !== 3;
    this.passBtn.textContent = this.selected.size === 3 ? t('hearts.pass') : `${this.selected.size}/3`;
  }

  // ───────────────────────── layout & render ─────────────────────────

  protected relayout() {
    const W = this.root.clientWidth;
    const H = this.root.clientHeight;
    if (!W || !H) return;
    const pad = 10;
    const portrait = H > W * 1.05;
    const cw = Math.round(
      portrait ? clamp(Math.min((W - pad * 2) / 4.3, H * 0.14), 54, 118) : clamp(Math.min(H * 0.21, (W - pad * 2) / 6), 50, 110),
    );
    const ch = Math.round(cw * 1.4);
    const raise = Math.round(ch * 0.24);
    // The fan's ends dip a little below its middle; keep them on screen.
    const rows = portrait ? 2 : 1;
    const handY = Math.round(H - pad - ch * 1.12);
    const handTop = handY - (rows === 2 ? ch * BACK_ROW : 0) - raise;

    const oppScale = portrait ? 0.42 : 0.4;
    const ow = cw * oppScale;
    const oh = ch * oppScale;
    const top = pad + oh + 34;
    const bottom = handTop - 8;
    const center = { x: W / 2, y: (top + bottom) / 2 };
    // Side fans (and their badges below) must fit between the north hand and the player's hand.
    const sideStep = Math.max(2, Math.min(oh * 0.16, (bottom - top - oh - 30) / 12));
    const sideLen = oh + 12 * sideStep;
    const sideY = Math.max(top - 10, center.y - (sideLen + 26) / 2);
    const northW = ow + 12 * ow * 0.3;
    const opp = [
      { x: 0, y: 0, dx: 0, dy: 0 },
      { x: pad, y: sideY, dx: 0, dy: sideStep },
      { x: W / 2 - northW / 2, y: pad, dx: ow * 0.3, dy: 0 },
      { x: W - pad - ow, y: sideY, dx: 0, dy: sideStep },
    ];
    const trickScale = Math.min(1, (bottom - top) / (ch * 1.75), (W - 2 * ow - 4 * pad) / (cw * 2.4));
    const tw = cw * trickScale;
    const th = ch * trickScale;
    const tx = center.x - tw / 2;
    const ty = center.y - th / 2;
    const trick = [
      { x: tx, y: ty + th * 0.32 },
      { x: tx - tw * 0.66, y: ty },
      { x: tx, y: ty - th * 0.32 },
      { x: tx + tw * 0.66, y: ty },
    ];
    const pile = [
      { x: W / 2 + cw * 0.9 + 80, y: handTop - oh * 0.8 },
      { x: pad + ow * 0.15, y: sideY + oh * 0.5 },
      { x: W / 2 - ow / 2, y: pad + oh * 0.2 },
      { x: W - pad - ow * 1.15, y: sideY + oh * 0.5 },
    ];
    const badge = [
      // The player's badge sits just above their hand, right of the bunny's spot.
      { x: W / 2 + cw * 0.9, y: handTop - 32 },
      { x: pad + ow / 2, y: sideY + sideLen + 4 },
      { x: W / 2 + northW / 2 + 8, y: pad + oh / 2 - 14 },
      { x: W - pad - ow / 2, y: sideY + sideLen + 4 },
    ];
    this.L = { W, H, cw, ch, handY, rows, raise, opp, oppScale, trick, trickScale, pile, badge, center };
    this.root.style.setProperty('--cw', `${cw}px`);
    this.root.style.setProperty('--ch', `${ch}px`);
    // The Hint Bunny (outside this layer) peeks over the top of the hand instead of covering it.
    this.root.parentElement?.style.setProperty('--bunny-lift', `${Math.round(H - handTop - raise * 0.6)}px`);
    // ...and sits clear of the side players' cards and badges.
    const sideBottom = (sideY + sideLen + 30) / H;
    this.hooks.occupied?.([
      { x0: 0, x1: (pad + ow + 6) / W, y: sideBottom },
      { x0: (W - pad - ow - 6) / W, x1: 1, y: sideBottom },
    ]);
    // Just above your hand, left of your badge: hearts being broken matters for your next lead.
    // Placed with right/top (its pop-up animation scales it, which would stretch a transform).
    Object.assign(this.brokenEl.style, { right: `${W - badge[0].x + 10}px`, top: `${badge[0].y - 1}px` });
    Object.assign(this.trickZone.style, {
      transform: `translate(${tx - tw * 0.75}px, ${ty - th * 0.4}px)`,
      width: `${tw * 2.5}px`,
      height: `${th * 1.8}px`,
    });
    this.passBar.style.setProperty('--pass-y', `${center.y}px`);
    this.badges.forEach((b, i) => {
      b.style.transform = `translate(${badge[i].x}px, ${badge[i].y}px)`;
      b.classList.toggle('side', i === 1 || i === 3);
    });
    if (this.state && !this.cascade) this.render(false);
  }

  /**
   * Where each card in the player's hand sits: fanned across the bottom, like Spite & Malice. In
   * portrait there's room for bigger cards in two fans, ♣♦ behind and ♠♥ in front: each row
   * alternates colour (same-colour suits side by side are easy to mix up), and the cards that
   * matter most in Hearts are in front.
   */
  private handSpots(hand: Card[]) {
    const { W, cw, ch, handY, rows } = this.L;
    const pad = 10;
    const back = hand.filter((c) => c.suit === 'C' || c.suit === 'D');
    const front = hand.filter((c) => c.suit === 'S' || c.suit === 'H');
    const lines = rows === 2 && back.length && front.length ? [back, front] : [hand];
    const spots = new Map<number, { x: number; y: number; rotate: number; z: number }>();
    lines.forEach((line, r) => {
      const y = lines.length === 2 && r === 0 ? handY - ch * BACK_ROW : handY;
      const fan = fanHand(line.length, { left: pad, width: W - pad * 2, y }, cw, ch);
      line.forEach((c, i) => spots.set(c.id, { ...fan[i], z: 600 + r * 40 + i }));
    });
    return spots;
  }

  protected render(animate = true) {
    const s = this.state;
    if (!s) return;
    if (!this.L) this.relayout();
    if (!this.L) return;
    // Behind the lobby: the deck waits in the middle.
    if (this.lobby) return this.stack();
    const L = this.L;
    const put = (card: Card, p: Placement) => {
      this.layer.sync({ ...card, faceUp: p.faceUp });
      this.layer.place(card.id, p, animate);
    };

    const myTurn = s.phase === 'play' && s.turn === 0 && !this.sweeping && !this.sent;
    // Cards chosen to pass stay lifted while the others choose theirs.
    const passing = new Set(s.phase === 'pass' ? (s.passes[0] ?? []).map((c) => c.id) : []);
    const legal = new Set(myTurn ? legalPlays(s, 0).map((c) => c.id) : []);
    const fresh = this.review || performance.now() < this.receivedUntil ? new Set(s.received) : new Set<number>();
    const spots = this.handSpots(s.hands[0]);
    for (const c of s.hands[0]) {
      const p = spots.get(c.id)!;
      const up = this.selected.has(c.id) || passing.has(c.id) || this.raised === c.id || (this.review && fresh.has(c.id));
      put(c, { x: p.x, y: p.y - (up ? L.raise : 0), z: p.z, faceUp: true, rotate: up ? 0 : p.rotate });
      const el = this.layer.els.get(c.id)!;
      el.classList.toggle('locked', myTurn && settings.dimLocked && !legal.has(c.id));
      el.classList.toggle('received', fresh.has(c.id));
      el.classList.toggle('picked', up);
    }

    for (const seat of [1, 2, 3] as Seat[]) {
      const o = L.opp[seat];
      s.hands[seat].forEach((c, i) => {
        const shown = c.id === this.showing;
        put(c, { x: o.x + i * o.dx, y: o.y + i * o.dy, z: shown ? 300 : 100 + i, faceUp: shown, scale: L.oppScale });
        this.clearMarks(c.id);
      });
    }

    const onTable = this.sweeping ?? s.trick;
    const showing = new Set(onTable.map((p) => p.card.id));
    onTable.forEach((p, i) => {
      const t = L.trick[p.seat];
      put(p.card, { x: t.x, y: t.y, z: 800 + i, faceUp: true, scale: L.trickScale });
      this.clearMarks(p.card.id);
    });

    SEATS.forEach((seat) => {
      const pl = L.pile[seat];
      s.taken[seat]
        .filter((c) => !showing.has(c.id))
        .forEach((c, i) => {
          put(c, { x: pl.x + (i % 4), y: pl.y - (i % 4), z: 40 + i, faceUp: false, scale: L.oppScale * 0.8 });
          this.clearMarks(c.id);
        });
    });

    // Seat badges: points taken this hand and whose turn.
    SEATS.forEach((seat) => {
      const b = this.badges[seat];
      const pts = trickPoints(s.taken[seat]);
      const q = s.taken[seat].some(isQueenOfSpades);
      const hearts = pts - (q ? 13 : 0);
      b.querySelector('.pts')!.textContent = [q ? 'Q♠' : '', hearts ? `♥${hearts}` : ''].filter(Boolean).join(' ');
      b.classList.toggle('clean', !pts);
      b.classList.toggle('turn', s.phase === 'play' && s.turn === seat && !this.sweeping && !this.review && !this.announcing);
      b.classList.toggle('you', seat === 0);
      const person = seat !== 0 && !this.isAi(seat);
      const emo = b.querySelector<HTMLElement>('.emo')!;
      emo.textContent = this.short(seat);
      emo.classList.toggle('name', person);
      // A name is wider than an emoji: keep a side player's badge on screen.
      if (seat === 1 || seat === 3) {
        const w = b.offsetWidth;
        const x = L.badge[seat].x;
        const shift = clamp(x - w / 2, 4, L.W - 4 - w) - (x - w / 2);
        b.style.translate = shift ? `calc(-50% + ${Math.round(shift)}px) 0` : '';
      }
    });
    this.brokenEl.classList.toggle('on', s.heartsBroken);
    this.brokenEl.querySelector('.label')!.textContent = t('hearts.broken');
    this.badges[0].dataset.you = t('you');
    this.updatePassBar();
  }

  private clearMarks(id: number) {
    this.layer.els.get(id)?.classList.remove('locked', 'received', 'picked');
  }

  /** New hand: cards fly out from the middle of the table to each seat, after `wait` ms. */
  private dealIn(wait = 0) {
    if (!this.L) this.relayout();
    if (!this.L) return;
    const { center, cw, ch } = this.L;
    const all = this.state.hands.flat();
    for (const c of all) {
      this.layer.sync({ ...c, faceUp: false });
      this.layer.place(c.id, { x: center.x - cw / 2, y: center.y - ch / 2, z: 10, faceUp: false }, false);
      this.clearMarks(c.id);
    }
    void this.root.offsetWidth;
    const order = new Map<number, number>();
    for (let i = 0; i < 13; i++) for (const seat of SEATS) order.set(this.state.hands[seat][i]?.id ?? -1, wait + (i * 4 + seat) * 18);
    const s = this.state;
    const spots = this.handSpots(s.hands[0]);
    const L = this.L;
    for (const seat of SEATS) {
      s.hands[seat].forEach((c, i) => {
        const delay = order.get(c.id) ?? 0;
        if (seat === 0) {
          const p = spots.get(c.id)!;
          this.layer.place(c.id, { x: p.x, y: p.y, z: p.z, faceUp: true, rotate: p.rotate, delay }, true);
        } else {
          const o = L.opp[seat];
          this.layer.place(c.id, { x: o.x + i * o.dx, y: o.y + i * o.dy, z: 100 + i, faceUp: false, scale: L.oppScale, delay }, true);
        }
      });
    }
    for (let i = 0; i < 52; i += 4) sfx.deal((wait + i * 18) / 1000);
  }

  protected cascadeCards() {
    const cards = [...this.state.hands.flat(), ...this.state.taken.flat(), ...this.state.trick.map((p) => p.card)];
    return cards.map((card) => {
      const p = this.layer.pos(card.id) ?? { x: this.L.center.x, y: this.L.center.y };
      return { card, x: p.x, y: p.y };
    });
  }

  protected cardSize() {
    return { cw: this.L.cw, ch: this.L.ch };
  }

  protected cascadeCourts() {
    return settings.courts;
  }

  private handFraction(id: number) {
    const p = this.layer.pos(id);
    return p ? (p.x + this.L.cw / 2) / this.L.W : 0.5;
  }

  private seatFraction(seat: Seat) {
    return (this.L.badge[seat].x + 20) / this.L.W;
  }

  private el(cls: string, html: string) {
    const e = document.createElement('div');
    e.className = cls;
    e.innerHTML = html;
    this.root.appendChild(e);
    return e;
  }
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

