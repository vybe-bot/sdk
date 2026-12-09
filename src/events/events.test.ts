import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  captureRawBody, createVybeBotEventsRouter, createVybeBotMemoryDedupeStore, createVybeBotSqliteDedupeStore,
  handleVybeBotRequest, onVybeBotEvent, setVybeBotDedupeStore, setVybeBotReady, startVybeBotEventServer,
} from "./index.js";
import { signEnvelope, signingVectors as vectors } from "../testing/index.js";

let removeHandler: (() => void) | undefined;

beforeEach(() => {
  vi.stubEnv("VYBEBOT_EVENTS_SECRET", vectors.secret);
  vi.stubEnv("VYBEBOT_EVENTS_PATH", "/vybebot/events");
  vi.spyOn(Date, "now").mockReturnValue(vectors.timestamp * 1000);
  setVybeBotReady(false);
  setVybeBotDedupeStore(createVybeBotMemoryDedupeStore());
});

afterEach(() => {
  removeHandler?.();
  removeHandler = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("receiver contract", () => {
  it("validates and dispatches signed YouTube video uploads", async () => {
    const handler = vi.fn();
    removeHandler = onVybeBotEvent("youtube", "video.uploaded", (event) => handler(event.data.videoId));
    setVybeBotReady(true);
    const event = {
      ...vectors.event, source: "youtube", type: "video.uploaded",
      data: { videoId: "YTvideo1234", title: "Example", url: "https://www.youtube.com/watch?v=YTvideo1234", thumbnailUrl: null },
    };
    expect((await handleVybeBotRequest(signEnvelope(event, vectors.secret, vectors.timestamp))).status).toBe(200);
    expect(handler).toHaveBeenCalledExactlyOnceWith("YTvideo1234");
    const invalid = { ...event, data: { ...event.data, thumbnailUrl: true } };
    expect((await handleVybeBotRequest(signEnvelope(invalid, vectors.secret, vectors.timestamp))).status).toBe(422);
  });

  it("dispatches a typed Twitch offline event independently of the online handler", async () => {
    const online = vi.fn();
    const offline = vi.fn();
    const removeOnline = onVybeBotEvent("twitch", "stream.online", online);
    const removeOffline = onVybeBotEvent("twitch", "stream.offline", offline);
    try {
      setVybeBotReady(true);
      const message = { ...vectors.event, type: "stream.offline" as const, data: {} };
      expect((await handleVybeBotRequest(signEnvelope(message, vectors.secret, vectors.timestamp))).status).toBe(200);
      expect(offline).toHaveBeenCalledExactlyOnceWith(message);
      expect(online).not.toHaveBeenCalled();
    } finally {
      removeOnline();
      removeOffline();
    }
  });
  it("verifies signatures and honors timestamp and size limits", async () => {
    removeHandler = onVybeBotEvent("twitch", "stream.online", () => {});
    setVybeBotReady(true);
    expect((await handleVybeBotRequest(vectors.valid)).status).toBe(200);
    expect((await handleVybeBotRequest(vectors.expired)).status).toBe(401);
    expect((await handleVybeBotRequest(vectors.oversized)).status).toBe(413);
    const signed = (signature: string) => handleVybeBotRequest({
      ...vectors.valid, headers: { ...vectors.valid.headers, "x-vybebot-signature": signature },
    });
    expect((await signed(vectors.invalidSignature)).status).toBe(401);
    expect((await signed(vectors.multipleSignatures)).status).toBe(200);
    expect((await handleVybeBotRequest({ ...vectors.valid, rawBody: Buffer.concat([vectors.valid.rawBody, Buffer.from(" ")]) })).status).toBe(401);
  });

  it("echoes a challenge before readiness and ignores future events", async () => {
    expect(await handleVybeBotRequest(vectors.verify)).toEqual({ status: 200, body: { challenge: "example-challenge" } });
    expect((await handleVybeBotRequest(vectors.valid)).status).toBe(503);
    expect((await handleVybeBotRequest(signEnvelope({ ...vectors.event, type: "future" }, vectors.secret))).status).toBe(200);
    const future = Buffer.from(JSON.stringify({ ...vectors.event, schemaVersion: 2 }));
    const { createHmac } = await import("node:crypto");
    const hmac = createHmac("sha256", vectors.secret).update(vectors.timestamp + ".").update(future).digest("hex");
    expect((await handleVybeBotRequest({ rawBody: future, headers: {
      "x-vybebot-signature": "t=" + vectors.timestamp + ",v1=" + hmac,
    } })).status).toBe(200);
  });

  it("waits for readiness and deduplicates concurrent and completed deliveries", async () => {
    const release = Promise.withResolvers<void>();
    const callback = vi.fn(() => release.promise);
    removeHandler = onVybeBotEvent("twitch", "stream.online", callback);
    expect((await handleVybeBotRequest(vectors.valid)).status).toBe(503);
    expect(callback).not.toHaveBeenCalled();
    setVybeBotReady(true);
    const pending = handleVybeBotRequest(vectors.valid);
    expect((await handleVybeBotRequest(vectors.valid)).status).toBe(503);
    release.resolve();
    expect((await pending).status).toBe(200);
    expect((await handleVybeBotRequest(vectors.valid)).status).toBe(200);
    expect(callback).toHaveBeenCalledOnce();
  });

  it("retries a failed handler and persists successful deliveries through a reopen", async () => {
    const directory = mkdtempSync(join(tmpdir(), "vybebot-dedupe-"));
    const path = join(directory, "events.sqlite");
    let store = createVybeBotSqliteDedupeStore(path);
    try {
      setVybeBotDedupeStore(store);
      const callback = vi.fn().mockRejectedValueOnce(new Error("temporary failure"));
      removeHandler = onVybeBotEvent("twitch", "stream.online", callback);
      setVybeBotReady(true);
      expect((await handleVybeBotRequest(vectors.valid)).status).toBe(500);
      expect((await handleVybeBotRequest(vectors.valid)).status).toBe(200);
      store.close();
      store = createVybeBotSqliteDedupeStore(path);
      setVybeBotDedupeStore(store);
      expect((await handleVybeBotRequest(vectors.valid)).status).toBe(200);
      expect(callback).toHaveBeenCalledTimes(2);
    } finally {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("HTTP transports", () => {
  it.each(["router first", "raw capture", "parsed only"] as const)("mounts with %s", async (order) => {
    const app = express();
    if (order === "raw capture") app.use(express.json({ verify: captureRawBody }));
    if (order === "parsed only") app.use(express.json());
    app.use(createVybeBotEventsRouter());
    if (order === "router first") app.use(express.json());
    const post = request(app).post("/vybebot/events");
    const response = await post.set(vectors.verify.headers).send(vectors.verify.rawBody.toString());
    expect(response.status).toBe(order === "parsed only" ? 500 : 200);
    if (order !== "parsed only") expect(response.body).toEqual({ challenge: "example-challenge" });
  });

  it("limits Express request size", async () => {
    const app = express().use(createVybeBotEventsRouter());
    await request(app).post("/vybebot/events").set(vectors.oversized.headers)
      .send(vectors.oversized.rawBody.toString()).expect(413);
  });

  it("explains how to handle an occupied PORT", async () => {
    const occupied = createServer();
    await new Promise<void>((resolve) => occupied.listen(0, resolve));
    try {
      const address = occupied.address();
      if (!address || typeof address === "string") throw new Error("Expected TCP address");
      vi.stubEnv("PORT", String(address.port));
      await expect(startVybeBotEventServer()).rejects.toThrow("Mount createVybeBotEventsRouter()");
    } finally {
      await new Promise<void>((resolve, reject) => occupied.close((error) => error ? reject(error) : resolve()));
    }
  });
});

