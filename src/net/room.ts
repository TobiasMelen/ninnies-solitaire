import type { GameId } from '../core/game';
import { Inbox, Outbox, knock, listen } from './relay';

/**
 * A game for several phones. The host's phone runs the game and holds the one true state; every
 * other phone (a guest) joins with the room code, shows the snapshots the host sends, and sends
 * back what its player taps. Guests rejoin by themselves when the line goes quiet (a phone
 * locked, a page reloaded), and the host picks them up again by the id they come back with.
 *
 * Paths, under the room code:
 *   join          guests knock here: { id, name }
 *   g/<id>/<n>    host → guest: room snapshots (RoomMsg)
 *   h/<id>/<n>    guest → host: { t: 'act', a }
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
  /** Online seats: the phone that took it (none while it waits for someone). */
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
  started: boolean;
  state: unknown;
}

/** Room codes start with the game's letter, so a code alone says which game to open. */
const GAME_LETTER: Partial<Record<GameId, string>> = { quiz: 'Q', landscaper: 'L' };
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

export function newCode(game: GameId) {
  const pick = crypto.getRandomValues(new Uint32Array(5));
  return GAME_LETTER[game] + [...pick].map((n) => ALPHABET[n % ALPHABET.length]).join('');
}

/** The game a room code belongs to, or null if it isn't one. */
export function gameOfCode(code: string): GameId | null {
  const c = code.toUpperCase();
  if (!/^[A-Z][A-Z0-9]{5}$/.test(c)) return null;
  return (Object.keys(GAME_LETTER) as GameId[]).find((g) => GAME_LETTER[g] === c[0]) ?? null;
}

/** "QABCDE" as "QAB CDE", easier to read out. */
export const showCode = (code: string) => `${code.slice(0, 3)} ${code.slice(3)}`;

export const joinUrl = (code: string) => `${location.origin}${location.pathname}?join=${code}`;

const cleanName = (name: unknown) => String(name ?? '').replace(/\s+/g, ' ').trim().slice(0, 16);

/** Whether this phone plays a seat (rather than the computer or someone elsewhere). */
export const local = (seat: Seat | undefined) => seat?.kind === 'me' || seat?.kind === 'phone';

/** How often the host repeats itself, so guests can tell the line is still open. */
const HEARTBEAT = 8000;
/** A guest that hears nothing for this long (or can't get a message through) knocks again. */
const QUIET = 25000;
const STUCK = 15000;

interface Client {
  out: Outbox;
  in: Inbox;
}

export class HostRoom {
  started = false;
  state: unknown = null;
  /** Someone joined or left a seat. */
  onSeats?: () => void;
  /** A guest's player did something. */
  onAct?: (seat: number, a: unknown) => void;
  private clients = new Map<string, Client>();
  private stopJoins: () => void;
  private beat: number;
  private v = 0;

  constructor(
    readonly game: GameId,
    public seats: Seat[],
    readonly code = newCode(game),
  ) {
    this.stopJoins = listen(`${code}/join`, (m) => this.join(m as { id?: unknown; name?: unknown }));
    this.beat = window.setInterval(() => this.send(), HEARTBEAT);
  }

  /** Seats still waiting for someone to join. */
  waiting() {
    return this.seats.filter((s) => s.kind === 'online' && !s.client).length;
  }

  private join(m: { id?: unknown; name?: unknown }) {
    const id = typeof m.id === 'string' ? m.id.slice(0, 40) : '';
    if (!id) return;
    // Back again (or new): start both lines afresh.
    const old = this.clients.get(id);
    old?.out.close();
    old?.in.close();
    this.clients.set(id, {
      out: new Outbox(`${this.code}/g/${id}`, true),
      in: new Inbox(`${this.code}/h/${id}`, (msg) => this.heard(id, msg)),
    });
    let seat = this.seats.findIndex((s) => s.kind === 'online' && s.client === id);
    if (seat < 0 && !this.started) seat = this.seats.findIndex((s) => s.kind === 'online' && !s.client);
    if (seat >= 0) {
      this.seats[seat] = { ...this.seats[seat], client: id, name: cleanName(m.name) || this.seats[seat].name };
      this.onSeats?.();
    }
    this.publish();
  }

