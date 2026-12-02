/**
 * Cross-document session sharing for the embedded console (DESIGN §4.3).
 *
 * Every DSH right-sidebar tab mounts its own iframe at the gateway origin, and
 * each document used to unlock on its own: the session Bearer token lives only
 * in the memory of the document that typed the password. Those documents
 * nevertheless share the gateway origin, so a BroadcastChannel scoped to that
 * origin — and to the top-level site's storage partition — can hand the token
 * to sibling console documents. The DSH page is another origin: it can neither
 * send nor listen on this channel.
 *
 * The channel carries the session token and lock notices only. Nothing is
 * persisted: no localStorage, sessionStorage, IndexedDB, cookie, or URL ever
 * holds the token (DESIGN §4.3 / §8.1). When the gateway locks, the document
 * that locked it broadcasts `closed` and every sibling drops its token.
 */

/** Channel name; also the `source` tag that keeps foreign messages out. */
const CHANNEL_NAME = 'sag-console-session';
const SOURCE = CHANNEL_NAME;

/** How long a document waits for a sibling to hand over its session. */
const DEFAULT_ADOPT_TIMEOUT_MS = 1500;
/** Bound the token echoed back from a sibling document. */
const MAX_TOKEN_LENGTH = 4096;

export type SessionClosedReason = 'locked' | 'invalid';

export interface SessionTransport {
  postMessage(message: unknown): void;
  subscribe(listener: (message: unknown) => void): () => void;
  close(): void;
}

export interface SessionBusHooks {
  /** The in-memory session token of this document, or null. */
  getToken(): string | null;
  /** Adopt or drop the in-memory session token of this document. */
  setToken(token: string | null): void;
  /** The gateway was locked (or the shared session died) elsewhere. */
  onClosed?: (reason: SessionClosedReason) => void;
  /** A sibling document handed over a usable session. */
  onAdopted?: (token: string) => void;
}

interface TokenMessage {
  source: string;
  type: 'token';
  token: string;
}

interface AskMessage {
  source: string;
  type: 'ask';
}

interface ClosedMessage {
  source: string;
  type: 'closed';
  reason: SessionClosedReason;
}

type SessionMessage = TokenMessage | AskMessage | ClosedMessage;

function isSessionMessage(value: unknown): value is SessionMessage {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  if (record.source !== SOURCE) return false;
  if (record.type === 'ask') return true;
  if (record.type === 'closed') {
    return record.reason === 'locked' || record.reason === 'invalid';
  }
  if (record.type === 'token') {
    return (
      typeof record.token === 'string' &&
      record.token.length > 0 &&
      record.token.length <= MAX_TOKEN_LENGTH
    );
  }
  return false;
}

interface Waiter {
  resolve: (token: string | null) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Session hand-over over one transport. The class is transport-agnostic so the
 * test suite can drive two buses through an in-process pair of channels.
 */
export class SessionBus {
  readonly #transport: SessionTransport;
  readonly #hooks: SessionBusHooks;
  #waiters: Waiter[] = [];
  #unsubscribe: (() => void) | null = null;

  constructor(transport: SessionTransport, hooks: SessionBusHooks) {
    this.#transport = transport;
    this.#hooks = hooks;
  }

  /** Listen on the channel. Safe to call once; later calls are no-ops. */
  start(): void {
    if (this.#unsubscribe !== null) return;
    this.#unsubscribe = this.#transport.subscribe((message) => {
      this.#receive(message);
    });
  }

  stop(): void {
    if (this.#unsubscribe !== null) {
      this.#unsubscribe();
      this.#unsubscribe = null;
    }
    for (const waiter of this.#waiters) {
      clearTimeout(waiter.timer);
      waiter.resolve(null);
    }
    this.#waiters = [];
    this.#transport.close();
  }

  /**
   * Ask siblings for a session and return it, or null when nobody answered in
   * time. A document that unlocked later broadcasts `token`, which resolves a
   * pending adopt as well; a plain boot-time call therefore races the timeout.
   */
  adopt(timeoutMs: number = DEFAULT_ADOPT_TIMEOUT_MS): Promise<string | null> {
    const current = this.#hooks.getToken();
    if (current !== null) return Promise.resolve(current);

    return new Promise<string | null>((resolve) => {
      const waiter: Waiter = {
        resolve,
        timer: setTimeout(() => {
          this.#waiters = this.#waiters.filter((item) => item !== waiter);
          resolve(null);
        }, timeoutMs),
      };
      this.#waiters.push(waiter);
      this.#transport.postMessage({ source: SOURCE, type: 'ask' } satisfies AskMessage);
    });
  }

  /**
   * Publish the session this document holds so later documents (and documents
   * still sitting on the unlock screen) can adopt it instead of unlocking.
   */
  announce(): void {
    const token = this.#hooks.getToken();
    if (token === null) return;
    this.#transport.postMessage({
      source: SOURCE,
      type: 'token',
      token,
    } satisfies TokenMessage);
  }

  /** Drop the local session and tell siblings the gateway is gone/locked. */
  close(reason: SessionClosedReason): void {
    this.#hooks.setToken(null);
    this.#transport.postMessage({
      source: SOURCE,
      type: 'closed',
      reason,
    } satisfies ClosedMessage);
  }

  #receive(message: unknown): void {
    if (!isSessionMessage(message)) return;

    if (message.type === 'token') {
      // Keep the session already held: two valid tokens must not overwrite each
      // other, or an adopting document would loop announcements forever.
      if (this.#hooks.getToken() !== null) return;
      this.#grant(message.token);
      return;
    }

    if (message.type === 'ask') {
      this.announce();
      return;
    }

    this.#hooks.setToken(null);
    this.#hooks.onClosed?.(message.reason);
  }

  #grant(token: string): void {
    this.#hooks.setToken(token);
    const waiters = this.#waiters;
    this.#waiters = [];
    for (const waiter of waiters) {
      clearTimeout(waiter.timer);
      waiter.resolve(token);
    }
    this.#hooks.onAdopted?.(token);
    // A document that adopted becomes a holder itself, so a later document can
    // still find the session after the original holder's iframe went away.
    this.announce();
  }
}

/**
 * Browser transport: a `BroadcastChannel` at the gateway origin. Returns null
 * when the API is unavailable (older browsers, or a document without a
 * broadcast scope) so callers keep today's per-document unlock behaviour.
 */
export function createBroadcastTransport(
  name: string = CHANNEL_NAME,
): SessionTransport | null {
  if (typeof BroadcastChannel !== 'function') return null;
  let channel: BroadcastChannel;
  try {
    channel = new BroadcastChannel(name);
  } catch {
    return null;
  }
  return {
    postMessage(message: unknown): void {
      try {
        channel.postMessage(message);
      } catch {
        // A closed channel is a no-op: session sharing is best effort.
      }
    },
    subscribe(listener: (message: unknown) => void): () => void {
      const handler = (event: MessageEvent): void => {
        listener(event.data);
      };
      channel.addEventListener('message', handler);
      return () => {
        channel.removeEventListener('message', handler);
      };
    },
    close(): void {
      try {
        channel.close();
      } catch {
        // Already closed.
      }
    },
  };
}
