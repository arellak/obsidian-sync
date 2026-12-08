import type { WebSocket } from "ws";
import type { ServerEvent } from "@vault-sync/shared";

interface Subscriber {
  socket: WebSocket;
  vaultId: string;
  userId: string;
  deviceId: string;
}

const PING_INTERVAL_MS = 30_000;

/** Fan-out of "this vault changed" notifications to connected devices. */
export class Hub {
  private readonly byVault = new Map<string, Set<Subscriber>>();
  private readonly timer: NodeJS.Timeout;

  constructor() {
    // Application-level pings let clients notice dead connections and keep
    // reverse proxies from closing idle ones.
    this.timer = setInterval(() => this.broadcast({ type: "ping" }), PING_INTERVAL_MS);
    this.timer.unref();
  }

  add(subscriber: Subscriber): () => void {
    let set = this.byVault.get(subscriber.vaultId);
    if (!set) {
      set = new Set();
      this.byVault.set(subscriber.vaultId, set);
    }
    set.add(subscriber);
    return () => {
      set.delete(subscriber);
      if (set.size === 0 && this.byVault.get(subscriber.vaultId) === set) this.byVault.delete(subscriber.vaultId);
    };
  }

  publish(vaultId: string, event: ServerEvent): void {
    const set = this.byVault.get(vaultId);
    if (!set) return;
    const message = JSON.stringify(event);
    for (const subscriber of set) send(subscriber.socket, message);
  }

  /** Closes the live connections of revoked devices. */
  disconnect(match: (subscriber: { userId: string; deviceId: string }) => boolean, code: number, reason: string): void {
    for (const set of this.byVault.values()) {
      for (const subscriber of set) {
        if (match(subscriber)) subscriber.socket.close(code, reason);
      }
    }
  }

  get connectionCount(): number {
    let count = 0;
    for (const set of this.byVault.values()) count += set.size;
    return count;
  }

  close(): void {
    clearInterval(this.timer);
    for (const set of this.byVault.values()) {
      for (const subscriber of set) subscriber.socket.close(1001, "server shutting down");
    }
    this.byVault.clear();
  }

  private broadcast(event: ServerEvent): void {
    const message = JSON.stringify(event);
    for (const set of this.byVault.values()) {
      for (const subscriber of set) send(subscriber.socket, message);
    }
  }
}

function send(socket: WebSocket, message: string): void {
  if (socket.readyState === socket.OPEN) socket.send(message);
}
