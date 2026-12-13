import { type GameId, store } from '../core/game';
import { t } from '../i18n';
import { sfx } from '../ui/feedback';
import { qrSvg } from '../ui/qr';
import { GuestRoom, HostRoom, type RoomMsg, type Seat, joinUrl, showCode } from './room';

/**
 * Who's playing, before a game starts: you, then everyone else, each one a computer player, a
 * friend taking turns on this phone, or someone joining from their own phone (with the QR code
 * or room code shown here). Shared by the games that can be played together.
 */

const NAME_KEY = 'ninnies.name';
export const myName = () => store.get<string>(NAME_KEY) ?? '';
const setMyName = (name: string) => store.set(NAME_KEY, name);

export interface LobbyConfig {
  game: GameId;
  title: string;
  /** Most players at the table, you included. */
  max: number;
  seats: Seat[];
  /** A new computer player, given who's already there. */
  newAi(seats: Seat[]): Seat;
  /** How a computer player is shown: its name line and the line under it. */
  aiText(seat: Seat): { name: string; about: string };
  /** Tap a computer player's name: its next playstyle (games without them leave this out). */
  nextStyle?(seat: Seat): Seat;
  /** Seat i's colour, as a small picture (HTML). */
  pawn(i: number): string;
  tip?: string;
  /** A room already open from the last game, to carry on with. */
  room?: HostRoom | null;
  /** Seats changed (the table behind may want to show them). */
  onChange?(seats: Seat[]): void;
  onStart(seats: Seat[], room: HostRoom | null): void;
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
const levelText = (level = 1) => t((['level.easy', 'level.medium', 'level.hard'] as const)[level] ?? 'level.medium');

/** The overlay both kinds of lobby draw into. */
function overlay(root: HTMLElement) {
  const el = document.createElement('div');
  el.className = 'lobby';
  // Taps here are the lobby's, not the table's underneath.
  el.addEventListener('pointerdown', (e) => e.stopPropagation());
  root.appendChild(el);
  return el;
}

function leave(el: HTMLElement) {
  el.classList.remove('still');
  el.classList.add('leaving');
  el.addEventListener('animationend', () => el.remove(), { once: true });
}

export class Lobby {
  private el: HTMLElement;
  private seats: Seat[];
  private room: HostRoom | null;
  private first = true;

  constructor(
    root: HTMLElement,
    private cfg: LobbyConfig,
  ) {
    this.seats = cfg.seats.map((s) => (s.kind === 'me' ? { ...s, name: myName() } : { ...s }));
    this.room = cfg.room ?? null;
    if (this.room) this.listen(this.room);
    this.el = overlay(root);
    this.el.addEventListener('click', (e) => this.onClick(e));
    this.el.addEventListener('input', (e) => this.onInput(e));
    this.draw();
  }

  private listen(room: HostRoom) {
    room.seats = this.seats;
    room.onSeats = () => {
      this.seats = room.seats;
      sfx.ui();
      this.changed();
    };
    room.publish();
  }

  private changed() {
    this.cfg.onChange?.(this.seats);
    this.room?.publish();
    this.draw();
  }

  private onClick(e: Event) {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-act]');
    if (!b) return;
    const i = Number(b.dataset.seat);
    const seat = this.seats[i];
    switch (b.dataset.act) {
      case 'start':
        if (this.room?.waiting()) return;
        return this.start();
      case 'share':
        if (this.room) void navigator.share?.({ title: this.cfg.title, url: joinUrl(this.room.code) }).catch(() => {});
        return;
      case 'style':
        if (this.cfg.nextStyle) this.seats[i] = this.cfg.nextStyle(seat);
        break;
      case 'level':
        this.seats[i] = { ...seat, level: ((seat.level ?? 1) + 1) % 3 };
        break;
      case 'remove':
        this.seats.splice(i, 1);
        break;
      case 'ai':
        this.seats.push(this.cfg.newAi(this.seats));
        break;
      case 'phone':
        this.seats.push({ kind: 'phone', name: t('lobby.playerN', { n: this.seats.length + 1 }) });
        break;
      case 'online':
        this.seats.push({ kind: 'online', name: t('lobby.waiting') });
        if (!this.room) {
          this.room = new HostRoom(this.cfg.game, this.seats);
          this.listen(this.room);
        }
        break;
      default:
        return;
    }
    sfx.ui();
    // Nobody left to play online: no need for the room.
    if (this.room && !this.seats.some((s) => s.kind === 'online')) {
      this.room.close();
      this.room = null;
    }
    if (this.room) this.room.seats = this.seats;
    this.changed();
  }

