import { randomSeed } from '../../core/cards';
import { type GameHooks, type HudStat, store } from '../../core/game';
import { TableGame } from '../../core/tableGame';
import { type Key, t } from '../../i18n';
import { GuestLobby, Lobby } from '../../net/lobby';
import { notifyTurn } from '../../ui/notify';
import { type GuestRoom, HostRoom, type RoomMsg, type Seat as PlayerSeat, local } from '../../net/room';
import { haptic, sfx, unlockAudio } from '../../ui/feedback';
import { settings, updateSettings } from '../../ui/settings';
import { ADVISOR, LEVELS, STYLES, type Seat, type Style, seatOf, skillOf, styleOf } from './ai';
import { think } from './think';
import { KIND } from './tiles';
import { PLAYER_COLOURS, followerSvg, paintTile, spotOf, tileSvg, turnedSpot } from './render';
import { type LandscaperState, type Move, type Part, analyse, followerSpots, leaders, owners, newGame, placements, play } from './rules';

/** The tile in hand on the board: where, which way, and whether it's an opponent's (hover). */
interface Lift {
  k: string;
  x: number;
  y: number;
  r: number;
  hover: boolean;
  placed: boolean;
}

/** Degrees to show turn `r` at, going on clockwise from `deg` (so 270° → 360°, not back to 0°). */
const clockwise = (deg: number, r: number) => deg + ((((r * 90 - deg) % 360) + 360) % 360);

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const esc = (text: string) => text.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

/** Each opponent shows as the emoji of its playstyle (players' colours tell two alike apart). */
const STYLE_EMOJI: Record<Style['id'], string> = { builder: '🧱', saboteur: '😈', longGame: '🌾', opportunist: '💰' };

const SAVE_KEY = 'ninnies.landscaper.save.v1';
/** A guest's game in memory (its room code), so the start screen can offer to go back to it. */
let liveGuest: string | null = null;
/** Tile size on screen at zoom 1. */
const TILE = 84;
/** How long the board takes to glide to a tile that's off screen (as .ls-world.gliding). */
const GLIDE = 450;
/** How close the board comes in to show someone else's move, at least. */
const FOCUS_ZOOM = 1.1;
/** Laid tiles are kept as bitmaps this many pixels square: sharp when zoomed in a fair way. */
const BITMAP = Math.round(TILE * 2 * Math.min(window.devicePixelRatio || 1, 2.5));

/** Your turn in two steps: where the tile goes, then whether a follower goes with it. */
type Stage = { at: 'lay'; ghost: { x: number; y: number; r: number } | null } | { at: 'follow'; x: number; y: number; r: number; pick: { part: Part; i: number; big?: boolean } | null };

export class LandscaperGame extends TableGame<LandscaperState> {
  readonly id = 'landscaper' as const;
  readonly restartLabel = 'menu.restartGame' as const;

  private world: HTMLElement;
  private tilesEl: HTMLElement;
  private marksEl: HTMLElement;
  private popsEl: HTMLElement;
  private panel: HTMLElement;
  private view = { x: 0, y: 0, zoom: 1 };
  private stage: Stage = { at: 'lay', ghost: null };
  /** Pointers on the board, for dragging and pinching it. */
  private pointers = new Map<number, { x: number; y: number; startX: number; startY: number }>();
  private pinch: { dist: number; zoom: number } | null = null;
  private panned = false;
  private thinking = false;
  /** An opponent's chosen move, shown hovering over its spot before it's laid. */
  private aiShow: { m: Move; r: number } | null = null;
  /** Tiles already on the board, by index, so new ones can animate in. */
  private tileEls: HTMLElement[] = [];
  /** Each laid tile's wash of claimed colour, as last drawn. */
  private tints: string[] = [];
  /** Followers shown last time (by tile index), to pop in new ones and float off scored ones. */
  private shownFollowers = new Map<number, { x: number; y: number; html: string; big?: boolean }>();
  /** Which tile the panel last drew, so a newly drawn one flips in. */
  private drawnKey = '';
  /** Where the next tile flies in from (board pixels), when it comes from the panel. */
  private flyFrom: { x: number; y: number } | null = null;
  private followersEl!: HTMLElement;
  private liftEl!: HTMLElement;
  /** Who's playing, before the first tile. */
  private lobby: Lobby | null = null;
  /** Hosting: the room guests play in (none for a game on this phone only). */
  private room: HostRoom | null = null;
  /** Guesting: the room, and the lobby shown until the host starts. */
  private guest: GuestRoom | null = null;
  private guestLobby: GuestLobby | null = null;
  /** A guest's move is on its way to the host. */
  private sent = false;
  /** Whose turn was last announced, so a turn passing between players on this phone gets a word. */
  private announced = -1;

