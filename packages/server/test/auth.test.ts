import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hashPassword, verifyPassword } from "../src/passwords.ts";
import { Client, INVITE, PASSWORD, startServer, type TestServer } from "./helpers.ts";

let server: TestServer;
beforeEach(async () => {
  server = await startServer();
});
afterEach(async () => {
  await server.close();
});

describe("password hashing", () => {
  it("verifies the right password and rejects others", async () => {
    const hash = await hashPassword(PASSWORD);
    expect(hash.startsWith("scrypt$")).toBe(true);
    expect(hash).not.toContain(PASSWORD);
    expect(await verifyPassword(PASSWORD, hash)).toBe(true);
    expect(await verifyPassword(PASSWORD + "x", hash)).toBe(false);
    expect(await verifyPassword(PASSWORD, "garbage")).toBe(false);
  });

  it("salts every hash", async () => {
    expect(await hashPassword(PASSWORD)).not.toBe(await hashPassword(PASSWORD));
  });
});

describe("registration", () => {
  it("creates an account with a valid invite code", async () => {
    const client = new Client(server.url);
    const session = await client.register("alice");
    expect(session.user.username).toBe("alice");
    expect(session.token).toMatch(/^vs_/);
    const me = await client.get("/api/auth/me");
    expect(me.status).toBe(200);
    expect(me.body.user.username).toBe("alice");
  });

  it("rejects a wrong invite code", async () => {
    const reply = await new Client(server.url).post("/api/auth/register", {
      username: "mallory",
      password: PASSWORD,
      deviceName: "x",
      inviteCode: "not-the-invite-code",
    });
    expect(reply.status).toBe(403);
    expect(reply.body.error.code).toBe("invalid_invite_code");
  });

  it("is closed when no invite code is configured", async () => {
    const closed = await startServer({ inviteCode: null });
    try {
      const info = await new Client(closed.url).get("/api/info");
      expect(info.body.registration).toBe("closed");
      const reply = await new Client(closed.url).post("/api/auth/register", {
        username: "mallory",
        password: PASSWORD,
        deviceName: "x",
        inviteCode: INVITE,
      });
      expect(reply.status).toBe(403);
      expect(reply.body.error.code).toBe("registration_closed");
    } finally {
      await closed.close();
    }
  });

  it("rejects duplicate usernames regardless of case", async () => {
    await new Client(server.url).register("alice");
    const reply = await new Client(server.url).post("/api/auth/register", {
      username: "ALICE",
      password: PASSWORD,
      deviceName: "x",
      inviteCode: INVITE,
    });
    expect(reply.status).toBe(409);
    expect(reply.body.error.code).toBe("username_taken");
  });

  it.each([
    ["short password", { password: "short" }],
    ["bad username", { username: "a b" }],
    ["username too short", { username: "ab" }],
    ["empty device name", { deviceName: "   " }],
    ["control characters in device name", { deviceName: "pho\u0000ne" }],
    ["unknown field", { admin: true }],
    ["wrong type", { username: 42 }],
  ])("validates input: %s", async (_name, patch) => {
    const reply = await new Client(server.url).post("/api/auth/register", {
      username: "valid_name",
      password: PASSWORD,
      deviceName: "laptop",
      inviteCode: INVITE,
      ...patch,
    });
    expect(reply.status).toBe(400);
    expect(reply.body.error.code).toBe("invalid_request");
  });

  it("rejects malformed JSON and missing bodies", async () => {
    const client = new Client(server.url);
    expect((await client.request("POST", "/api/auth/login", "{not json")).status).toBe(400);
    expect((await client.request("POST", "/api/auth/login")).status).toBe(400);
  });
});