  private heard(id: string, msg: unknown) {
    const seat = this.seats.findIndex((s) => s.kind === 'online' && s.client === id);
    const m = msg as { t?: string; a?: unknown };
    if (seat >= 0 && m?.t === 'act') this.onAct?.(seat, m.a);
  }

  /** Tell every guest how things stand now. */
  publish() {
    this.v++;
    this.send();
  }

  private send() {
    for (const [id, c] of this.clients) {
      const you = this.seats.findIndex((s) => s.kind === 'online' && s.client === id);
      const msg: RoomMsg = { t: 'room', v: this.v, game: this.game, code: this.code, seats: this.seats, you: you < 0 ? null : you, started: this.started, state: this.state };
      c.out.send(msg);
    }
  }

  close() {
    this.stopJoins();
    clearInterval(this.beat);
    for (const c of this.clients.values()) {
      c.out.close();
      c.in.close();
    }
    this.clients.clear();
  }
}

const GUEST_KEY = 'ninnies.guest';
/** A guest back within this long (a reload, the app reopened) goes straight back to their seat. */
const REJOIN_MS = 10 * 60 * 1000;

interface GuestSave {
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
  /** A new snapshot from the host. */
  onRoom?: (m: RoomMsg) => void;
  /** Whether the host has been heard from lately changed. */
  onLine?: (up: boolean) => void;
  private inbox: Inbox | null = null;
  private outbox: Outbox | null = null;
  private knocking: AbortController | null = null;
  private watch: number;
  private up = false;
  private since = performance.now();

  constructor(
    readonly code: string,
    readonly name: string,
  ) {
    // The same id for the same room, so a reload takes back the same seat.
    const saved = guestSave();
    this.id = saved?.code === code ? saved.id : crypto.randomUUID();
    setGuestSave({ code, id: this.id, name, at: Date.now() });
    this.connect();
    this.watch = window.setInterval(() => this.check(), 3000);
  }

  private connect() {
    this.inbox?.close();
    this.outbox?.close();
    this.knocking?.abort();
    this.since = performance.now();
    this.inbox = new Inbox(`${this.code}/g/${this.id}`, (m) => this.heard(m as RoomMsg));
    this.outbox = new Outbox(`${this.code}/h/${this.id}`);
    this.knocking = new AbortController();
    void knock(`${this.code}/join`, { id: this.id, name: this.name }, this.knocking.signal);
  }

  /** A room this phone was in a moment ago (before a reload), to go straight back to. */
  static recent(): { code: string; name: string } | null {
    const g = guestSave();
    return g && Date.now() - g.at < REJOIN_MS ? { code: g.code, name: g.name } : null;
  }

  private heard(m: RoomMsg) {
    if (m?.t !== 'room') return;
    this.setUp(true);
    setGuestSave({ code: this.code, id: this.id, name: this.name, at: Date.now() });
    if (this.last && this.last.v === m.v) return;
    this.last = m;
    this.onRoom?.(m);
  }

  private check() {
    const now = performance.now();
    const heard = Math.max(this.inbox?.heardAt ?? 0, this.since);
    if (now - heard > QUIET || (this.outbox?.stuckFor() ?? 0) > STUCK) {
      this.setUp(false);
      this.connect();
    }
  }

  private setUp(up: boolean) {
    if (up === this.up) return;
    this.up = up;
    this.onLine?.(up);
  }

  act(a: unknown) {
    this.outbox?.send({ t: 'act', a });
  }

  /** Leave for good: no going back on the next start. */
  close() {
    setGuestSave(null);
    clearInterval(this.watch);
    this.inbox?.close();
    this.outbox?.close();
    this.knocking?.abort();
  }
}
