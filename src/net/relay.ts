/**
 * Messages between phones through Piping Server (ppng.io), a free public relay: a POST to a path
 * waits until someone GETs the same path, and hands its body over. Nothing is stored, so both
 * ends must be there; a path takes one sender at a time (a second one is turned away with 400).
 *
 * Each direction of a conversation is one path: the sender posts its messages there one after
 * another, the receiver keeps collecting.
 */

const BASE = 'https://ppng.io/ninnies-v1/';
const RETRY = 1200;
/**
 * A request can hang without ever failing (a phone that slept, a network that changed under it),
 * so none waits longer than this before it's dropped and made again.
 */
const GET_MS = 40000;
const POST_MS = 30000;

/** `signal`, and also aborted after `ms`; `done()` lets the timer go. */
function timed(signal: AbortSignal, ms: number) {
  const c = new AbortController();
  const stop = () => c.abort();
  const id = window.setTimeout(stop, ms);
  if (signal.aborted) c.abort();
  else signal.addEventListener('abort', stop, { once: true });
  return {
    signal: c.signal,
    done: () => {
      clearTimeout(id);
      signal.removeEventListener('abort', stop);
    },
  };
}

const wait = (ms: number, signal: AbortSignal) =>
  new Promise<void>((done) => {
    const id = window.setTimeout(done, ms);
    signal.addEventListener('abort', () => (clearTimeout(id), done()), { once: true });
  });

/** Hand `body` to whoever collects `path`. Resolves once it's been collected; 400 means busy. */
export async function post(path: string, body: unknown, signal: AbortSignal, ms = POST_MS): Promise<'sent' | 'busy'> {
  const t = timed(signal, ms);
  try {
    // A text body keeps this a simple request: no CORS preflight.
    const r = await fetch(BASE + path, { method: 'POST', body: JSON.stringify(body), signal: t.signal, cache: 'no-store' });
    if (r.status === 400) return 'busy';
    if (!r.ok) throw new Error(`relay ${r.status}`);
    // The reply streams while the receiver reads; it ends once they have it all.
    await r.text();
    return 'sent';
  } finally {
    t.done();
  }
}

/** Wait for a message on `path`. */
export async function get<T>(path: string, signal: AbortSignal, ms = GET_MS): Promise<T> {
  const t = timed(signal, ms);
  try {
    const r = await fetch(BASE + path, { signal: t.signal, cache: 'no-store' });
    if (!r.ok) throw new Error(`relay ${r.status}`);
    return JSON.parse(await r.text()) as T;
  } finally {
    t.done();
  }
}

/**
 * Messages out along one path, one at a time. With `latest`, only the newest waiting message is
 * kept (for snapshots, where older ones are no use once there's a newer one).
 *
 * "Sent" only means someone collected it, and a phone that's just slept or lost its signal may
 * still have collected it into nothing. So nothing here counts on every message arriving: the
 * room above numbers what matters and sends it again until it's confirmed.
 */
export class Outbox {
  private queue: unknown[] = [];
  private busy = false;
  private stop = new AbortController();
  /** When the message at the front first went out, so a stuck one can be noticed. */
  private sentAt = 0;

  constructor(
    private path: string,
    private latest = false,
  ) {}

  send(msg: unknown) {
    if (this.latest) this.queue = [msg];
    else this.queue.push(msg);
    void this.pump();
  }

  /** Something has been waiting to be collected for this long (ms); 0 when nothing is. */
  stuckFor() {
    return this.busy ? performance.now() - this.sentAt : 0;
  }

  /** Nothing waiting to go. */
  get idle() {
    return !this.busy && !this.queue.length;
  }

  close() {
    this.stop.abort();
    this.queue = [];
  }

  private async pump() {
    if (this.busy) return;
    this.busy = true;
    const signal = this.stop.signal;
    this.sentAt = performance.now();
    while (this.queue.length && !signal.aborted) {
      const msg = this.queue[0];
      try {
        if ((await post(this.path, msg, signal)) === 'sent') {
          // Leave anything newer that arrived meanwhile.
          if (this.queue[0] === msg) this.queue.shift();
          this.sentAt = performance.now();
          continue;
        }
      } catch {
        /* dropped: try again */
      }
      await wait(RETRY, signal);
    }
    this.busy = false;
  }
}

/** Messages in along one path, handed to `on` as they come until closed. */
export class Inbox {
  private stop = new AbortController();
  /** When the last message arrived. */
  heardAt = performance.now();

  constructor(path: string, on: (msg: unknown) => void) {
    void this.listen(path, on);
  }

  close() {
    this.stop.abort();
  }

  private async listen(path: string, on: (msg: unknown) => void) {
    const signal = this.stop.signal;
    while (!signal.aborted) {
      try {
        const msg = await get(path, signal);
        this.heardAt = performance.now();
        if (!signal.aborted) on(msg);
      } catch {
        if (!signal.aborted) await wait(RETRY, signal);
      }
    }
  }
}

/** Keep collecting from one fixed path (for join requests, which anyone may send). */
export function listen(path: string, on: (msg: unknown) => void): () => void {
  const stop = new AbortController();
  void (async () => {
    while (!stop.signal.aborted) {
      try {
        on(await get(path, stop.signal));
      } catch {
        if (!stop.signal.aborted) await wait(RETRY, stop.signal);
      }
    }
  })();
  return () => stop.abort();
}

/** Send one message to a shared path, waiting a moment and trying again while others are using it. */
export async function knock(path: string, body: unknown, signal: AbortSignal) {
  while (!signal.aborted) {
    try {
      if ((await post(path, body, signal)) === 'sent') return;
    } catch {
      /* dropped */
    }
    await wait(300 + Math.random() * 900, signal);
  }
}

/**
 * Keep offering `body()` on a shared path until stopped: each time someone collects it, offer it
 * again a moment later (fresh, so it's never stale for long). `up` says whether the relay answers.
 */
export function offer(path: string, body: () => unknown, up: (ok: boolean) => void): () => void {
  const stop = new AbortController();
  void (async () => {
    while (!stop.signal.aborted) {
      // Give up on an offer nobody takes within a while, and make a fresh one.
      const turn = new AbortController();
      const timer = window.setTimeout(() => turn.abort(), 10000);
      const quit = () => turn.abort();
      stop.signal.addEventListener('abort', quit, { once: true });
      let pause = 1500;
      try {
        const r = await post(path, body(), turn.signal);
        up(true);
        // Someone else is on the path: try again soon.
        if (r === 'busy') pause = 300 + Math.random() * 700;
      } catch {
        if (!turn.signal.aborted) {
          up(false);
          pause = RETRY * 2;
        } else pause = 0;
      }
      clearTimeout(timer);
      stop.signal.removeEventListener('abort', quit);
      if (pause) await wait(pause, stop.signal);
    }
  })();
  return () => stop.abort();
}
