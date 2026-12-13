import type { GameId } from '../core/game';
import { Inbox, Outbox, get, knock, listen, offer } from './relay';

/**
 * A game for several phones. The host's phone runs the game and holds the one true state; every
 * other phone (a guest) joins, shows the snapshots the host sends, and sends back what its
 * player taps. Anyone who joins before the start gets a seat under the name they give. Guests
 * rejoin by themselves when the line goes quiet (a phone locked, a page reloaded), and the host
 * picks them up again by the id they come back with.
 *
 * While a room waits for players it's offered on a shared path per game (`lobbies/<game>`), so
 * start screens can list the open tables. Paths, under the room code:
 *   join             guests knock here: { id, boot, name, line }
 *   g/<id>/<line>    host → guest: room snapshots (RoomMsg)
 *   h/<id>/<line>    guest → host: { n, t: 'act', a }, { n, t: 'name', name } or { t: 'seen', v }
 *
 * `line` is new each time a guest (re)connects, so nothing left over from a line that broke
 * (a request still hanging) can get mixed into the new one.
 *
 * The relay can lose a message: one collected by a phone that's just gone to sleep is gone. So
 * nothing counts on any one message. Snapshots are whole (the next one, or the next heartbeat,
 * puts things right), and what a guest does is numbered and sent again until the host's
 * snapshot confirms it (`got`); the host plays each number once.
 *
 * Keeping in step: a guest says which snapshot it has finished showing (its moves played out),
 * and again with every heartbeat. The host holds its next timed moment (a computer player's
 * move, the next question) until every guest still on the line has caught up, or a few seconds
 * have passed, so all the phones see the same thing at about the same time.
 */

/** Who sits in a seat: the host's player, another player on the host's phone, a guest, or the computer. */
export type SeatKind = 'me' | 'phone' | 'online' | 'ai';

export interface Seat {
  kind: SeatKind;
  name: string;
  /** Computer players: 0 easy, 1 medium, 2 hard. */
  level?: number;
  /** Computer players' playstyle, in games that have them. */
  style?: string;
  /** Online seats: the phone that took it. */
  client?: string;
}

export interface RoomMsg {
  t: 'room';
  /** Goes up with every real change (heartbeats repeat the last one). */
  v: number;
  game: GameId;
  code: string;
  seats: Seat[];
  /** Your seat, or null if there's no room for you (or you've been taken out). */
  you: number | null;
  /** This run of the host's room (versions count from here), and the last of your messages it's had. */
  b: string;
  got: number;
  started: boolean;
  state: unknown;
}

/** An open table, as offered to start screens. */
export interface Listing {
  code: string;
  game: GameId;
  /** The host's name. */
  host: string;
  players: number;
  max: number;
  /** When the offer was made (the host's clock). */
  at: number;
}

const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

export function newCode() {
  return [...crypto.getRandomValues(new Uint32Array(8))].map((n) => ALPHABET[n % ALPHABET.length]).join('');
}

export const joinUrl = (game: GameId, code: string) => `${location.origin}${location.pathname}?join=${code}&game=${game}`;

const cleanName = (name: unknown) => String(name ?? '').replace(/\s+/g, ' ').trim().slice(0, 16);

/** Whether this phone plays a seat (rather than the computer or someone elsewhere). */
export const local = (seat: Seat | undefined) => seat?.kind === 'me' || seat?.kind === 'phone';

/** How often the host repeats itself, so guests can tell the line is still open. */
const HEARTBEAT = 5000;
/** A guest that hears nothing for this long (or can't get a message through) knocks again. */
const QUIET = 14000;
const STUCK = 10000;
/** A guest's knock that gets no answer in this long was lost: knock again. */
const ANSWER = 6000;
/** What a guest did, unconfirmed for this long, is sent again. */
const RESEND = 3500;
/** A listed table not heard of for this long has gone. */
const LISTING_MS = 30000;
/** The longest the host waits for guests to catch up with a snapshot. */
const CATCH_UP = 6000;

/** A guest knocking: who they are, this run of their page, their name, and the line to use. */
interface Knock {
  id?: unknown;
  boot?: unknown;
  name?: unknown;
  line?: unknown;
}

interface Client {
  out: Outbox;
  in: Inbox;
}

export class HostRoom {
  started = false;
  state: unknown = null;
  /** Whether the relay answers (online play works). */
  up = true;
  /** Someone joined, left or renamed themselves. */
  onSeats?: () => void;
  /** The relay started or stopped answering. */
  onStatus?: (up: boolean) => void;
  /** A guest's player did something. */
  onAct?: (seat: number, a: unknown) => void;
  private clients = new Map<string, Client>();
  /** Guests the host took out: they can't come back to this table. */
  private gone = new Set<string>();
  private stopJoins: () => void = () => {};
  private stopOffer: (() => void) | null = null;
  private beat: number;
  private v = 0;
  private publishedAt = 0;
  /** The last snapshot each guest has finished showing. */
  private seen = new Map<string, number>();
  /** This run of the room, so guests can tell a reopened room's versions from the old ones. */
  private boot = newCode().slice(0, 6);
  /** Each guest's last message played (per run of their page, `boot`). */
  private got = new Map<string, { boot: string; n: number }>();