  private onInput(e: Event) {
    const input = e.target as HTMLInputElement;
    const i = Number(input.dataset.seat);
    if (!this.seats[i]) return;
    this.seats[i] = { ...this.seats[i], name: input.value };
    if (this.seats[i].kind === 'me') setMyName(input.value.trim());
    this.cfg.onChange?.(this.seats);
    this.room?.publish();
  }

  private start() {
    // Empty names get a stand-in.
    this.seats = this.seats.map((s, i) => (s.name.trim() ? { ...s, name: s.name.trim() } : { ...s, name: s.kind === 'me' ? t('lobby.host') : t('lobby.playerN', { n: i + 1 }) }));
    if (this.room) {
      this.room.seats = this.seats;
      this.room.onSeats = undefined;
    }
    leave(this.el);
    this.cfg.onStart(this.seats, this.room);
  }

  /** Close without starting (a new game was asked for instead). */
  close() {
    this.room?.close();
    this.el.remove();
  }

  private row(seat: Seat, i: number) {
    const pawn = `<span class="lobby-pawn">${this.cfg.pawn(i)}</span>`;
    const remove = i > 0 && this.seats.length > 2 ? `<button type="button" class="lobby-remove" data-act="remove" data-seat="${i}" aria-label="${t('lobby.remove')}">×</button>` : '';
    let who: string;
    let chip = '';
    if (seat.kind === 'ai') {
      const txt = this.cfg.aiText(seat);
      who = this.cfg.nextStyle
        ? `<button type="button" class="lobby-who" data-act="style" data-seat="${i}"><b>${txt.name}</b><small>${txt.about}</small></button>`
        : `<span class="lobby-who"><b>${txt.name}</b><small>${txt.about}</small></span>`;
      chip = `<button type="button" class="lobby-chip" data-act="level" data-seat="${i}">${levelText(seat.level)}</button>`;
    } else if (seat.kind === 'online') {
      who = seat.client
        ? `<span class="lobby-who"><b>📱 ${esc(seat.name)}</b><small>${t('lobby.joined')}</small></span>`
        : `<span class="lobby-who waiting"><b>📡 ${t('lobby.waiting')}</b><small>${t('lobby.waitingSub')}</small></span>`;
    } else {
      const ph = seat.kind === 'me' ? t('lobby.yourName') : t('lobby.playerN', { n: i + 1 });
      who = `<span class="lobby-who"><input class="lobby-name" data-seat="${i}" value="${esc(seat.name)}" placeholder="${ph}" maxlength="16" autocomplete="off" enterkeyhint="done" /><small>${seat.kind === 'me' ? t('lobby.youSub') : t('lobby.phoneSub')}</small></span>`;
    }
    return `<li class="lobby-row" data-kind="${seat.kind}" style="--i:${i}">${pawn}${who}${chip}${remove}</li>`;
  }

