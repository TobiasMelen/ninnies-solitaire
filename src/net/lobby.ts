import { askToNotify } from '../ui/notify';
import { type GameId, store } from '../core/game';
import { t } from '../i18n';
import { sfx } from '../ui/feedback';
import { qrSvg } from '../ui/qr';
import { type GuestRoom, HostRoom, type RoomMsg, type Seat, joinUrl } from './room';

/**
 * Who's playing, before a game starts: you, then everyone else, each one a computer player, a
 * friend taking turns on this phone, or someone who joined from their own phone. The table is
 * open from the moment the lobby shows: it's listed on other phones' start screens, and its QR
 * code opens it straight away. Shared by the games that can be played together.
 */

const NAME_KEY = 'ninnies.name';
export const myName = () => store.get<string>(NAME_KEY) ?? '';
export const setMyName = (name: string) => store.set(NAME_KEY, name);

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
  /**
   * A table of a fixed size: the seats are always there (computer players until people take
   * them), nobody is added or removed, and a guest taken out is replaced by a computer player.
   */
  fixed?: boolean;
  /** Friends taking turns on this phone (off for games with hidden hands). */
  phone?: boolean;
  /** Seats changed (the table behind may want to show them). */
  onChange?(seats: Seat[]): void;
  onStart(seats: Seat[], room: HostRoom | null): void;
}