  constructor(root: HTMLElement, hooks: GameHooks) {
    super(root, hooks, SAVE_KEY);
    root.classList.add('landscaper-root');
    this.world = this.el('ls-world');
    this.tilesEl = document.createElement('div');
    this.marksEl = document.createElement('div');
    this.popsEl = document.createElement('div');
    this.followersEl = document.createElement('div');
    this.liftEl = document.createElement('div');
    this.world.append(this.tilesEl, this.followersEl, this.marksEl, this.liftEl, this.popsEl);
    this.panel = this.el('ls-panel');
    this.panel.innerHTML = `<div class="ls-tray"><div class="ls-pile" aria-hidden="true"></div><div class="ls-preview"><div class="ls-card"><div class="ls-card-front"></div><div class="ls-card-back"></div></div></div><span class="ls-left"></span></div><div class="ls-info"></div>`;
    this.panel.addEventListener('click', (e) => this.onPanel(e));
    root.addEventListener('pointerdown', (e) => this.onDown(e));
    root.addEventListener('pointermove', (e) => this.onMove(e));
    root.addEventListener('pointerup', (e) => this.onUp(e));
    root.addEventListener('pointercancel', (e) => this.pointers.delete(e.pointerId));
    root.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        this.zoomAt(e.clientX, e.clientY, this.view.zoom * Math.exp(-e.deltaY * 0.0015));
      },
      { passive: false },
    );
  }

  static saved(): string | null {
    if (liveGuest) return t('lobby.guestStatus');
    const s = store.get<LandscaperState>(SAVE_KEY);
    if (!s || s.over) return null;
    return t('landscaper.saved', { pts: s.scores[0], n: s.pile.length + 1 });
  }

  // ───────────────────────── controller ─────────────────────────

  get active() {
    return Boolean(this.state) || Boolean(this.guest);
  }

  /**
   * A new game opens on who's playing: you, then the others, each a computer player (tap to
   * change its playstyle or level), a friend taking turns on this phone, or someone on their own
   * phone. The table behind shows the game as it will start.
   */
  newGame(seed = randomSeed()) {
    this.leaveGuest();
    this.stopCascade();
    this.cancelAll();
    this.lobby?.close();
    // Keep the room open between games, with the people in it.
    const keep = this.room;
    this.room = null;
    if (keep) keep.started = false;
    const saved = settings.landscaperLineup as Seat[] | null;
    const seats: PlayerSeat[] = keep?.seats ?? [{ kind: 'me', name: '' }, ...(saved ?? this.addSeat(this.addSeat([]))).map((x) => this.aiSeat(x))];
    this.state = this.fresh(seed, seats);
    this.stage = { at: 'lay', ghost: null };
    this.view = { x: 0, y: 0, zoom: 1 };
    this.render(false);
    this.hooks.event?.('start');
    this.lobby = new Lobby(this.root, {
      game: 'landscaper',
      title: t('landscaper.lineup'),
      max: 4,
      seats,
      room: keep,
      newAi: (list) => this.aiSeat(this.addSeat(list.filter((x) => x.kind === 'ai').map((x) => ({ style: x.style as Style['id'], level: x.level ?? 1 }))).pop()!),
      aiText: (x) => ({ name: `${STYLE_EMOJI[x.style as Style['id']] ?? '🧱'} ${capital(t(`landscaper.style.${x.style}` as Key))}`, about: t(`landscaper.about.${x.style}` as Key) }),
      nextStyle: (x) => ({ ...x, style: STYLES[(STYLES.findIndex((y) => y.id === x.style) + 1) % STYLES.length].id }),
      pawn: (i) => followerSvg(i, 'city'),
      tip: t('landscaper.lineupTip'),
      onChange: (list) => {
        this.state = this.fresh(seed, list);
        this.render(false);
        this.emitHud();
      },
      onStart: (list, room) => this.start(seed, list, room),
    });
  }

  private aiSeat(x: Seat): PlayerSeat {
    return { kind: 'ai', name: '', style: x.style, level: x.level };
  }

  /** One more opponent, playing a style nobody else at the table does, at a random level. */
  private addSeat(seats: Seat[]): Seat[] {
    const free = STYLES.filter((x) => !seats.some((st) => st.style === x.id));
    const pick = free[Math.floor(Math.random() * free.length)] ?? STYLES[0];
    return [...seats, { style: pick.id, level: Math.floor(Math.random() * LEVELS.length) }];
  }

  private fresh(seed: number, seats: PlayerSeat[]) {
    // Computer players' styles and levels by seat (people's seats hold a stand-in, never used).
    const lineup = seats.slice(1).map((x) => ({ style: x.style ?? 'builder', level: x.level ?? 1 }));
    return newGame(seed, { players: seats.length, farmers: settings.landscaperFarmers, river: settings.landscaperRiver, inns: settings.landscaperInns, bigBoy: settings.landscaperBigBoy, lineup, seats });
  }

  /** Off we go: remember the computer players for next time, then the first tile. */
  private start(seed: number, seats: PlayerSeat[], room: HostRoom | null) {
    this.lobby = null;
    this.state = this.fresh(seed, seats);
    this.announced = -1;
    updateSettings({ landscaperLineup: seats.filter((x) => x.kind === 'ai').map((x) => ({ style: x.style!, level: x.level ?? 1 })) });
    if (room) {
      this.room = room;
      this.state.room = room.code;
      room.started = true;
      room.onAct = (p, a) => this.fromGuest(p, a);
    }
    this.save();
    this.publish();
    // Draw the first tile properly, now that the table's ready.
    this.drawnKey = '';
    this.after('next', 300, () => this.step());
  }

  /** Tell the guests how things stand (and, with `show`, the move about to go down, to show along). */
  private publish(show?: Move) {
    if (!this.room) return;
    this.room.state = show ? { ...this.state, show } : this.state;
    this.room.publish();
  }

  restart() {
    if (!this.guest) this.newGame(this.state.seed);
  }

  again() {
    if (!this.guest) this.newGame();
  }

  status() {
    if (this.guest) return t('lobby.guestStatus');
    return t('landscaper.saved', { pts: this.state.scores[0], n: this.state.pile.length + 1 });
  }

  key(e: KeyboardEvent) {
    if (e.key === 'r' && this.stage.at === 'lay') {
      this.rotate();
      return true;
    }
    return false;
  }

  refresh() {
    if (this.state) this.render(false);
  }

  undo() {
    // Laying a tile can't be taken back once it's done; before that, Pick up / tap elsewhere.
  }

  hint() {
    const s = this.state;
    if (!s || s.over || !this.myTurn() || this.thinking) return;
    const at = s.tiles.length;
    const who = s.turn;
    think(s, ADVISOR).then((m) => {
      if (this.state === s && s.tiles.length === at && s.turn === who && !this.paused) this.showHint(m);
    });
  }

  private showHint(m: Move) {
    // Off screen? Glide over to it first, so you see the bunny's tile land.
    const s = this.state;
    const at = s.tiles.length;
    if (this.reveal(m.x, m.y)) return this.after('hint', GLIDE, () => this.state === s && s.tiles.length === at && this.stage.at === 'lay' && this.showHint(m));
    this.stage = { at: 'lay', ghost: { x: m.x, y: m.y, r: m.r } };
    this.render();
    const p = this.toScreen(m.x + 0.5, m.y + 0.5);
    this.hooks.hint?.({ from: p.x / this.root.clientWidth }, 'move');
    this.hooks.toast(m.f ? t(m.f.big ? 'landscaper.hintBigBoy' : 'landscaper.hintFollower', { part: t(`landscaper.part.${m.f.part}` as Key) }) : t('landscaper.hintNoFollower'));
  }

  protected isFinished(s: LandscaperState) {
    return s.over;
  }

  protected onResume() {
    const s = this.state;
    this.stage = { at: 'lay', ghost: null };
    this.view = { x: 0, y: 0, zoom: 1 };
    this.announced = -1;
    // Reopen the room under the same code: guests still on the page find their way back.
    if (s.room && s.options.seats?.some((x) => x.kind === 'online')) {
      this.room = new HostRoom('landscaper', s.options.seats, 4, s.room);
      this.room.started = true;
      this.room.onAct = (p, a) => this.fromGuest(p, a);
      this.publish();
    }
  }

  protected save() {
    if (!this.guest) super.save();
  }

  protected clearSave() {
    if (!this.guest) super.clearSave();
  }

  // ───────────────────────── who plays where ─────────────────────────

  private kind(p: number) {
    return this.state.options.seats?.[p]?.kind ?? (p ? 'ai' : 'me');
  }

  private isAi(p: number) {
    return this.kind(p) === 'ai';
  }

  /** Whether this phone plays seat p (for a guest, theirs; for the host, its own players). */
  private mine(p: number) {
    if (this.guest) return this.guest.last?.you === p;
    return local({ kind: this.kind(p), name: '' });
  }

  private myTurn() {
    const s = this.state;
    return Boolean(s) && !s.over && this.mine(s.turn) && !this.sent;
  }

  /** Players on this phone. */
  private here() {
    return this.guest ? 1 : (this.state.options.seats ?? [{ kind: 'me' }]).filter((x) => local(x as PlayerSeat)).length;
  }

  /** A person's name: "You" when you're the only one on this phone. */
  private person(p: number) {
    if (this.mine(p) && this.here() <= 1) return t('you');
    return esc(this.state.options.seats?.[p]?.name || t('lobby.host'));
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
    this.state = undefined as unknown as LandscaperState;
    this.showGuestLobby(onLeave);
    room.onRoom = (m) => this.fromHost(m, onLeave);
    room.onLine = (up) => !up && this.state && this.hooks.toast(t('lobby.reconnecting'));
  }

  private showGuestLobby(onLeave: () => void) {
    this.guestLobby = new GuestLobby(
      this.root,
      this.guest!,
      (i) => followerSvg(i, 'city'),
      (x) => ({ name: `${STYLE_EMOJI[x.style as Style['id']] ?? '🧱'} ${capital(t(`landscaper.style.${x.style}` as Key))}`, about: t(`landscaper.about.${x.style}` as Key) }),
      () => {
        this.leaveGuest();
        onLeave();
      },
    );
  }

  private fromHost(m: RoomMsg, onLeave: () => void) {
    if (m.game !== 'landscaper') return;
    if (!m.started || !m.state) {
      if (!this.guestLobby) this.showGuestLobby(onLeave);
      this.guestLobby!.draw(m);
      return;
    }
    // Anything still on its way down lands first.
    if (this.held) this.land(this.held);
    const { show, ...rest } = m.state as LandscaperState & { show?: Move };
    const next = rest as LandscaperState;
    const before = this.state;
    // Your own tile, being shown on the other phones: still sent, still yours to wait on.
    this.sent = Boolean(show && this.mine(next.turn) && this.sent);
    if (this.guestLobby) {
      this.guestLobby.close();
      this.guestLobby = null;
      this.stage = { at: 'lay', ghost: null };
      this.view = { x: 0, y: 0, zoom: 1 };
      this.drawnKey = '';
      this.state = next;
      this.hooks.event?.('start');
    }
    const grew = before && next.tiles.length > before.tiles.length;
    if (!this.paused && before && show && !grew && !this.mine(next.turn)) {
      // Someone else's tile, about to go down: show it coming, as their phone does.
      this.state = next;
      this.cancel('show-turn');
      this.focus(show.x, show.y);
      this.flyFrom = this.panelSpot();
      this.aiShow = { m: show, r: 0 };
      this.emitHud();
      this.render();
      this.announce();
      this.after('show-turn', 820, () => {
        if (!this.aiShow) return;
        this.aiShow.r = show.r;
        this.render();
      });
      return;
    }
    const who = before?.turn ?? 0;
    const laid = grew ? next.tiles[next.tiles.length - 1] : null;
    const held = { next, before, follower: Boolean(grew && next.followers[who] < before.followers[who]) };
    if (!this.paused && laid && !this.mine(who)) {
      // Laid without being shown first (a person on the host's phone): hover it over its spot,
      // turned as laid, for a moment; or finish turning the one being shown, then down it goes.
      const showing = this.aiShow?.m.x === laid.x && this.aiShow.m.y === laid.y;
      if (!showing || this.aiShow!.r !== laid.r) {
        this.cancel('show-turn');
        if (!showing) {
          this.focus(laid.x, laid.y);
          this.flyFrom = this.panelSpot();
        }
        this.aiShow = { m: { x: laid.x, y: laid.y, r: laid.r }, r: laid.r };
        this.render();
        this.held = held;
        this.after('held', showing ? 520 : 900, () => this.held && this.land(this.held));
        return this.whenIdle(() => this.held !== null);
      }
    }
    this.land(held);
  }

  /** A guest's tile, held over its spot while someone else's move is shown. */
  private held: { next: LandscaperState; before: LandscaperState | undefined; follower: boolean } | null = null;

  /** A snapshot from the host takes over the table: the tile it laid goes down, and on we go. */
  private land({ next, before, follower }: { next: LandscaperState; before: LandscaperState | undefined; follower: boolean }) {
    this.cancel('held');
    this.cancel('show-turn');
    this.held = null;
    this.aiShow = null;
    this.state = next;
    if (before && next.tiles.length > before.tiles.length) {
      const last = next.tiles[next.tiles.length - 1];
      this.played(before.turn, last.x, last.y, follower);
    }
    if (this.paused) return;
    if (next.over && !before?.over) return this.step();
    this.emitHud();
    this.render();
    this.announce();
  }

  private leaveGuest() {
    liveGuest = null;
    this.guest?.close();
    this.guest = null;
    this.guestLobby?.close();
    this.guestLobby = null;
    this.sent = false;
  }

  /** A guest's player laid their tile: check it fits, then play it. */
  private fromGuest(p: number, a: unknown) {
    const s = this.state;
    const m = (a as { m?: Move })?.m;
    if (!s || s.over || p !== s.turn || !m || !s.current || this.lobby) return;
    if (!placements(s, s.current).some((q) => q.x === m.x && q.y === m.y && q.r === m.r)) return;
    if (m.f && !followerSpots(this.laid(m.x, m.y, m.r)).some((q) => q.part === m.f!.part && q.i === m.f!.i)) return;
    if (this.aiShow || this.thinking) return;
    // Shown coming in, like a computer player's, so everyone sees where it went.
    this.thinking = true;
    this.showMove({ x: m.x, y: m.y, r: m.r, f: m.f ? { part: m.f.part, i: m.f.i, big: Boolean(m.f.big) } : undefined });
  }

  /** The turn passed: say whose it is, across the top of the board (and nudge you if you're elsewhere). */
  private announce() {
    const s = this.state;
    if (!s || s.over || s.turn === this.announced) return;
    this.announced = s.turn;
    const p = s.turn;
    const solo = this.mine(p) && this.here() <= 1;
    this.root.querySelector('.ls-turn')?.remove();
    const el = this.el('ls-turn');
    el.innerHTML = `<span><i>${followerSvg(p, 'city')}</i>${solo ? t('lobby.yourTurn') : t('lobby.turnOf', { name: this.isAi(p) ? this.who(p) : `${this.icon(p)} ${this.person(p)}` })}</span>`;
    el.addEventListener('animationend', () => el.remove(), { once: true });
    if (this.mine(p) && (this.room || this.guest)) notifyTurn(t('landscaper.name'));
  }

  protected settle() {
    this.thinking = false;
    this.aiShow = null;
    if (this.counting) {
      this.counting = null;
      this.countingWho = null;
      this.countingPart = null;
    }
  }

  protected cascadeCards() {
    return [];
  }

  protected cardSize() {
    return { cw: 60, ch: 84 };
  }

  // ───────────────────────── flow ─────────────────────────

  private speed() {
    return settings.landscaperFast ? 450 : 1000;
  }

  protected step() {
    const s = this.state;
    if (!s || this.paused) return;
    this.emitHud();
    if (s.over) return this.finish();
    this.render();
    this.announce();
    if (this.guest || !this.isAi(s.turn)) return;
    this.thinking = true;
    // Thinking starts straight away, in a worker; the move shows once the usual pause is up.
    const started = performance.now();
    const ticket = ++this.ticket;
    think(s, skillOf(s, s.turn), styleOf(s, s.turn)).then((m) => {
      if (ticket !== this.ticket || this.state !== s || this.paused) return;
      this.after('ai', Math.max(0, this.speed() - (performance.now() - started)), () => this.showMove(m));
    });
  }

  /** Which think is current: a newer one (or a new game) makes older answers stale. */
  private ticket = 0;

  /** Someone else's move (the computer's, or a guest's): over to its spot, the tile in, then down. */
  private showMove(m: Move, told = false) {
    // Every phone shows it coming at the same time.
    if (!told) this.publish(m);
    // Glide over to its spot first, close enough to see, so you see the tile come in.
    if (this.focus(m.x, m.y)) return this.after('ai-glide', GLIDE, () => this.showMove(m, true));
    // Out of the panel to hover over its spot, turning into place...
    this.flyFrom = this.panelSpot();
    this.aiShow = { m, r: 0 };
    this.render();
    this.after('ai-turn', 820, () => {
      if (!this.aiShow) return;
      this.aiShow.r = m.r;
      this.render();
      // ...then down it goes.
      this.after('ai-lay', 620, () => {
        this.aiShow = null;
        this.thinking = false;
        this.commit(m);
      });
    });
  }

  /** The middle of the panel's tile, in board pixels: where drawn tiles fly out from. */
  private panelSpot() {
    const el = this.panel.querySelector<HTMLElement>('.ls-preview');
    const r = (el ?? this.panel).getBoundingClientRect();
    const w = this.toWorld(r.left + r.width / 2, r.top + r.height / 2);
    return { x: w.x * TILE, y: w.y * TILE };
  }

  /** Play a move (anyone's), show what it scored, and carry on. A guest's goes to the host instead. */
  private commit(m: Move) {
    const s = this.state;
    if (this.guest) {
      this.sent = true;
      this.guest.act({ m });
      this.render();
      return;
    }
    const who = s.turn;
    play(s, m);
    this.save();
    this.publish();
    this.played(who, m.x, m.y, Boolean(m.f));
    this.afterSynced('next', s.scored.length ? 1000 : 450, this.room, () => this.step());
  }

  /** A tile just laid by `who` at x, y (on any phone): sounds, scores, and the table. */
  private played(who: number, x: number, y: number, follower: boolean) {
    const s = this.state;
    if (s.scored.some((sc) => !sc.final)) window.setTimeout(() => sfx.complete(), 250);
    this.stage = { at: 'lay', ghost: null };
    sfx.drop();
    haptic(8);
    this.render();
    // Keep someone else's tile in view.
    if (!this.mine(who)) this.focus(x, y);
    for (const sc of s.scored.filter((sc) => !sc.final)) this.popScore(sc.tiles, sc.points, sc.players);
    if (s.scored.some((sc) => !sc.final && sc.players.some((p) => this.mine(p)))) {
      this.hooks.event?.('complete', 0.5);
    } else if (this.mine(who)) this.hooks.event?.(follower ? 'suit' : 'move', 0.5);
  }

  /** Scores shown while the final scoring counts up (null otherwise). */
  private counting: number[] | null = null;
  /** Whose tally it is, and the kind of feature being added up, for the panel. */
  private countingWho: number | null = null;
  private countingPart: Part | null = null;

  /**
   * The end of the game, as a final tally: "No more tiles!", then player by player, each one's
   * unfinished roads, cities, cloisters and fields light up in turn and add to their score.
   */
  private finish() {
    const s = this.state;
    this.clearSave();
    const order: Part[] = ['road', 'city', 'cloister', 'field'];
    const finals = s.scored.filter((x) => x.final);
    this.counting = [...s.scores];
    for (const sc of finals) for (const p of sc.players) this.counting[p] -= sc.points;
    this.countingWho = null;
    this.countingPart = null;
    this.render();
    this.emitHud();
    this.banner(t('landscaper.finalTally'));
    sfx.flip();

    const steps: { p: number; sc?: (typeof finals)[number] }[] = [];
    s.scores.forEach((_, p) => {
      steps.push({ p });
      for (const part of order) for (const sc of finals) if (sc.part === part && sc.players.includes(p)) steps.push({ p, sc });
    });
    let i = 0;
    const next = () => {
      const step = steps[i++];
      if (!step) return this.endCount();
      const { p, sc } = step;
      if (!sc) {
        // A new player's turn at the tally.
        this.countingWho = p;
        this.countingPart = null;
        this.tileEls.forEach((el) => el.classList.remove('counting'));
        this.banner(this.name(p));
        sfx.ui();
        this.renderPanel();
        this.emitHud();
        const nothing = !steps[i] || steps[i].p !== p;
        if (nothing) this.hooks.toast(t('landscaper.tallyNothing', { who: this.name(p) }));
        return this.after('count', nothing ? 1700 : 1400, next);
      }
      const fresh = sc.part !== this.countingPart;
      this.countingPart = sc.part;
      this.tileEls.forEach((el, k) => el.classList.toggle('counting', sc.tiles.includes(k)));
      const mid = sc.tiles.reduce((m, k) => ({ x: m.x + s.tiles[k].x / sc.tiles.length, y: m.y + s.tiles[k].y / sc.tiles.length }), { x: 0, y: 0 });
      this.reveal(Math.round(mid.x), Math.round(mid.y));
      this.popScore(sc.tiles, sc.points, [p]);
      this.counting![p] += sc.points;
      sfx.move(1);
      if (fresh) this.renderPanel();
      this.emitHud();
      // A beat longer when moving on to the next kind of feature or the next player.
      const later = steps[i];
      this.after('count', !later || later.p !== p ? 1500 : later.sc?.part !== sc.part ? 1300 : 950, next);
    };
    this.after('count', 2000, next);
  }

  /** A player by name for the tally: "🙂 You" or e.g. "🧱 the Builder". */
  private name(p: number) {
    return this.who(p);
  }

  /** A big word or two across the middle of the board for a moment. */
  private banner(text: string) {
    this.root.querySelector('.ls-banner')?.remove();
    const el = this.el('ls-banner');
    el.innerHTML = `<span></span>`;
    el.firstElementChild!.textContent = text;
    el.addEventListener('animationend', () => el.remove(), { once: true });
  }

  private endCount() {
    this.cancel('count');
    this.counting = null;
    this.countingWho = null;
    this.countingPart = null;
    this.root.querySelector('.ls-banner')?.remove();
    this.tileEls.forEach((el) => el.classList.remove('counting'));
    this.render();
    this.emitHud();
    this.showResult();
  }

  private showResult() {
    const s = this.state;
    const best = leaders(s);
    const youWon = best.some((p) => this.mine(p));
    if (youWon) sfx.win();
    this.hooks.event?.(youWon ? 'win' : 'stuck');
    this.after('result', 900, () =>
      this.hooks.finished({
        title: youWon && this.here() <= 1 ? t('win.won') : t('landscaper.wins', { who: this.who(best[0]) }),
        line: t('landscaper.resultLine', { n: s.tiles.length }),
        stats: s.scores.map((n, p) => ({ label: this.label(p), value: String(n) })),
        celebrate: youWon,
        again: this.guest ? undefined : t('landscaper.lineupGo'),
      }),
    );
  }

  /** A player's icon: a computer player's playstyle emoji, or a person's face (or phone, online). */
  private icon(p: number) {
    if (!this.isAi(p)) return this.kind(p) === 'online' ? '📱' : '🙂';
    return STYLE_EMOJI[seatOf(this.state, p).style];
  }

  /** A player by name: icon and playstyle (e.g. "🧱 the Builder"), or a person's name. */
  private who(p: number) {
    if (!this.isAi(p)) return `${this.icon(p)} ${this.person(p)}`;
    return `${this.icon(p)} ${t(`landscaper.style.${seatOf(this.state, p).style}` as Key)}`;
  }

  /** A player under their score: the playstyle emoji, or a person's name. */
  private label(p: number) {
    return this.isAi(p) ? this.icon(p) : this.person(p);
  }

  protected emitHud() {
    const s = this.state;
    if (!s) return;
    // Above each score, that player's followers left, in their colour (and the big boy, if in hand).
    const men = (p: number) =>
      `<span class="ls-men"><span class="ls-man">${followerSvg(p, 'city')}</span>×${s.followers[p]}${s.big?.[p] ? `<span class="ls-man big" title="${t('landscaper.bigBoy')}">${followerSvg(p, 'city', true)}</span>` : ''}</span>`;
    const stats: HudStat[] = (this.counting ?? s.scores).map((n, p) => ({
      top: men(p),
      label: this.label(p),
      value: String(n),
      hot: this.counting ? this.countingWho === p : !s.over && s.turn === p,
    }));
    this.hooks.hud({ stats, canUndo: false, hasUndo: false });
  }

  // ───────────────────────── your turn ─────────────────────────

  private legal() {
    const s = this.state;
    return s.current && this.myTurn() && !this.thinking ? placements(s, s.current) : [];
  }

  /** Tapped a board square: put the tile there (or turn it, if it's already there). */
  private tapCell(x: number, y: number) {
    const st = this.stage;
    if (st.at !== 'lay') return;
    const fits = this.legal().filter((p) => p.x === x && p.y === y);
    if (!fits.length) return;
    if (st.ghost && st.ghost.x === x && st.ghost.y === y) return this.rotate();
    if (!st.ghost) this.flyFrom = this.panelSpot();
    this.stage = { at: 'lay', ghost: fits[0] };
    sfx.pick();
    haptic(5);
    this.render();
  }

  /** Next turn of the tile that fits where it is. */
  private rotate() {
    const st = this.stage;
    if (st.at !== 'lay' || !st.ghost) return;
    const g = st.ghost;
    const fits = this.legal().filter((p) => p.x === g.x && p.y === g.y);
    const next = fits[(fits.findIndex((p) => p.r === g.r) + 1) % fits.length];
    this.stage = { at: 'lay', ghost: next };
    sfx.pick();
    this.render();
  }

  /** The state with your tile laid but not yet played, to see where a follower could go. */
  private laid(x: number, y: number, r: number) {
    const s = structuredClone(this.state);
    s.tiles.push({ k: s.current!, r, x, y });
    return s;
  }

  private onPanel(e: MouseEvent) {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-act]');
    if (!btn) return;
    unlockAudio();
    const st = this.stage;
    const act = btn.dataset.act;
    if (act === 'skip' && this.counting) return this.endCount();
    if (act === 'rotate') return this.rotate();
    if (act === 'place' && st.at === 'lay' && st.ghost) {
      const { x, y, r } = st.ghost;
      // Nothing to put a follower on (or none left): the turn is done.
      if (!followerSpots(this.laid(x, y, r)).length) return this.commit({ x, y, r });
      this.stage = { at: 'follow', x, y, r, pick: null };
      return this.render();
    }
    if (act === 'back' && st.at === 'follow') {
      this.stage = { at: 'lay', ghost: { x: st.x, y: st.y, r: st.r } };
      return this.render();
    }
    if (act === 'big' && st.at === 'follow' && st.pick) {
      if (this.state.followers[this.state.turn] <= 0) return;
      this.stage = { ...st, pick: { ...st.pick, big: !st.pick.big } };
      sfx.pick();
      return this.render();
    }
    if (act === 'done' && st.at === 'follow') return this.commit({ x: st.x, y: st.y, r: st.r, f: st.pick ?? undefined });
  }

  // ───────────────────────── board: pan, pinch, tap ─────────────────────────

  private onDown(e: PointerEvent) {
    if ((e.target as HTMLElement).closest('.ls-panel')) return;
    unlockAudio();
    this.world.classList.remove('gliding');
    this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, startX: e.clientX, startY: e.clientY });
    try {
      this.root.setPointerCapture(e.pointerId);
    } catch {
      /* the pointer is already gone; a tap still works without capture */
    }
    if (this.pointers.size === 1) this.panned = false;
    if (this.pointers.size === 2) {
      const [a, b] = [...this.pointers.values()];
      this.pinch = { dist: Math.hypot(a.x - b.x, a.y - b.y), zoom: this.view.zoom };
      this.panned = true;
    }
  }

  private onMove(e: PointerEvent) {
    const p = this.pointers.get(e.pointerId);
    if (!p) return;
    const dx = e.clientX - p.x;
    const dy = e.clientY - p.y;
    p.x = e.clientX;
    p.y = e.clientY;
    if (this.pinch && this.pointers.size === 2) {
      const [a, b] = [...this.pointers.values()];
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      this.zoomAt(mid.x, mid.y, this.pinch.zoom * (Math.hypot(a.x - b.x, a.y - b.y) / this.pinch.dist));
      return;
    }
    if (!this.panned && Math.hypot(e.clientX - p.startX, e.clientY - p.startY) < 8) return;
    this.panned = true;
    this.view.x += dx;
    this.view.y += dy;
    this.applyView();
  }

  private onUp(e: PointerEvent) {
    const p = this.pointers.get(e.pointerId);
    this.pointers.delete(e.pointerId);
    if (this.pointers.size < 2) this.pinch = null;
    if (!p || this.panned || this.pointers.size) return;
    // A tap: a follower spot, or a square on the board.
    // The board holds the pointer while it's down, so look at what's under the finger instead.
    const under = document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null;
    const spot = under?.closest<HTMLElement>('.ls-spot') ?? (e.target as HTMLElement).closest<HTMLElement>('.ls-spot');
    const st = this.stage;
    if (spot && st.at === 'follow') {
      // With no ordinary followers left, it can only be the big boy.
      const pick = { part: spot.dataset.part as Part, i: Number(spot.dataset.i), big: this.state.followers[this.state.turn] <= 0 };
      this.stage = { ...st, pick: st.pick && st.pick.part === pick.part && st.pick.i === pick.i ? null : pick };
      sfx.pick();
      haptic(5);
      return this.render();
    }
    const w = this.toWorld(e.clientX, e.clientY);
    this.tapCell(Math.floor(w.x), Math.floor(w.y));
  }

  private zoomAt(cx: number, cy: number, zoom: number) {
    zoom = Math.max(0.35, Math.min(2.2, zoom));
    const r = this.root.getBoundingClientRect();
    const px = cx - r.left;
    const py = cy - r.top;
    // Keep the point under the fingers where it is.
    const wx = (px - r.width / 2 - this.view.x) / this.view.zoom;
    const wy = (py - r.height / 2 - this.view.y) / this.view.zoom;
    this.view.zoom = zoom;
    this.view.x = px - r.width / 2 - wx * zoom;
    this.view.y = py - r.height / 2 - wy * zoom;
    this.applyView();
  }

  /** Board coordinates (in tiles) under a point on screen. */
  private toWorld(cx: number, cy: number) {
    const r = this.root.getBoundingClientRect();
    return {
      x: (cx - r.left - r.width / 2 - this.view.x) / (this.view.zoom * TILE),
      y: (cy - r.top - this.boardMid() - this.view.y) / (this.view.zoom * TILE),
    };
  }

  private toScreen(x: number, y: number) {
    return {
      x: this.root.clientWidth / 2 + this.view.x + x * TILE * this.view.zoom,
      y: this.boardMid() + this.view.y + y * TILE * this.view.zoom,
    };
  }

  /** The board's middle sits above the panel. */
  private boardMid() {
    return (this.root.clientHeight - this.panel.offsetHeight) / 2;
  }

  /** Pan so tile (x, y) is on screen, if it isn't, gliding there so you see where. Says whether it moved. */
  private reveal(x: number, y: number) {
    const p = this.toScreen(x + 0.5, y + 0.5);
    const W = this.root.clientWidth;
    const H = this.root.clientHeight - this.panel.offsetHeight;
    const m = TILE * this.view.zoom;
    if (p.x > m && p.x < W - m && p.y > m && p.y < H - m) return false;
    this.view.x += W / 2 - p.x;
    this.view.y += H / 2 - p.y;
    this.world.classList.add('gliding');
    this.applyView();
    window.clearTimeout(this.glideTimer);
    this.glideTimer = window.setTimeout(() => this.world.classList.remove('gliding'), GLIDE);
    return true;
  }
  private glideTimer = 0;

  /**
   * Glide to tile (x, y), centred and close enough to make out, to follow someone else's move
   * (unless it's already well in view). Says whether it moved.
   */
  private focus(x: number, y: number) {
    const W = this.root.clientWidth;
    const H = this.root.clientHeight - this.panel.offsetHeight;
    const zoom = Math.max(this.view.zoom, FOCUS_ZOOM);
    const p = this.toScreen(x + 0.5, y + 0.5);
    if (zoom === this.view.zoom && p.x > W * 0.2 && p.x < W * 0.8 && p.y > H * 0.2 && p.y < H * 0.8) return false;
    this.view = { x: -(x + 0.5) * TILE * zoom, y: -(y + 0.5) * TILE * zoom, zoom };
    this.world.classList.add('gliding');
    this.applyView();
    window.clearTimeout(this.glideTimer);
    this.glideTimer = window.setTimeout(() => this.world.classList.remove('gliding'), GLIDE);
    return true;
  }

  private applyView() {
    this.world.style.transform = `translate(${this.root.clientWidth / 2 + this.view.x}px, ${this.boardMid() + this.view.y}px) scale(${this.view.zoom})`;
  }

  protected relayout() {
    if (this.state && !this.cascade) this.render(false);
  }

  // ───────────────────────── drawing ─────────────────────────

  /**
   * Like a real box of tiles, every copy of a kind has its own fixed look: the first one laid is
   * copy 0, the next copy 1, and so on. `upTo` is how many tiles to count (the tile in hand: all).
   */
  private look(k: string, upTo = this.state.tiles.length) {
    let n = 0;
    for (let i = 0; i < upTo; i++) if (this.state.tiles[i].k === k) n++;
    return n;
  }

  private tileEl(k: string, x: number, y: number, r: number, look: number, cls = '') {
    const el = document.createElement('div');
    el.className = `ls-tile ${cls}`;
    el.style.cssText = `left:${x * TILE}px;top:${y * TILE}px;width:${TILE}px;height:${TILE}px`;
    // The tile in hand turns, so its art stays live; laid tiles are plain images, cheap to paint.
    const art = cls.includes('ghost') ? tileSvg(k, look) : '<img alt="" decoding="sync" draggable="false">';
    el.innerHTML = `<div class="ls-face" style="rotate:${r * 90}deg;--deg:${r * 90}">${art}</div>`;
    const img = el.querySelector('img');
    if (img) paintTile(img, BITMAP, k, look, r);
    return el;
  }

  /** Wash claimed cities, roads and fields faintly in their holders' colours. */
  private tintClaims() {
    const s = this.state;
    const a = analyse(s);
    const parts = ['city', 'road', 'field'] as const;
    s.tiles.forEach((tile, t) => {
      const k = KIND[tile.k];
      const tint = !settings.landscaperClaims
        ? ''
        : parts
            .flatMap((part) =>
              k[part === 'city' ? 'cities' : part === 'road' ? 'roads' : 'fields'].map((_, i) => {
                const f = a.features[a.of.get(`${t}:${part}:${i}`) ?? -1];
                const who = f ? owners(f, s.options.players) : [];
                return who.length ? `${part}${i}=${who.map((p) => PLAYER_COLOURS[p]).join('+')}` : '';
              }),
            )
            .filter(Boolean)
            .join(';');
      if (tint === (this.tints[t] ?? '')) return;
      this.tints[t] = tint;
      const img = this.tileEls[t]?.querySelector('img');
      if (img) paintTile(img, BITMAP, tile.k, this.look(tile.k, t), tile.r, tint);
    });
  }

  /** Animate a tile in: flying from the panel if it came from there, else dropping into place. */
  private arrive(el: HTMLElement, x: number, y: number) {
    el.addEventListener('animationend', () => el.classList.remove('fly', 'drop'), { once: true });
    if (this.flyFrom) {
      el.style.setProperty('--fx', `${this.flyFrom.x - (x + 0.5) * TILE}px`);
      el.style.setProperty('--fy', `${this.flyFrom.y - (y + 0.5) * TILE}px`);
      el.classList.add('fly');
      this.flyFrom = null;
    } else {
      el.classList.add('drop');
    }
  }

  protected render(animate = true) {
    const s = this.state;
    if (!s) return;
    const st = this.stage;

    // Tiles: a new game (or a resumed one) starts over; otherwise only new tiles are added.
    if (this.tileEls.length > s.tiles.length || !animate) {
      this.tilesEl.innerHTML = '';
      this.tileEls = [];
      this.tints = [];
      this.shownFollowers.clear();
    }
    for (let i = this.tileEls.length; i < s.tiles.length; i++) {
      const tile = s.tiles[i];
      const el = this.tileEl(tile.k, tile.x, tile.y, tile.r, this.look(tile.k, i));
      if (animate && i > 0) this.arrive(el, tile.x, tile.y);
      this.tilesEl.appendChild(el);
      this.tileEls.push(el);
    }
    this.tileEls.forEach((el, i) => el.classList.toggle('latest', i === s.tiles.length - 1 && i > 0));
    this.tintClaims();

    // Followers: new ones pop in; ones that scored float away.
    const now = new Map<number, { x: number; y: number; html: string; big?: boolean }>();
    s.tiles.forEach((tile, i) => {
      if (!tile.f) return;
      const [fx, fy] = turnedSpot(spotOf(tile.k, tile.f.part, tile.f.i), tile.r);
      now.set(i, { x: tile.x * TILE + (fx / 100) * TILE, y: tile.y * TILE + (fy / 100) * TILE, html: followerSvg(tile.f.p, tile.f.part, tile.f.big), big: !!tile.f.big });
    });
    this.followersEl.innerHTML = [...now]
      .map(([i, f]) => `<div class="ls-follower${f.big ? ' big' : ''}${animate && !this.shownFollowers.has(i) ? ' pop' : ''}" style="left:${f.x}px;top:${f.y}px">${f.html}</div>`)
      .join('');
    if (animate) {
      for (const [i, f] of this.shownFollowers) {
        if (now.has(i)) continue;
        const el = document.createElement('div');
        el.className = 'ls-follower leave';
        el.style.cssText = `left:${f.x}px;top:${f.y}px`;
        el.innerHTML = f.html;
        this.popsEl.appendChild(el);
        window.setTimeout(() => el.remove(), 1200);
      }
    }
    this.shownFollowers = now;

    // Marks (redrawn each time): where your tile fits, and where a follower could go.
    this.marksEl.innerHTML = '';
    const mark = (el: HTMLElement) => this.marksEl.appendChild(el);
    const myTurn = this.myTurn() && !this.thinking && !!s.current;
    if (myTurn && st.at === 'lay') {
      const cells = new Map<string, { x: number; y: number }>();
      for (const p of this.legal()) cells.set(`${p.x},${p.y}`, p);
      for (const c of cells.values()) {
        const el = document.createElement('div');
        el.className = 'ls-open';
        el.style.cssText = `left:${c.x * TILE}px;top:${c.y * TILE}px;width:${TILE}px;height:${TILE}px`;
        mark(el);
      }
    }
    if (myTurn && st.at === 'follow') {
      const laid = this.laid(st.x, st.y, st.r);
      for (const sp of followerSpots(laid, analyse(laid))) {
        const [fx, fy] = turnedSpot(spotOf(s.current!, sp.part, sp.i), st.r);
        const on = st.pick?.part === sp.part && st.pick.i === sp.i;
        const el = document.createElement('div');
        el.className = `ls-spot${on ? ' on' : ''}`;
        el.dataset.part = sp.part;
        el.dataset.i = String(sp.i);
        el.style.cssText = `left:${st.x * TILE + (fx / 100) * TILE}px;top:${st.y * TILE + (fy / 100) * TILE}px`;
        el.innerHTML = on ? followerSvg(s.turn, sp.part, st.pick?.big) : '';
        el.classList.toggle('big', on && !!st.pick?.big);
        mark(el);
      }
    }

    // The tile in hand (yours, or an opponent's about to go down).
    let lift: Lift | null = null;
    if (myTurn && st.at === 'lay' && st.ghost) lift = { k: s.current!, ...st.ghost, hover: false, placed: false };
    if (myTurn && st.at === 'follow') lift = { k: s.current!, x: st.x, y: st.y, r: st.r, hover: false, placed: true };
    if (this.aiShow && s.current) lift = { k: s.current, x: this.aiShow.m.x, y: this.aiShow.m.y, r: this.aiShow.r, hover: true, placed: false };
    this.syncLift(lift);
    this.renderPanel();
    this.applyView();
  }

  /**
   * The tile in hand is one element kept between redraws, so it flies in once, then turns and
   * settles smoothly instead of starting its animation over.
   */
  private lift: { el: HTMLElement; at: string; deg: number } | null = null;
  private syncLift(want: Lift | null) {
    if (!want) {
      this.lift?.el.remove();
      this.lift = null;
      return;
    }
    const at = `${want.k}@${want.x},${want.y}`;
    if (!this.lift || this.lift.at !== at) {
      this.lift?.el.remove();
      const el = this.tileEl(want.k, want.x, want.y, want.r, this.look(want.k), 'ghost');
      if (this.flyFrom) this.arrive(el, want.x, want.y);
      this.liftEl.appendChild(el);
      this.lift = { el, at, deg: want.r * 90 };
    } else {
      this.lift.deg = clockwise(this.lift.deg, want.r);
      const face = this.lift.el.querySelector<HTMLElement>('.ls-face')!;
      face.style.rotate = `${this.lift.deg}deg`;
      face.style.setProperty('--deg', String(this.lift.deg));
    }
    this.lift.el.classList.toggle('hover', want.hover);
    this.lift.el.classList.toggle('placed', want.placed);
  }

  private trayDeg = 0;

  /**
   * Your new tile: off the pile, up to the middle of the screen and turned face up for a moment
   * in the spotlight, then down into your tray.
   */
  private pullTile(id: string) {
    const preview = this.panel.querySelector<HTMLElement>('.ls-preview')!;
    const pile = this.panel.querySelector<HTMLElement>('.ls-pile')!.getBoundingClientRect();
    const to = preview.getBoundingClientRect();
    const box = this.root.getBoundingClientRect();
    this.root.querySelector('.ls-pull')?.remove();
    const el = this.el('ls-pull');
    el.style.cssText = `left:${to.left - box.left}px;top:${to.top - box.top}px;width:${to.width}px;height:${to.height}px`;
    // A bitmap, not live SVG: it's scaled up big and shadowed all the way, which SVG makes heavy.
    el.innerHTML = `<div class="ls-card"><div class="ls-card-front"><img alt="" decoding="sync" draggable="false"></div><div class="ls-card-back"></div></div>`;
    paintTile(el.querySelector('img')!, BITMAP, id, this.look(id), 0);
    const from = { x: pile.left + pile.width / 2 - (to.left + to.width / 2), y: pile.top + pile.height / 2 - (to.top + to.height / 2) };
    const mid = { x: box.left + box.width / 2 - (to.left + to.width / 2), y: box.top + box.height * 0.42 - (to.top + to.height / 2) };
    const big = Math.min(2.8, (box.width * 0.42) / to.width);
    const ms = 1700;
    preview.style.visibility = 'hidden';
    el.animate(
      [
        { transform: `translate(${from.x}px, ${from.y}px) scale(0.7)`, easing: 'cubic-bezier(0.25, 0.9, 0.35, 1)' },
        { transform: `translate(${mid.x}px, ${mid.y}px) scale(${big})`, offset: 0.3, easing: 'ease-in-out' },
        { transform: `translate(${mid.x}px, ${mid.y - 6}px) scale(${big * 1.03})`, offset: 0.72, easing: 'cubic-bezier(0.5, 0, 0.3, 1)' },
        { transform: 'none' },
      ],
      { duration: ms },
    ).onfinish = () => {
      el.remove();
      preview.style.visibility = '';
    };
    el.firstElementChild!.animate(
      [{ transform: 'rotateY(180deg)' }, { transform: 'rotateY(180deg)', offset: 0.22, easing: 'ease-in-out' }, { transform: 'rotateY(0deg)', offset: 0.46 }, { transform: 'rotateY(0deg)' }],
      { duration: ms },
    );
    sfx.flip(0.36);
    window.setTimeout(() => sfx.drop(), ms - 80);
  }

  private renderPanel() {
    const s = this.state;
    const st = this.stage;
    const pile = this.panel.querySelector<HTMLElement>('.ls-pile')!;
    const preview = this.panel.querySelector<HTMLElement>('.ls-preview')!;
    const card = preview.querySelector<HTMLElement>('.ls-card')!;
    pile.innerHTML = '<i></i>'.repeat(Math.min(4, Math.ceil(s.pile.length / 18)));

    // What the panel shows depends on the moment (see .ls-panel[data-mode] in the CSS): your tile
    // while you hold it, just the buttons once it's on the board, a word while others play.
    // Set first: the tile pull below measures the tray, which only shows while you hold.
    const mode = s.over ? (this.counting ? 'count' : 'over') : !this.myTurn() ? 'wait' : st.at === 'lay' && !st.ghost ? 'hold' : 'act';
    this.panel.dataset.mode = mode;

    // A new tile: pulled off the pile, flipping face up, then straight in the tray.
    const shown = this.aiShow ? null : s.current;
    const key = `${s.tiles.length}:${shown}`;
    if (key !== this.drawnKey) {
      this.drawnKey = key;
      preview.style.transition = 'none';
      this.trayDeg = 0;
      preview.style.rotate = '0deg';
      preview.style.setProperty('--deg', '0');
      void preview.offsetWidth;
      preview.style.transition = '';
      card.querySelector('.ls-card-front')!.innerHTML = shown ? tileSvg(shown, this.look(shown)) : '';
      card.classList.remove('draw');
      // Your tile is a little ceremony: pulled up to the middle, turned over, then into your tray.
      if (shown && this.myTurn() && !this.lobby && !this.guestLobby) this.pullTile(shown);
      else if (shown) {
        void card.offsetWidth;
        card.classList.add('draw');
      }
    }
    preview.classList.toggle('empty', !shown);
    // Turning your tile on the board turns it in the tray too (always clockwise).
    const turned = this.myTurn() ? (st.at === 'lay' ? (st.ghost?.r ?? 0) : st.r) : 0;
    this.trayDeg = clockwise(this.trayDeg, turned);
    preview.style.rotate = `${this.trayDeg}deg`;
    preview.style.setProperty('--deg', String(this.trayDeg));

    // How-to lines only on your first turn.
    this.panel.classList.toggle('helping', s.tiles.length - 1 < s.options.players);
    this.panel.querySelector('.ls-left')!.textContent = String(s.pile.length + (s.current ? 1 : 0));
    const tip = (key: Key) => `<p class="ls-tip">${t(key)}</p>`;
    let body = '';
    if (mode === 'count')
      body = `<p>${this.countingWho === null ? t('landscaper.finalTally') : `${this.name(this.countingWho)}${this.countingPart ? ` · ${t(`landscaper.count.${this.countingPart}` as Key)}` : ''}`}</p>
        <div class="ls-actions"><button type="button" class="btn" data-act="skip">${t('landscaper.skipCount')}</button></div>`;
    else if (mode === 'wait') body = `<p>${t(this.isAi(s.turn) ? 'landscaper.thinking' : 'landscaper.playing', { who: this.who(s.turn) })}</p>`;
    else if (mode === 'hold') body = tip('landscaper.pickSpot');
    else if (mode === 'act' && st.at === 'lay')
      body = `${tip('landscaper.turnOrPlace')}
        <div class="ls-actions"><button type="button" class="btn" data-act="rotate">↻ ${t('landscaper.rotate')}</button>
        <button type="button" class="btn primary" data-act="place">${t('landscaper.place')}</button></div>`;
    else if (mode === 'act' && st.at === 'follow')
      body = `${tip(s.followers[s.turn] || s.big?.[s.turn] ? 'landscaper.pickFollower' : 'landscaper.noFollowers')}
        <div class="ls-actions"><button type="button" class="btn" data-act="back">${t('landscaper.back')}</button>${
          st.pick && s.big?.[s.turn] && s.followers[s.turn] > 0
            ? `<button type="button" class="btn ls-big${st.pick.big ? ' on' : ''}" data-act="big" aria-pressed="${!!st.pick.big}">${t('landscaper.bigBoy')}</button>`
            : ''
        }
        <button type="button" class="btn primary" data-act="done">${st.pick ? t('landscaper.done') : t('landscaper.skip')}</button></div>`;
    this.panel.querySelector('.ls-info')!.innerHTML = body.trim();
    const W = this.root.clientWidth;
    const H = this.root.clientHeight;
    if (W && H) this.hooks.occupied?.([{ x0: this.panel.offsetLeft / W - 0.5 * (this.panel.offsetWidth / W), x1: (this.panel.offsetLeft + this.panel.offsetWidth / 2) / W, y: 1 }]);
  }

  /** "+N" over a scored feature, in the colours of whoever scored. */
  private popScore(tiles: number[], points: number, players: number[]) {
    if (!points || !players.length) return;
    const s = this.state;
    const cx = tiles.reduce((n, i) => n + s.tiles[i].x, 0) / tiles.length + 0.5;
    const cy = tiles.reduce((n, i) => n + s.tiles[i].y, 0) / tiles.length + 0.5;
    const el = document.createElement('div');
    el.className = 'ls-pop';
    el.style.left = `${cx * TILE}px`;
    el.style.top = `${cy * TILE}px`;
    el.innerHTML = players.map((p) => `<b style="background:${PLAYER_COLOURS[p]}">+${points}</b>`).join('');
    this.popsEl.appendChild(el);
    window.setTimeout(() => el.remove(), 1800);
  }

  private el(cls: string) {
    const e = document.createElement('div');
    e.className = cls;
    this.root.appendChild(e);
    return e;
  }
}
