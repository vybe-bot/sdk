import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VoteInbox, type VoteRewardHandler } from "./inbox.js";
import { parseVoteEvent, signVoteBody, type VoteEventV1 } from "./protocol.js";
import { createVoteRouter } from "./router.js";
import { captureRawBody, createConfiguredVoteReceiver } from "./index.js";

const secret = "test-signing-secret-at-least-32-characters";
const now = Math.floor(Date.parse("2026-10-05T12:00:00.000Z") / 1000);
const baseEvent: VoteEventV1 = {
  id: "event-1", type: "vote.accepted", version: 1, test: false,
  occurredAt: "2026-10-04T12:00:00.000Z",
  data: {
    voteId: "vote-1", listingId: "listing-1", projectId: "project-1",
    bot: { platform: "discord", id: "123456789012345678" },
    voter: { platform: "discord", id: "223456789012345678" },
    context: { guildId: "323456789012345678" },
    nextEligibleAt: "2026-10-05T12:00:00.000Z",
  },
};

describe("signed durable vote receiver", () => {
  let directory: string;
  let inbox: VoteInbox;
  let reward: VoteRewardHandler;
  let app: express.Express;
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "vybebot-vote-test-"));
    inbox = new VoteInbox(join(directory, "votes.sqlite"));
    inbox.database.exec("CREATE TABLE balances (user_id TEXT PRIMARY KEY, coins INTEGER NOT NULL)");
    reward = vi.fn((database, event) => {
      database.prepare(`INSERT INTO balances(user_id, coins) VALUES (?, 100)
        ON CONFLICT(user_id) DO UPDATE SET coins = coins + 100`).run(event.data.voter.id);
    });
    app = express();
    app.use(createVoteRouter({ signingSecret: secret, projectId: "project-1", listingId: "listing-1", applicationId: baseEvent.data.bot.id, inbox, reward, nowSeconds: () => now }));
    // Simulates the dashboard's parsers and browser-session auth coming afterward.
    app.use(express.json());
    app.use((_req, res) => { res.status(401).json({ error: "session_required" }); });
  });
  afterEach(() => {
    inbox.close();
    rmSync(directory, { recursive: true, force: true });
  });

  function send(event: VoteEventV1 = baseEvent, timestamp = String(now), signingSecret = secret) {
    const body = JSON.stringify(event);
    return request(app).post("/votes/webhook").set("Content-Type", "application/json")
      .set("X-VybeBot-Timestamp", timestamp).set("X-VybeBot-Event-Id", event.id)
      .set("X-VybeBot-Signature", signVoteBody(signingSecret, timestamp, Buffer.from(body))).send(body);
  }
  function coins() { return inbox.database.prepare("SELECT coins FROM balances").get()?.coins ?? 0; }

  it("bounds secret overlap and rejects the previous key after its explicit expiry", async () => {
    const previous="previous-signing-secret-at-least-32-characters";
    let clock=now;
    app=express();
    app.use(createVoteRouter({signingSecret:secret,previousSigningSecret:previous,previousSecretExpiresAt:now+60,projectId:"project-1",listingId:"listing-1",applicationId:baseEvent.data.bot.id,inbox,reward,nowSeconds:()=>clock}));
    expect((await send({...baseEvent,test:true},String(now),previous)).status).toBe(200);
    expect(coins()).toBe(0);
    clock=now+60;
    expect((await send({...baseEvent,id:"expired",data:{...baseEvent.data,voteId:"expired"}},String(clock),previous)).status).toBe(401);
    expect((await send({...baseEvent,id:"current",data:{...baseEvent.data,voteId:"current"}},String(clock),secret)).status).toBe(200);
    expect(coins()).toBe(100);
    expect(()=>createVoteRouter({signingSecret:secret,previousSigningSecret:previous,previousSecretExpiresAt:now+86401,projectId:"project-1",listingId:"listing-1",applicationId:baseEvent.data.bot.id,inbox,reward,nowSeconds:()=>now})).toThrow("rotation");
  });

  it("uses raw signed bytes before session auth and forwards guild context", async () => {
    expect((await send()).body).toEqual({ eventId: "event-1", status: "processed" });
    expect(coins()).toBe(100);
    expect(reward).toHaveBeenCalledWith(inbox.database, baseEvent);
  });

  it("does not grant twice after lost acknowledgments, fresh retry timestamps or new event IDs", async () => {
    await send();
    expect((await send(baseEvent, String(now + 30))).body.status).toBe("duplicate");
    expect((await send({ ...baseEvent, id: "reissued-event" })).body.status).toBe("duplicate");
    expect(coins()).toBe(100);
    expect(reward).toHaveBeenCalledTimes(1);
  });

  it("keeps duplicate protection after closing/reopening the database", async () => {
    await send();
    inbox.close();
    inbox = new VoteInbox(join(directory, "votes.sqlite"));
    expect(inbox.process(parseVoteEvent(baseEvent), reward)).toBe("duplicate");
    expect(coins()).toBe(100);
  });

  it("serializes another receiver connection against the same persistent store", async () => {
    await send();
    const second = new VoteInbox(join(directory, "votes.sqlite"));
    try { expect(second.process(parseVoteEvent(baseEvent), reward)).toBe("duplicate"); }
    finally { second.close(); }
    expect(coins()).toBe(100);
  });

  it("rolls back both reward and event on failure and permits a successful retry", async () => {
    const failing = (database: VoteInbox["database"], event: VoteEventV1) => { reward(database, event); throw new Error("private SQL failure"); };
    expect(() => inbox.process(baseEvent, failing)).toThrow("private SQL failure");
    expect(coins()).toBe(0);
    expect(inbox.database.prepare("SELECT COUNT(*) AS n FROM vybebot_vote_inbox").get()?.n).toBe(0);
    expect((await send()).status).toBe(200);
    expect(coins()).toBe(100);
  });

  it("signed tests exercise the inbox without rewards or consuming the production vote", async () => {
    expect((await send({ ...baseEvent, id: "test-event", test: true })).body.status).toBe("test_recorded");
    expect(coins()).toBe(0);
    expect(reward).not.toHaveBeenCalled();
    await send();
    expect(coins()).toBe(100);
  });

  it("rejects stale/future timestamps and wrong secrets before processing", async () => {
    expect((await send(baseEvent, String(now - 301))).status).toBe(401);
    expect((await send(baseEvent, String(now + 301))).status).toBe(401);
    expect((await send(baseEvent, String(now), "different-secret")).status).toBe(401);
    expect(coins()).toBe(0);
  });

  it("rejects altered raw bytes and mismatched event headers", async () => {
    const body = JSON.stringify(baseEvent);
    const headers = { "Content-Type": "application/json", "X-VybeBot-Timestamp": String(now), "X-VybeBot-Event-Id": baseEvent.id, "X-VybeBot-Signature": signVoteBody(secret, String(now), Buffer.from(body)) };
    expect((await request(app).post("/votes/webhook").set(headers).send(body + " ")).status).toBe(401);
    expect((await request(app).post("/votes/webhook").set({ ...headers, "X-VybeBot-Event-Id": "other" }).send(body)).status).toBe(422);
  });

  it("checks project, listing and application isolation", async () => {
    for (const data of [
      { ...baseEvent.data, projectId: "other-project" },
      { ...baseEvent.data, listingId: "other-listing" },
      { ...baseEvent.data, bot: { platform: "discord" as const, id: "423456789012345678" } },
    ]) expect((await send({ ...baseEvent, data })).status).toBe(403);
    expect(reward).not.toHaveBeenCalled();
  });

  it("rejects replays that change voter or guild context", async () => {
    await send();
    expect((await send({ ...baseEvent, data: { ...baseEvent.data, context: { guildId: "423456789012345678" } } })).status).toBe(409);
    expect((await send({ ...baseEvent, data: { ...baseEvent.data, voter: { platform: "discord", id: "523456789012345678" } } })).status).toBe(409);
    expect(coins()).toBe(100);
  });

  it("bounds input and refuses unsupported encoding", async () => {
    expect((await request(app).post("/votes/webhook").set("Content-Type", "application/json").send("x".repeat(16 * 1024 + 1))).status).toBe(413);
    expect((await request(app).post("/votes/webhook").set("Content-Type", "text/plain").send("{}")).status).toBe(415);
    expect((await request(app).post("/votes/webhook").set("Content-Type", "application/json").set("Content-Encoding", "gzip").send("{}")).status).toBe(415);
  });

  it("rejects incomplete/unknown event fields and invalid calendar timestamps", () => {
    for (const value of [null, { ...baseEvent, test: undefined }, { ...baseEvent, extra: true }, { ...baseEvent, occurredAt: "2026-02-30T12:00:00Z" }, { ...baseEvent, data: { ...baseEvent.data, voter: { platform: "discord", id: 123 } } }]) {
      expect(() => parseVoteEvent(value)).toThrow("invalid_event");
    }
  });

  it("requires explicit durable runtime configuration", () => {
    expect(() => createConfiguredVoteReceiver(() => {}, {})).toThrow("PERSISTENT_DATA_DIR");
    expect(() => createConfiguredVoteReceiver(() => {}, { PERSISTENT_DATA_DIR: ".data" })).toThrow("absolute persistent");
  });
});

