/**
 * Messages between phones through Piping Server (ppng.io), a free public relay: a POST to a path
 * waits until someone GETs the same path, and hands its body over. Nothing is stored, so both
 * ends must be there; a path takes one sender at a time (a second one is turned away with 400).
 *
 * Each direction of a conversation is a numbered run of paths (`…/0`, `…/1`, …): the sender
 * posts message n to path n, the receiver collects path n and moves on to n + 1. A dropped
 * connection is retried on the same number, so messages arrive once and in order.
 */

const BASE = 'https://ppng.io/ninnies-v1/';
const RETRY = 1200;

const wait = (ms: number, signal: AbortSignal) =>
  new Promise<void>((done) => {
    const id = window.setTimeout(done, ms);
    signal.addEventListener('abort', () => (clearTimeout(id), done()), { once: true });
  });

/** Hand `body` to whoever collects `path`. Resolves once it's been collected; 400 means busy. */
export async function post(path: string, body: unknown, signal: AbortSignal): Promise<'sent' | 'busy'> {
  // A text body keeps this a simple request: no CORS preflight.
  const r = await fetch(BASE + path, { method: 'POST', body: JSON.stringify(body), signal, cache: 'no-store' });
  if (r.status === 400) return 'busy';
  if (!r.ok) throw new Error(`relay ${r.status}`);
  // The reply streams while the receiver reads; it ends once they have it all.
  await r.text();
  return 'sent';
}

/** Wait for a message on `path`. */
export async function get<T>(path: string, signal: AbortSignal): Promise<T> {
  const r = await fetch(BASE + path, { signal, cache: 'no-store' });
  if (!r.ok) throw new Error(`relay ${r.status}`);
  return JSON.parse(await r.text()) as T;
}

/**
 * Messages out along a numbered run of paths, one at a time. With `latest`, only the newest
 * waiting message is kept (for snapshots, where older ones are no use once there's a newer one).
 */
export class Outbox {
  private queue: unknown[] = [];
  private seq = 0;
  private busy = false;
  private stop = new AbortController();
  /** When the message in flight went out, so a stuck one can be noticed. */
  sentAt = 0;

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

  close() {
    this.stop.abort();
    this.queue = [];
  }

  private async pump() {
    if (this.busy) return;
    this.busy = true;
    const signal = this.stop.signal;
    while (this.queue.length && !signal.aborted) {
      const msg = this.queue[0];
      this.sentAt = performance.now();
      try {
        const r = await post(`${this.path}/${this.seq}`, msg, signal);
        if (r === 'sent') {
          // Leave anything newer that arrived meanwhile.
          if (this.queue[0] === msg) this.queue.shift();
          this.seq++;
          continue;
        }
      } catch {
        /* dropped: try the same number again */
      }
      await wait(RETRY, signal);
    }
    this.busy = false;
  }
}

/** Messages in along a numbered run of paths, handed to `on` in order until closed. */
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
    for (let seq = 0; !signal.aborted; ) {
      try {
        const msg = await get(`${path}/${seq}`, signal);
        seq++;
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