  /**
   * Tables of a fixed size (Hearts' four, Spite & Malice's two) seat newcomers in a computer
   * player's place instead of adding a seat; `fixed` gives a computer player back for a guest
   * who's taken out.
   */
  fixed: ((seats: Seat[]) => Seat) | null = null;

  constructor(
    readonly game: GameId,
    public seats: Seat[],
    readonly max: number,
    readonly code = newCode(),
  ) {
    this.hear();
    this.beat = window.setInterval(() => this.send(), HEARTBEAT);
    this.list(true);
    window.addEventListener('online', this.wake);
    document.addEventListener('visibilitychange', this.wake);
  }

  /** Listen for guests knocking (afresh: whatever was listening may have died while away). */
  private hear() {
    this.stopJoins();
    this.stopJoins = listen(`${this.code}/join`, (m) => this.join(m as Knock));
  }

  /** Back in front, or back online: listen again, and tell everyone how things stand. */
  private wake = () => {
    if (document.hidden) return;
    this.hear();
    this.send();
  };

  /** Offer the table on start screens (while it waits for players), or stop. */
  list(on: boolean) {
    this.stopOffer?.();
    this.stopOffer = null;
    if (!on) return;
    this.stopOffer = offer(
      `lobbies/${this.game}`,
      // A fixed table counts its people (the computer players' seats are free).
      (): Listing => ({ code: this.code, game: this.game, host: this.seats[0]?.name || '', players: this.fixed ? this.seats.filter((s) => s.kind !== 'ai').length : this.seats.length, max: this.max, at: Date.now() }),
      (up) => {
        if (up === this.up) return;
        this.up = up;
        this.onStatus?.(up);
      },
    );
  }

  /** The listing changed (host's name, players): offer the new one, after a moment's typing. */
  relist() {
    if (!this.stopOffer) return;
    clearTimeout(this.relisting);
    this.relisting = window.setTimeout(() => this.stopOffer && this.list(true), 600);
  }
  private relisting = 0;

  /** Take a guest out of the game before it starts. */
  remove(seat: number) {
    const client = this.seats[seat]?.client;
    if (client) this.gone.add(client);
    if (this.fixed) this.seats[seat] = this.fixed(this.seats);
    else this.seats.splice(seat, 1);
  }

  private join(m: Knock) {
    const id = typeof m.id === 'string' ? m.id.slice(0, 40) : '';
    if (!id) return;
    const line = typeof m.line === 'string' ? `/${m.line.slice(0, 12)}` : '';
    // A reloaded page numbers its messages from the start again.
    const boot = String(m.boot ?? '');
    if (this.got.get(id)?.boot !== boot) this.got.set(id, { boot, n: 0 });
    // Back again (or new): start both lines afresh.
    const old = this.clients.get(id);
    old?.out.close();
    old?.in.close();
    this.clients.set(id, {
      out: new Outbox(`${this.code}/g/${id}${line}`, true),
      in: new Inbox(`${this.code}/h/${id}${line}`, (msg) => this.heard(id, msg)),
    });
    const seat = this.seats.findIndex((s) => s.client === id);
    if (seat >= 0) {
      this.seats[seat] = { ...this.seats[seat], name: cleanName(m.name) || this.seats[seat].name };
      this.onSeats?.();
    } else if (!this.started && !this.gone.has(id)) {
      const guest: Seat = { kind: 'online', name: cleanName(m.name) || 'Guest', client: id };
      // A fixed table: take the last computer player's seat.
      const ai = this.fixed ? this.seats.map((s, i) => (s.kind === 'ai' && i > 0 ? i : -1)).filter((i) => i >= 0).pop() : undefined;
      if (ai !== undefined) this.seats[ai] = guest;
      else if (!this.fixed && this.seats.length < this.max) this.seats.push(guest);
      if (ai !== undefined || (!this.fixed && this.seats.at(-1) === guest)) this.onSeats?.();
    }
    this.publish();
  }

  private heard(id: string, msg: unknown) {
    const seat = this.seats.findIndex((s) => s.client === id);
    const m = msg as { t?: string; a?: unknown; name?: unknown; v?: unknown; n?: unknown };
    if (m?.t === 'seen' && typeof m.v === 'number') this.seen.set(id, m.v);
    if (typeof m?.n === 'number') {
      // Each numbered message once; a repeat (its confirmation lost) just gets confirmed again.
      const got = this.got.get(id);
      if (!got) return;
      const fresh = m.n > got.n;
      if (fresh) got.n = m.n;
      if (fresh && seat >= 0) this.numbered(seat, m);
      this.sendTo(id);
      return;
    }
  }