describe("sessions", () => {
  it("signs in with the right password only", async () => {
    await new Client(server.url).register("alice");
    const wrong = await new Client(server.url).post("/api/auth/login", {
      username: "alice",
      password: "wrong password!",
      deviceName: "x",
    });
    expect(wrong.status).toBe(401);
    expect(wrong.body.error.code).toBe("invalid_credentials");

    const unknown = await new Client(server.url).post("/api/auth/login", {
      username: "nobody",
      password: PASSWORD,
      deviceName: "x",
    });
    expect(unknown.status).toBe(401);
    // Same answer for an unknown user as for a wrong password.
    expect(unknown.body).toEqual(wrong.body);

    const client = new Client(server.url);
    await client.login("Alice", "phone");
    expect((await client.get("/api/auth/me")).body.device.name).toBe("phone");
  });

  it("never stores tokens or passwords in clear text", async () => {
    const client = new Client(server.url);
    const session = await client.register("alice");
    const dump = JSON.stringify([
      server.app.ctx.db.all("SELECT * FROM users"),
      server.app.ctx.db.all("SELECT * FROM devices"),
    ]);
    expect(dump).not.toContain(session.token);
    expect(dump).not.toContain(PASSWORD);
  });

  it("requires a valid token on protected routes", async () => {
    const paths = ["/api/auth/me", "/api/vaults", "/api/devices"];
    for (const path of paths) {
      expect((await new Client(server.url).get(path)).status).toBe(401);
      expect((await new Client(server.url, "vs_" + "A".repeat(43)).get(path)).status).toBe(401);
      expect((await new Client(server.url, "garbage").get(path)).status).toBe(401);
    }
  });

  it("rejects unauthenticated uploads before reading them", async () => {
    const reply = await new Client(server.url).request(
      "PUT",
      `/api/vaults/${crypto.randomUUID()}/blobs/${"a".repeat(64)}`,
      new Uint8Array(1000),
    );
    expect(reply.status).toBe(401);
  });

  it("invalidates the token on logout", async () => {
    const client = new Client(server.url);
    await client.register("alice");
    expect((await client.post("/api/auth/logout")).status).toBe(204);
    expect((await client.get("/api/auth/me")).status).toBe(401);
  });

  it("expires tokens that have not been used for the session lifetime", async () => {
    const client = new Client(server.url);
    const session = await client.register("alice");
    const { auth, config } = server.app.ctx;
    expect(auth.verifyToken(session.token, Date.now() + config.sessionTtlMs - 60_000)).not.toBeNull();
    expect(auth.verifyToken(session.token, Date.now() + 2 * config.sessionTtlMs)).toBeNull();
    expect((await client.get("/api/auth/me")).status).toBe(401);
  });

  it("lists devices and revokes them individually", async () => {
    const laptop = new Client(server.url);
    await laptop.register("alice", "laptop");
    const phone = new Client(server.url);
    const phoneSession = await phone.login("alice", "phone");

    const list = await laptop.get("/api/devices");
    expect(list.body.devices.map((d: any) => d.name).sort()).toEqual(["laptop", "phone"]);
    expect(list.body.devices.find((d: any) => d.current).name).toBe("laptop");

    expect((await laptop.request("DELETE", `/api/devices/${phoneSession.device.id}`)).status).toBe(204);
    expect((await phone.get("/api/auth/me")).status).toBe(401);
    expect((await laptop.get("/api/auth/me")).status).toBe(200);
  });

  it("does not let one user revoke another user's device", async () => {
    const alice = new Client(server.url);
    const aliceSession = await alice.register("alice");
    const bob = new Client(server.url);
    await bob.register("bob");
    expect((await bob.request("DELETE", `/api/devices/${aliceSession.device.id}`)).status).toBe(404);
    expect((await alice.get("/api/auth/me")).status).toBe(200);
  });

  it("changes the password and signs out other devices", async () => {
    const laptop = new Client(server.url);
    await laptop.register("alice", "laptop");
    const phone = new Client(server.url);
    await phone.login("alice", "phone");

    const wrong = await laptop.post("/api/auth/password", { currentPassword: "nope nope nope", newPassword: "a new long password" });
    expect(wrong.status).toBe(403);
    const weak = await laptop.post("/api/auth/password", { currentPassword: PASSWORD, newPassword: "short" });
    expect(weak.status).toBe(400);

    const ok = await laptop.post("/api/auth/password", { currentPassword: PASSWORD, newPassword: "a new long password" });
    expect(ok.status).toBe(204);
    expect((await laptop.get("/api/auth/me")).status).toBe(200);
    expect((await phone.get("/api/auth/me")).status).toBe(401);

    const oldLogin = await new Client(server.url).post("/api/auth/login", { username: "alice", password: PASSWORD, deviceName: "x" });
    expect(oldLogin.status).toBe(401);
    const newLogin = await new Client(server.url).post("/api/auth/login", { username: "alice", password: "a new long password", deviceName: "x" });
    expect(newLogin.status).toBe(200);
  });

  it("rate limits login attempts", async () => {
    const limited = await startServer({ authRateLimitPerMinute: 3 });
    try {
      const statuses: number[] = [];
      for (let i = 0; i < 5; i++) {
        const reply = await new Client(limited.url).post("/api/auth/login", { username: "alice", password: "guess number " + i, deviceName: "x" });
        statuses.push(reply.status);
      }
      expect(statuses).toEqual([401, 401, 401, 429, 429]);
    } finally {
      await limited.close();
    }
  });
});

describe("general", () => {
  it("answers health and info without a token", async () => {
    const client = new Client(server.url);
    expect((await client.get("/api/health")).body).toEqual({ status: "ok" });
    const info = await client.get("/api/info");
    expect(info.body).toMatchObject({ name: "vault-sync", protocol: 1, registration: "invite" });
    expect(info.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("tolerates clients that label an empty body with a content type", async () => {
    const client = new Client(server.url);
    await client.register("alice", "laptop");
    const phone = new Client(server.url);
    const phoneSession = await phone.login("alice", "phone");

    const json = { "content-type": "application/json" };
    const form = { "content-type": "application/x-www-form-urlencoded" };
    expect((await client.request("DELETE", `/api/devices/${phoneSession.device.id}`, undefined, json)).status).toBe(204);
    expect((await client.request("GET", "/api/devices", undefined, form)).status).toBe(200);
    expect((await client.request("POST", "/api/auth/logout", undefined, form)).status).toBe(204);
  });

  it("rejects bodies it does not understand", async () => {
    const client = new Client(server.url);
    const reply = await client.request("POST", "/api/auth/login", "username=alice", { "content-type": "application/x-www-form-urlencoded" });
    expect(reply.status).toBe(415);
    expect(reply.body.error.code).toBe("unsupported_media_type");
    const poisoned = await client.request("POST", "/api/auth/login", '{"username":"a","password":"b","deviceName":"c","__proto__":{"admin":true}}');
    expect(poisoned.status).toBe(400);
  });

  it("returns JSON errors for unknown routes", async () => {
    const reply = await new Client(server.url).get("/api/nope");
    expect(reply.status).toBe(404);
    expect(reply.body.error.code).toBe("not_found");
  });
});