export const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
const levelText = (level = 1) => t((['level.easy', 'level.medium', 'level.hard'] as const)[level] ?? 'level.medium');
/** "Tobias's table", or just "Your table" without a name. */
export const tableName = (host: string) => (host.trim() ? t('lobby.tableOf', { name: esc(host.trim()) }) : t('lobby.yourTable'));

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
  private room: HostRoom;
  private first = true;

  constructor(
    root: HTMLElement,
    private cfg: LobbyConfig,
  ) {
    this.seats = cfg.seats.map((s) => (s.kind === 'me' ? { ...s, name: myName() } : { ...s }));
    this.room = cfg.room ?? new HostRoom(cfg.game, this.seats, cfg.max);
    this.room.seats = this.seats;
    if (cfg.fixed) this.room.fixed = (seats) => cfg.newAi(seats);
    this.room.list(true);
    this.room.onSeats = () => {
      this.seats = this.room.seats;
      this.room.relist();
      sfx.ui();
      this.cfg.onChange?.(this.seats);
      this.draw();
    };
    this.room.onStatus = () => this.draw();
    this.room.publish();
    this.el = overlay(root);
    this.el.addEventListener('click', (e) => this.onClick(e));
    this.el.addEventListener('input', (e) => this.onInput(e));
    this.draw();
  }

  private changed() {
    this.room.seats = this.seats;
    this.cfg.onChange?.(this.seats);
    this.room.publish();
    this.room.relist();
    this.draw();
  }

  private onClick(e: Event) {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-act]');
    if (!b) return;
    const i = Number(b.dataset.seat);
    const seat = this.seats[i];
    switch (b.dataset.act) {
      case 'start':
        return this.start();
      case 'share':
        void navigator.share?.({ title: this.cfg.title, url: joinUrl(this.cfg.game, this.room.code) }).catch(() => {});
        return;
      case 'qr':
        // The QR code, big enough to scan from across the table (tap again to put it away).
        this.el.querySelector('.lobby-card')!.classList.toggle('qr-big');
        sfx.ui();
        return;
      case 'style':
        if (this.cfg.nextStyle) this.seats[i] = this.cfg.nextStyle(seat);
        break;
      case 'level':
        this.seats[i] = { ...seat, level: ((seat.level ?? 1) + 1) % 3 };
        break;
      case 'remove':
        this.room.remove(i);
        break;
      case 'ai':
        this.seats.push(this.cfg.newAi(this.seats));
        break;
      case 'phone':
        this.seats.push({ kind: 'phone', name: '' });
        break;
      default:
        return;
    }
    sfx.ui();
    this.changed();
  }

  private onInput(e: Event) {
    const input = e.target as HTMLInputElement;
    const i = Number(input.dataset.seat);
    if (!this.seats[i]) return;
    this.seats[i] = { ...this.seats[i], name: input.value };
    this.room.seats = this.seats;
    if (this.seats[i].kind === 'me') {
      setMyName(input.value.trim());
      this.el.querySelector('.lobby-table')!.innerHTML = tableName(input.value);
    }
    this.cfg.onChange?.(this.seats);
    this.room.publish();
    this.room.relist();
  }

  private start() {
    // Empty names get a stand-in.
    this.seats = this.seats.map((s, i) => (s.name.trim() ? { ...s, name: s.name.trim() } : { ...s, name: s.kind === 'me' ? t('lobby.host') : t('lobby.playerN', { n: i + 1 }) }));
    this.room.seats = this.seats;
    this.room.onSeats = undefined;
    this.room.onStatus = undefined;
    this.room.list(false);
    // Nobody joined: no need to keep the line open.
    const online = this.seats.some((s) => s.kind === 'online');
    if (!online) this.room.close();
    else askToNotify();
    leave(this.el);
    this.cfg.onStart(this.seats, online ? this.room : null);
  }

  /** Close without starting (a new game was asked for instead). */
  close() {
    this.room.close();
    this.el.remove();
  }

  private row(seat: Seat, i: number) {
    const pawn = `<span class="lobby-pawn">${this.cfg.pawn(i)}</span>`;
    const remove = i > 0 && (this.cfg.fixed ? seat.kind === 'online' : this.seats.length > 2) ? `<button type="button" class="lobby-remove" data-act="remove" data-seat="${i}" aria-label="${t('lobby.remove')}">×</button>` : '';
    let who: string;
    let chip = '';
    if (seat.kind === 'ai') {
      const txt = this.cfg.aiText(seat);
      who = this.cfg.nextStyle
        ? `<button type="button" class="lobby-who" data-act="style" data-seat="${i}"><b>${txt.name}</b><small>${txt.about}</small></button>`
        : `<span class="lobby-who"><b>${txt.name}</b><small>${txt.about}</small></span>`;
      chip = `<button type="button" class="lobby-chip" data-act="level" data-seat="${i}">${levelText(seat.level)}</button>`;
    } else if (seat.kind === 'online') {
      who = `<span class="lobby-who"><b>${esc(seat.name)}</b><small>📱 ${t('lobby.joined')}</small></span>`;
    } else {
      const ph = seat.kind === 'me' ? t('lobby.yourName') : t('lobby.playerN', { n: i + 1 });
      who = `<span class="lobby-who"><input class="lobby-name" data-seat="${i}" value="${esc(seat.name)}" placeholder="${ph}" maxlength="16" autocomplete="off" enterkeyhint="done" /><small>${seat.kind === 'me' ? t('lobby.youSub') : t('lobby.phoneSub')}</small></span>`;
    }
    return `<li class="lobby-row${seat.kind === 'online' ? ' arrived' : ''}" data-kind="${seat.kind}" style="--i:${i}">${pawn}${who}${chip}${remove}</li>`;
  }

  private draw() {
    // Keep typing where it was if a redraw happens meanwhile (someone joined).
    const focused = this.el.querySelector<HTMLInputElement>('input:focus');
    const keep = focused ? { seat: focused.dataset.seat, at: focused.selectionStart } : null;
    const n = this.seats.length;
    const room = this.room;
    const full = this.cfg.fixed ? !this.seats.some((s) => s.kind === 'ai') : n >= this.cfg.max;
    const big = this.el.querySelector('.lobby-card.qr-big') !== null;
    this.el.classList.toggle('still', !this.first);
    this.first = false;
    const share = `<div class="lobby-share${room.up ? '' : ' down'}" style="--i:0">
        <button type="button" class="lobby-qr" data-act="qr" aria-label="${t('lobby.bigQr')}">${qrSvg(joinUrl(this.cfg.game, room.code))}</button>
        <div class="lobby-open"><b class="lobby-table">${tableName(this.seats[0]?.name ?? '')}</b>
        <small>${room.up ? (full ? t('lobby.full') : t('lobby.open')) : t('lobby.offline')}</small></div></div>
        <div class="lobby-bigqr" data-act="qr"><div class="lobby-bigqr-code">${qrSvg(joinUrl(this.cfg.game, room.code))}</div>
        <b>${tableName(this.seats[0]?.name ?? '')}</b><small>${t('lobby.scanHint')}</small>
        ${'share' in navigator ? `<button type="button" class="lobby-chip" data-act="share">${t('lobby.shareLink')}</button>` : ''}</div>`;
    this.el.innerHTML = `<div class="lobby-card${big ? ' qr-big' : ''}"><h2>${this.cfg.title}</h2>${share}
      <ol>${this.seats.map((s, i) => this.row(s, i)).join('')}</ol>
      ${
        n >= this.cfg.max || this.cfg.fixed
          ? ''
          : `<div class="lobby-add${this.cfg.phone === false ? ' one' : ''}" style="--i:${n}">
        <button type="button" data-act="ai">+ ${t('lobby.addAi')}</button>
        ${this.cfg.phone === false ? '' : `<button type="button" data-act="phone">+ ${t('lobby.addPhone')}</button>`}</div>`
      }
      ${this.cfg.tip ? `<p class="lobby-tip" style="--i:${n}">${this.cfg.tip}</p>` : ''}
      <button type="button" class="btn primary" data-act="start" style="--i:${n + 1}">${t('lobby.start')}</button></div>`;
    if (keep) {
      const input = this.el.querySelector<HTMLInputElement>(`input[data-seat="${keep.seat}"]`);
      input?.focus();
      if (keep.at !== null) input?.setSelectionRange(keep.at, keep.at);
    }
  }
}