describe("vote receiver on a shared Express app", () => {
  let directory: string;
  let inbox: VoteInbox;
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "vybebot-vote-shared-"));
    inbox = new VoteInbox(join(directory, "votes.sqlite"));
    inbox.database.exec("CREATE TABLE balances (user_id TEXT PRIMARY KEY, coins INTEGER NOT NULL)");
  });
  afterEach(() => {
    inbox.close();
    rmSync(directory, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  const reward: VoteRewardHandler = (database, event) => {
    database.prepare(`INSERT INTO balances(user_id, coins) VALUES (?, 100)
      ON CONFLICT(user_id) DO UPDATE SET coins = coins + 100`).run(event.data.voter.id);
  };
  function appWith(order: "router first" | "raw capture" | "parsed only") {
    const app = express();
    if (order === "raw capture") app.use(express.json({ verify: captureRawBody, limit: "1mb" }));
    if (order === "parsed only") app.use(express.json());
    app.use(createVoteRouter({ signingSecret: secret, projectId: "project-1", listingId: "listing-1", applicationId: baseEvent.data.bot.id, inbox, reward, nowSeconds: () => now }));
    if (order === "router first") app.use(express.json());
    // Other routes on the same app keep working.
    app.post("/topgg/webhook", (req, res) => { res.json({ got: req.body?.user ?? null }); });
    return app;
  }
  function signed(app: express.Express, body: string, headers: Record<string, string> = {}) {
    const timestamp = String(now);
    return request(app).post("/votes/webhook").set("Content-Type", "application/json")
      .set("X-VybeBot-Timestamp", timestamp).set("X-VybeBot-Event-Id", baseEvent.id)
      .set("X-VybeBot-Signature", signVoteBody(secret, timestamp, Buffer.from(body))).set(headers).send(body);
  }
  function coins() { return inbox.database.prepare("SELECT coins FROM balances").get()?.coins ?? 0; }

  it.each(["router first", "raw capture", "parsed only"] as const)("mounts with %s", async (order) => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const app = appWith(order);
    const response = await signed(app, JSON.stringify(baseEvent));
    expect(response.status).toBe(order === "parsed only" ? 415 : 200);
    expect(coins()).toBe(order === "parsed only" ? 0 : 100);
    expect(error).toHaveBeenCalledTimes(order === "parsed only" ? 1 : 0);
    expect((await request(app).post("/topgg/webhook").send({ user: "u1" })).body).toEqual({ got: "u1" });
  });

  it("checks captured bytes, so a re-serialized body fails the signature", async () => {
    const app = appWith("raw capture");
    const spaced = JSON.stringify(baseEvent, null, 2);
    const timestamp = String(now);
    const response = await request(app).post("/votes/webhook").set("Content-Type", "application/json")
      .set("X-VybeBot-Timestamp", timestamp).set("X-VybeBot-Event-Id", baseEvent.id)
      .set("X-VybeBot-Signature", signVoteBody(secret, timestamp, Buffer.from(JSON.stringify(baseEvent)))).send(spaced);
    expect(response.status).toBe(401);
    expect(coins()).toBe(0);
  });

  it("holds captured bodies to the receiver's own size and encoding limits", async () => {
    const app = appWith("raw capture");
    const padded = JSON.stringify({ ...baseEvent, padding: "x".repeat(20 * 1024) });
    expect((await signed(app, padded)).status).toBe(413);
    expect((await signed(app, JSON.stringify(baseEvent), { "Content-Encoding": "identity" })).status).toBe(200);
    expect(coins()).toBe(100);
  });

  it("exports the same captureRawBody from votes and events", async () => {
    const events = await import("../events/index.js");
    expect(events.captureRawBody).toBe(captureRawBody);
  });
});