  private draw() {
    // Keep typing where it was if a redraw happens meanwhile (someone joined).
    const focused = this.el.querySelector<HTMLInputElement>('input:focus');
    const keep = focused ? { seat: focused.dataset.seat, at: focused.selectionStart } : null;
    const n = this.seats.length;
    const room = this.room;
    const full = n >= this.cfg.max;
    const waiting = room?.waiting() ?? 0;
    this.el.classList.toggle('still', !this.first);
    this.first = false;
    this.el.innerHTML = `<div class="lobby-card"><h2>${this.cfg.title}</h2>
      <ol>${this.seats.map((s, i) => this.row(s, i)).join('')}</ol>
      ${
        full
          ? ''
          : `<div class="lobby-add" style="--i:${n}">
        <button type="button" data-act="ai">+ ${t('lobby.addAi')}</button>
        <button type="button" data-act="phone">+ ${t('lobby.addPhone')}</button>
        <button type="button" data-act="online">+ ${t('lobby.addOnline')}</button></div>`
      }
      ${
        room
          ? `<div class="lobby-share" style="--i:${n}"><div class="lobby-qr">${qrSvg(joinUrl(room.code))}</div>
        <div class="lobby-code"><small>${t('lobby.code')}</small><b>${showCode(room.code)}</b><small>${t('lobby.scan')}</small>
        ${'share' in navigator ? `<button type="button" class="lobby-chip" data-act="share">${t('lobby.shareLink')}</button>` : ''}</div></div>`
          : ''
      }
      ${this.cfg.tip ? `<p class="lobby-tip" style="--i:${n}">${this.cfg.tip}</p>` : ''}
      <button type="button" class="btn primary" data-act="start" style="--i:${n + 1}"${waiting ? ' disabled' : ''}>${waiting ? t('lobby.waitingFor', { n: waiting }) : t('lobby.start')}</button></div>`;
    if (keep) {
      const input = this.el.querySelector<HTMLInputElement>(`input[data-seat="${keep.seat}"]`);
      input?.focus();
      if (keep.at !== null) input?.setSelectionRange(keep.at, keep.at);
    }
  }
}

/** A guest's view of the lobby: who's in, and waiting for the host to start. */
export class GuestLobby {
  private el: HTMLElement;
  private first = true;

  constructor(
    root: HTMLElement,
    private room: GuestRoom,
    private pawn: (i: number) => string,
    private aiText: (seat: Seat) => { name: string; about: string },
    onLeave: () => void,
  ) {
    this.el = overlay(root);
    this.el.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).closest('[data-act="leave"]')) onLeave();
    });
    this.draw(room.last);
  }

  draw(m: RoomMsg | null) {
    this.el.classList.toggle('still', !this.first);
    this.first = false;
    const seats = m?.seats ?? [];
    const status = !m ? t('lobby.connecting', { code: showCode(this.room.code) }) : m.you === null ? t('lobby.noRoom') : t('lobby.hostStarts', { name: esc(seats[0]?.name || t('lobby.host')) });
    const rows = seats
      .map((s, i) => {
        const txt =
          s.kind === 'ai'
            ? this.aiText(s)
            : s.kind === 'online' && !s.client
              ? { name: `📡 ${t('lobby.waiting')}`, about: t('lobby.waitingSub') }
              : { name: `${s.kind === 'online' ? '📱 ' : ''}${esc(s.name || t('lobby.host'))}`, about: i === m?.you ? t('lobby.youSub') : t('lobby.human') };
        return `<li class="lobby-row${i === m?.you ? ' you' : ''}" style="--i:${i}"><span class="lobby-pawn">${this.pawn(i)}</span><span class="lobby-who"><b>${txt.name}</b><small>${txt.about}</small></span>${s.kind === 'ai' ? `<span class="lobby-chip">${levelText(s.level)}</span>` : ''}</li>`;
      })
      .join('');
    this.el.innerHTML = `<div class="lobby-card"><h2>${t('lobby.joining')}</h2>
      ${rows ? `<ol>${rows}</ol>` : ''}
      <p class="lobby-status"><span class="lobby-dots" aria-hidden="true"></span>${status}</p>
      <button type="button" class="btn" data-act="leave" style="--i:${seats.length}">${t('lobby.leave')}</button></div>`;
  }

  close() {
    leave(this.el);
  }
}