/** A guest's view of the lobby: who's in (your own name can be changed), waiting for the host to start. */
export class GuestLobby {
  private el: HTMLElement;
  private first = true;
  private renaming = 0;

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
    this.el.addEventListener('input', (e) => {
      const name = (e.target as HTMLInputElement).value.trim().slice(0, 16);
      clearTimeout(this.renaming);
      if (!name) return;
      this.renaming = window.setTimeout(() => {
        setMyName(name);
        this.room.rename(name);
      }, 500);
    });
    // Once you've finished typing, show the table as it is.
    this.el.addEventListener('focusout', () => window.setTimeout(() => this.draw(this.room.last), 0));
    this.draw(room.last);
  }

  draw(m: RoomMsg | null) {
    // Don't redraw under someone typing their name.
    if (this.el.querySelector('input:focus')) return;
    this.el.classList.toggle('still', !this.first);
    this.first = false;
    const seats = m?.seats ?? [];
    const host = seats[0]?.name ?? '';
    const status = !m ? t('lobby.connecting') : m.you === null ? t('lobby.noRoom') : t('lobby.hostStarts', { name: esc(host || t('lobby.host')) });
    const rows = seats
      .map((s, i) => {
        const mine = i === m?.you;
        const txt =
          s.kind === 'ai'
            ? this.aiText(s)
            : { name: esc(s.name || (i ? t('lobby.playerN', { n: i + 1 }) : t('lobby.host'))), about: s.kind === 'online' ? `📱 ${t('lobby.joined')}` : t('lobby.human') };
        const who = mine
          ? `<span class="lobby-who"><input class="lobby-name" value="${esc(s.name)}" placeholder="${t('lobby.yourName')}" maxlength="16" autocomplete="off" enterkeyhint="done" /><small>${t('lobby.youSub')}</small></span>`
          : `<span class="lobby-who"><b>${txt.name}</b><small>${txt.about}</small></span>`;
        return `<li class="lobby-row${mine ? ' you' : ''}" style="--i:${i}"><span class="lobby-pawn">${this.pawn(i)}</span>${who}${s.kind === 'ai' ? `<span class="lobby-chip">${levelText(s.level)}</span>` : ''}</li>`;
      })
      .join('');
    this.el.innerHTML = `<div class="lobby-card"><h2>${m ? tableName(host) : t('lobby.joining')}</h2>
      ${rows ? `<ol>${rows}</ol>` : ''}
      <p class="lobby-status"><span class="lobby-dots" aria-hidden="true"></span>${status}</p>
      <button type="button" class="btn" data-act="leave" style="--i:${seats.length}">${t('lobby.leave')}</button></div>`;
  }

  close() {
    leave(this.el);
  }
}