  private numbered(seat: number, m: { t?: string; a?: unknown; name?: unknown }) {
    if (m?.t === 'act') this.onAct?.(seat, m.a);
    if (m?.t === 'name' && !this.started && cleanName(m.name)) {
      this.seats[seat] = { ...this.seats[seat], name: cleanName(m.name) };
      this.onSeats?.();
      this.publish();
    }
  }

  /** Tell every guest how things stand now. */
  publish() {
    this.v++;
    this.publishedAt = performance.now();
    this.send();
  }

  /** Whether a guest still on the line hasn't finished showing the latest snapshot (for a while yet). */
  behind() {
    if (performance.now() - this.publishedAt > CATCH_UP) return false;
    const now = performance.now();
    return this.seats.some((s) => {
      const c = s.client ? this.clients.get(s.client) : undefined;
      return c !== undefined && now - c.in.heardAt < QUIET && (this.seen.get(s.client!) ?? 0) < this.v;
    });
  }

  private send() {
    for (const id of this.clients.keys()) this.sendTo(id);
  }

  private sendTo(id: string) {
    const c = this.clients.get(id);
    if (!c) return;
    const you = this.seats.findIndex((s) => s.client === id);
    const msg: RoomMsg = { t: 'room', v: this.v, b: this.boot, got: this.got.get(id)?.n ?? 0, game: this.game, code: this.code, seats: this.seats, you: you < 0 ? null : you, started: this.started, state: this.state };
    c.out.send(msg);
  }

  close() {
    window.removeEventListener('online', this.wake);
    document.removeEventListener('visibilitychange', this.wake);
    this.stopJoins();
    this.list(false);
    clearInterval(this.beat);
    for (const c of this.clients.values()) {
      c.out.close();
      c.in.close();
    }
    this.clients.clear();
  }
}

/**
 * The open tables for a game, as offered by their hosts, while the start screen is up: `on` gets
 * the list whenever it changes. Stop with the function returned.
 */
export function browse(game: GameId, on: (list: Listing[]) => void): () => void {
  const stop = new AbortController();
  const seen = new Map<string, { l: Listing; heard: number }>();
  let shown = '';
  const tell = () => {
    const now = performance.now();
    for (const [code, x] of seen) if (now - x.heard > LISTING_MS) seen.delete(code);
    const list = [...seen.values()].map((x) => x.l).sort((a, b) => a.host.localeCompare(b.host));
    const key = JSON.stringify(list.map((l) => [l.code, l.host, l.players]));
    if (key === shown) return;
    shown = key;
    on(list);
  };
  void (async () => {
    while (!stop.signal.aborted) {
      try {
        const l = await get<Listing>(`lobbies/${game}`, stop.signal);
        if (l && typeof l.code === 'string' && l.game === game && l.players < l.max) seen.set(l.code, { l, heard: performance.now() });
        else if (l?.code) seen.delete(l.code);
        tell();
      } catch {
        if (!stop.signal.aborted) await new Promise((r) => setTimeout(r, 2500));
      }
    }
  })();
  const timer = window.setInterval(tell, 5000);
  return () => {
    stop.abort();
    clearInterval(timer);
  };
}

const GUEST_KEY = 'ninnies.guest';
/** A guest back within this long (a reload, the app reopened) goes straight back to their seat. */
const REJOIN_MS = 60 * 60 * 1000;

interface GuestSave {
  game: GameId;
  code: string;
  id: string;
  name: string;
  /** Last heard from the host. */
  at: number;
}
const guestSave = (): GuestSave | null => {
  try {
    return JSON.parse(localStorage.getItem(GUEST_KEY) ?? 'null') as GuestSave | null;
  } catch {
    return null;
  }
};
const setGuestSave = (g: GuestSave | null) => {
  try {
    localStorage.setItem(GUEST_KEY, JSON.stringify(g));
  } catch {
    /* fine without */
  }
};

export class GuestRoom {
  readonly id: string;
  last: RoomMsg | null = null;
  /** A new snapshot from the host; a promise back says when it's been shown (moves played out). */
  onRoom?: (m: RoomMsg) => unknown;
  /** Whether the host has been heard from lately changed. */
  onLine?: (up: boolean) => void;
  private inbox: Inbox | null = null;
  private outbox: Outbox | null = null;
  private knocking: AbortController | null = null;
  private watch: number;
  private up = false;
  private since = performance.now();
  /** The last snapshot shown in full, and whether a newer one is still being shown. */
  private shown = 0;
  private showing = false;
  /** Heard from the host on this line yet (else the knock may have been lost). */
  private answered = false;
  /** This run of the page, and what it's done that the host hasn't confirmed yet. */
  private boot = newCode().slice(0, 6);
  private n = 0;
  private pending: { n: number; msg: unknown; at: number }[] = [];

