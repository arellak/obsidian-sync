import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client, startServer, type TestServer } from "./helpers.ts";

let server: TestServer;
let alice: Client;
let vaultId: string;
const sockets: WebSocket[] = [];

beforeEach(async () => {
  server = await startServer();
  alice = new Client(server.url);
  await alice.register("alice", "laptop");
  vaultId = (await alice.createVault()).id;
});
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.close();
  await server.close();
});

interface Connection {
  socket: WebSocket;
  next(): Promise<any>;
  closed: Promise<{ code: number }>;
}

function connect(vault: string): Promise<Connection> {
  const socket = new WebSocket(`${server.url.replace("http", "ws")}/api/vaults/${vault}/events`);
  sockets.push(socket);
  const queue: any[] = [];
  const waiters: Array<(value: any) => void> = [];
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data));
    const waiter = waiters.shift();
    if (waiter) waiter(message);
    else queue.push(message);
  });
  const closed = new Promise<{ code: number }>((resolve) => {
    socket.addEventListener("close", (event) => resolve({ code: event.code }));
  });
  return new Promise((resolve, reject) => {
    socket.addEventListener("error", () => reject(new Error("websocket error")));
    socket.addEventListener("open", () =>
      resolve({
        socket,
        closed,
        next: () => (queue.length > 0 ? Promise.resolve(queue.shift()) : new Promise((r) => waiters.push(r))),
      }),
    );
  });
}

describe("live events", () => {
  it("notifies connected devices when the vault changes", async () => {
    const phone = new Client(server.url);
    const phoneSession = await phone.login("alice", "phone");

    const connection = await connect(vaultId);
    connection.socket.send(JSON.stringify({ type: "auth", token: phone.token }));
    expect(await connection.next()).toEqual({ type: "ready", seq: 0 });

    const me = await alice.get("/api/auth/me");
    await alice.put(vaultId, "note.md", "hello");
    expect(await connection.next()).toEqual({ type: "changed", seq: 1, deviceId: me.body.device.id });
    expect(phoneSession.device.id).not.toBe(me.body.device.id);
  });

  it("closes connections that present a bad token", async () => {
    const connection = await connect(vaultId);
    connection.socket.send(JSON.stringify({ type: "auth", token: "vs_" + "x".repeat(43) }));
    expect((await connection.closed).code).toBe(4401);
  });

  it("closes connections that send something other than auth", async () => {
    const connection = await connect(vaultId);
    connection.socket.send("not json");
    expect((await connection.closed).code).toBe(4400);
  });

  it("does not let a user listen to someone else's vault", async () => {
    const bob = new Client(server.url);
    await bob.register("bob");
    const connection = await connect(vaultId);
    connection.socket.send(JSON.stringify({ type: "auth", token: bob.token }));
    expect((await connection.closed).code).toBe(4404);
  });

  it("sends nothing before authentication", async () => {
    const connection = await connect(vaultId);
    await alice.put(vaultId, "note.md", "hello");
    const outcome = await Promise.race([
      connection.next().then(() => "message"),
      new Promise((resolve) => setTimeout(() => resolve("silence"), 300)),
    ]);
    expect(outcome).toBe("silence");
    expect(server.app.ctx.hub.connectionCount).toBe(0);
  });

  it("drops the connection when the device is revoked", async () => {
    const phone = new Client(server.url);
    const phoneSession = await phone.login("alice", "phone");
    const connection = await connect(vaultId);
    connection.socket.send(JSON.stringify({ type: "auth", token: phone.token }));
    await connection.next();
    await alice.request("DELETE", `/api/devices/${phoneSession.device.id}`);
    expect((await connection.closed).code).toBe(4401);
  });
});
