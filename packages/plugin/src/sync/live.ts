import { WS_CLOSE_NOT_FOUND, WS_CLOSE_UNAUTHORIZED, type ClientEvent, type ServerEvent } from "@vault-sync/shared";

export interface LiveOptions {
  /** WebSocket URL of the vault's event stream, or null when not configured. */
  url: () => string | null;
  token: () => string | null;
  /** Another device changed the vault, or the connection was (re)established and changes may have been missed. */
  onChange: (event: { seq: number; deviceId: string | null; reconnected: boolean }) => void;
  onStatus?: (connected: boolean) => void;
}

const MIN_RETRY_MS = 1_000;
const MAX_RETRY_MS = 60_000;
/** The server pings every 30 seconds. Longer silence means the connection is dead. */
const SILENCE_TIMEOUT_MS = 75_000;

/**
 * Keeps a WebSocket open to the server so changes made on other devices
 * arrive within a second instead of at the next scheduled sync. Purely an
 * accelerator: if it cannot connect, periodic syncing still works.
 */
export class LiveConnection {
  private readonly options: LiveOptions;
  private socket: WebSocket | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private watchdog: ReturnType<typeof setTimeout> | null = null;
  private attempts = 0;
  private started = false;
  private connected = false;

  constructor(options: LiveOptions) {
    this.options = options;
  }

  get isConnected(): boolean {
    return this.connected;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.attempts = 0;
    this.connect();
  }

  stop(): void {
    this.started = false;
    this.clearTimers();
    this.dropSocket();
    this.setConnected(false);
  }

  /** Reconnect now, for example after the app returns to the foreground. */
  restart(): void {
    this.stop();
    this.start();
  }

  private connect(): void {
    if (!this.started || this.socket) return;
    const url = this.options.url();
    const token = this.options.token();
    if (!url || !token || typeof WebSocket === "undefined") return;

    let socket: WebSocket;
    try {
      socket = new WebSocket(url);
    } catch {
      this.scheduleRetry();
      return;
    }
    this.socket = socket;

    socket.onopen = () => {
      const auth: ClientEvent = { type: "auth", token };
      socket.send(JSON.stringify(auth));
      this.armWatchdog();
    };
    socket.onmessage = (event) => {
      if (this.socket !== socket) return;
      this.armWatchdog();
      let message: ServerEvent;
      try {
        message = JSON.parse(String(event.data)) as ServerEvent;
      } catch {
        return;
      }
      if (message.type === "ready") {
        this.attempts = 0;
        this.setConnected(true);
        this.options.onChange({ seq: message.seq, deviceId: null, reconnected: true });
      } else if (message.type === "changed") {
        this.options.onChange({ seq: message.seq, deviceId: message.deviceId, reconnected: false });
      }
    };
    socket.onclose = (event) => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.clearTimers();
      this.setConnected(false);
      // Signed out or vault gone: retrying cannot help. The next regular sync
      // reports the problem to the user.
      if (event.code === WS_CLOSE_UNAUTHORIZED || event.code === WS_CLOSE_NOT_FOUND) return;
      this.scheduleRetry();
    };
    socket.onerror = () => {
      // A close event always follows.
    };
  }

  private scheduleRetry(): void {
    if (!this.started || this.retryTimer) return;
    const delay = Math.min(MAX_RETRY_MS, MIN_RETRY_MS * 2 ** this.attempts);
    this.attempts += 1;
    this.retryTimer = setTimeout(
      () => {
        this.retryTimer = null;
        this.connect();
      },
      delay / 2 + Math.random() * (delay / 2),
    );
  }

  private armWatchdog(): void {
    if (this.watchdog) clearTimeout(this.watchdog);
    this.watchdog = setTimeout(() => {
      this.watchdog = null;
      this.dropSocket();
      this.setConnected(false);
      this.scheduleRetry();
    }, SILENCE_TIMEOUT_MS);
  }

  private dropSocket(): void {
    const socket = this.socket;
    if (!socket) return;
    this.socket = null;
    socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
    try {
      socket.close();
    } catch {
      // Already closed.
    }
  }

  private clearTimers(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.watchdog) clearTimeout(this.watchdog);
    this.retryTimer = null;
    this.watchdog = null;
  }

  private setConnected(connected: boolean): void {
    if (this.connected === connected) return;
    this.connected = connected;
    this.options.onStatus?.(connected);
  }
}