  constructor(
    readonly game: GameId,
    readonly code: string,
    public name: string,
  ) {
    // The same id for the same room, so a reload takes back the same seat.
    const saved = guestSave();
    this.id = saved?.code === code ? saved.id : crypto.randomUUID();
    setGuestSave({ game, code, id: this.id, name, at: Date.now() });
    this.connect();
    this.watch = window.setInterval(() => this.check(), 3000);
    window.addEventListener('online', this.wake);
    document.addEventListener('visibilitychange', this.wake);
  }

  private connect() {
    this.inbox?.close();
    this.outbox?.close();
    this.knocking?.abort();
    this.since = performance.now();
    this.answered = false;
    const line = newCode().slice(0, 6);
    this.inbox = new Inbox(`${this.code}/g/${this.id}/${line}`, (m) => this.heard(m as RoomMsg));
    this.outbox = new Outbox(`${this.code}/h/${this.id}/${line}`);
    this.knocking = new AbortController();
    void knock(`${this.code}/join`, { id: this.id, boot: this.boot, name: this.name, line }, this.knocking.signal);
    // Anything unconfirmed may have been lost with the old line.
    for (const p of this.pending) this.resend(p);
  }

  private resend(p: { msg: unknown; at: number }) {
    p.at = performance.now();
    this.outbox?.send(p.msg);
  }

  /**
   * Back in front (the phone unlocked, the app reopened) or back online: if the host's gone
   * quiet meanwhile, reconnect now rather than waiting for the watch to notice.
   */
  private wake = () => {
    if (document.hidden) return;
    const heard = Math.max(this.inbox?.heardAt ?? 0, this.since);
    if (performance.now() - heard > HEARTBEAT + 2000) {
      this.setUp(false);
      this.connect();
    }
  };

  /** A room this phone was in a moment ago (before a reload), to go straight back to. */
  static recent(): { game: GameId; code: string; name: string } | null {
    const g = guestSave();
    return g?.game && Date.now() - g.at < REJOIN_MS ? { game: g.game, code: g.code, name: g.name } : null;
  }

  private heard(m: RoomMsg) {
    if (m?.t !== 'room') return;
    this.answered = true;
    this.setUp(true);
    setGuestSave({ game: this.game, code: this.code, id: this.id, name: this.name, at: Date.now() });
    // What the host has had needn't be sent again.
    if (typeof m.got === 'number') this.pending = this.pending.filter((p) => p.n > m.got);
    // An older snapshot, held up somewhere: there's already a newer one.
    if (this.last && this.last.b === m.b && m.v < this.last.v) return;
    if (this.last && this.last.b === m.b && this.last.v === m.v) {
      // A heartbeat: say where we are, so the host knows we're still here.
      if (!this.showing) this.seenUpTo(this.shown);
      return;
    }
    this.last = m;
    this.showing = true;
    void Promise.resolve(this.onRoom?.(m))
      .catch(() => {})
      .then(() => {
        if (this.last !== m) return; // a newer one says it instead
        this.showing = false;
        this.seenUpTo(m.v);
      });
  }

  private seenUpTo(v: number) {
    this.shown = v;
    // Not worth queueing behind anything: the next heartbeat says it again.
    if (this.outbox?.idle) this.outbox.send({ t: 'seen', v });
  }

  private check() {
    const now = performance.now();
    const heard = Math.max(this.inbox?.heardAt ?? 0, this.since);
    const lost = !this.answered && now - this.since > ANSWER;
    if (lost || now - heard > QUIET || (this.outbox?.stuckFor() ?? 0) > STUCK) {
      this.setUp(false);
      this.connect();
      return;
    }
    for (const p of this.pending) if (now - p.at > RESEND) this.resend(p);
  }

  /** Send something the host must get: numbered, and sent again until it's confirmed. */
  private tell(msg: Record<string, unknown>) {
    const n = ++this.n;
    const p = { n, msg: { ...msg, n }, at: 0 };
    this.pending.push(p);
    this.resend(p);
  }

  private setUp(up: boolean) {
    if (up === this.up) return;
    this.up = up;
    this.onLine?.(up);
  }

  act(a: unknown) {
    this.tell({ t: 'act', a });
  }

  /** Change your name (before the game starts). */
  rename(name: string) {
    this.name = name;
    this.tell({ t: 'name', name });
  }

  /** Leave for good: no going back on the next start. */
  close() {
    setGuestSave(null);
    clearInterval(this.watch);
    window.removeEventListener('online', this.wake);
    document.removeEventListener('visibilitychange', this.wake);
    this.inbox?.close();
    this.outbox?.close();
    this.knocking?.abort();
  }
}
