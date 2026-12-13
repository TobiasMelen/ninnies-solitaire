import { t } from '../i18n';

/**
 * "Your turn" when the app isn't in front of you (another tab, another app, the screen off a
 * moment), for games played online. It shows for a little while, then clears itself, and clears
 * at once when you come back. Asking for permission needs a tap, so it's asked when you start or
 * join a game with others online.
 */

const TAG = 'ninnies-turn';
/** How long the notification stays up. */
const SHOW_MS = 12000;

const supported = () => typeof window !== 'undefined' && 'Notification' in window;

/** Ask (once, from a tap) whether we may notify you. */
export function askToNotify() {
  if (!supported() || Notification.permission !== 'default') return;
  void Notification.requestPermission().catch(() => {});
}

const away = () => document.visibilityState !== 'visible' || !document.hasFocus();

async function clear() {
  const reg = await navigator.serviceWorker?.getRegistration().catch(() => undefined);
  (await reg?.getNotifications({ tag: TAG }).catch(() => []))?.forEach((n) => n.close());
  shown?.close();
  shown = null;
}
let shown: Notification | null = null;

/** It's your turn in `game`: say so, if you're not looking. */
export async function notifyTurn(game: string) {
  if (!supported() || Notification.permission !== 'granted' || !away()) return;
  const title = t('notify.turn');
  const opts: NotificationOptions = { body: game, tag: TAG, icon: 'icon-180.png', badge: 'icon-180.png' };
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    if (reg) await reg.showNotification(title, { ...opts, renotify: true } as NotificationOptions);
    else shown = new Notification(title, opts);
  } catch {
    return;
  }
  window.setTimeout(() => void clear(), SHOW_MS);
}

if (supported()) {
  const back = () => !away() && void clear();
  document.addEventListener('visibilitychange', back);
  window.addEventListener('focus', back);
}
