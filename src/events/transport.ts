import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import type { NextFunction, Request, Response, Router } from "express";
import { handleVybeBotRequest, requireSecret } from "./core.js";
import { DEFAULT_EVENTS_PATH, MAX_BODY_BYTES } from "./protocol.js";

interface RawRequest extends Request {
  rawBody?: Buffer;
}

function eventPath(): string {
  const path = process.env.VYBEBOT_EVENTS_PATH ?? DEFAULT_EVENTS_PATH;
  if (!/^\/[a-zA-Z0-9_/-]+$/.test(path)) throw new Error("VYBEBOT_EVENTS_PATH must be an absolute path");
  return path;
}

export { captureRawBody } from "../http/raw-body.js";

export function createVybeBotEventsRouter(): Router {
  requireSecret();
  const path = eventPath();
  const require = createRequire(import.meta.url);
  const express: typeof import("express") = require("express");
  const router = express.Router({ strict: true, caseSensitive: true });
  const readRaw = express.raw({ type: () => true, limit: MAX_BODY_BYTES, inflate: false });
  let warned = false;
  router.post(path, (req: RawRequest, res, next) => {
    if (req.rawBody) return next();
    if (!req.readableEnded) return readRaw(req, res, next);
    if (!warned) {
      console.error("[VybeBot SDK] Events router mounted after express.json() without captureRawBody.");
      warned = true;
    }
    res.status(500).json({ error: "raw_body_unavailable" });
  }, async (req: RawRequest, res) => {
    const rawBody = req.rawBody ?? (Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0));
    const result = await handleVybeBotRequest({ rawBody, headers: req.headers });
    res.status(result.status);
    if (result.body) res.json(result.body);
    else res.end();
  });
  router.use((error: { type?: string }, _req: Request, res: Response, next: NextFunction) => {
    if (error.type === "entity.too.large") res.status(413).json({ error: "payload_too_large" });
    else if (error.type === "encoding.unsupported") res.status(415).json({ error: "content_encoding_unsupported" });
    else next(error);
  });
  return router;
}

/**
 * @deprecated Starts a server that can only serve this receiver, so nothing else
 * can be added to the bot later. Create one Express app for the whole bot
 * instead and mount `createVybeBotEventsRouter()` on it.
 */
export async function startVybeBotEventServer(): Promise<Server> {
  requireSecret();
  const path = eventPath();
  const port = Number(process.env.PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT must be an integer from 1 to 65535");
  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url?.split("?", 1)[0] !== path) {
      res.writeHead(404).end();
      return;
    }
    if (req.headers["content-encoding"] && req.headers["content-encoding"] !== "identity") {
      res.writeHead(415).end();
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          res.writeHead(413, { connection: "close" }).end();
          return;
        }
        chunks.push(chunk);
      }
      const result = await handleVybeBotRequest({ rawBody: Buffer.concat(chunks, size), headers: req.headers });
      if (result.body) res.writeHead(result.status, { "content-type": "application/json" }).end(JSON.stringify(result.body));
      else res.writeHead(result.status).end();
    } catch {
      if (!res.headersSent) res.writeHead(500).end();
    }
  });
  return new Promise((resolve, reject) => {
    function failed(error: NodeJS.ErrnoException) {
      reject(error.code === "EADDRINUSE"
        ? new Error("PORT is already in use. Mount createVybeBotEventsRouter() on your existing Express server.", { cause: error })
        : error);
    }
    server.once("error", failed);
    server.listen(port, () => {
      server.removeListener("error", failed);
      resolve(server);
    });
  });
}
