import express, { type Router } from "express";
import { VoteInbox, type VoteRewardHandler } from "./inbox.js";
import {
  parseVoteEvent, verifyVoteSignature, VoteWebhookError,
  VOTE_WEBHOOK_MAX_BYTES, VOTE_WEBHOOK_PATH,
} from "./protocol.js";
import { capturedRawBody } from "../http/raw-body.js";

export interface VoteRouterOptions {
  signingSecret: string;
  previousSigningSecret?: string;
  /** UNIX seconds; overlap is at most 24 hours and never extends itself. */
  previousSecretExpiresAt?: number;
  projectId: string;
  listingId: string;
  applicationId: string;
  inbox: VoteInbox;
  reward: VoteRewardHandler;
  /** Injectable only for local tests; production uses system time. */
  nowSeconds?: () => number;
}

/**
 * Mount on the bot's one Express app, before any browser session or auth
 * middleware. Works before `express.json()`, or after it when the parser uses
 * `verify: captureRawBody`.
 */
export function createVoteRouter(options: VoteRouterOptions): Router {
  if (Buffer.byteLength(options.signingSecret) < 32 ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(options.projectId) ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(options.listingId) ||
    !/^[0-9]{17,20}$/.test(options.applicationId)) {
    throw new Error("Invalid vote receiver configuration");
  }
  if ((options.previousSigningSecret === undefined) !== (options.previousSecretExpiresAt === undefined) ||
    (options.previousSigningSecret !== undefined && (Buffer.byteLength(options.previousSigningSecret) < 32 ||
      !Number.isSafeInteger(options.previousSecretExpiresAt) || options.previousSecretExpiresAt! > (options.nowSeconds?.() ?? Math.floor(Date.now()/1000)) + 86400))) {
    throw new Error("Invalid vote secret rotation configuration");
  }
  const router = express.Router();
  const readRaw = express.raw({ type: "application/json", limit: VOTE_WEBHOOK_MAX_BYTES, inflate: false });
  let warned = false;
  router.post([VOTE_WEBHOOK_PATH, `/api${VOTE_WEBHOOK_PATH}`], (req, res, next) => {
    // A shared parser with captureRawBody already read the body: use those bytes.
    if (capturedRawBody(req)) return next();
    readRaw(req, res, next);
  }, (req, res) => {
    try {
      const captured = capturedRawBody(req);
      if (captured) {
        // Hold captured bodies to the same rules as the router's own reader.
        if (!req.is("application/json")) throw new VoteWebhookError(415, "raw_json_required");
        const encoding = (req.get("Content-Encoding") ?? "identity").toLowerCase();
        if (encoding !== "identity") throw new VoteWebhookError(415, "content_encoding_unsupported");
        if (captured.length > VOTE_WEBHOOK_MAX_BYTES) throw new VoteWebhookError(413, "payload_too_large");
      }
      const rawBody = captured ?? (Buffer.isBuffer(req.body) ? req.body : undefined);
      if (!rawBody) {
        // A JSON request whose body is gone was parsed earlier without captureRawBody.
        if (!warned && req.is("application/json")) {
          console.error("[VybeBot SDK] Vote receiver mounted after express.json() without captureRawBody.");
          warned = true;
        }
        throw new VoteWebhookError(415, "raw_json_required");
      }
      const verification = {
        secret: options.signingSecret,
        timestamp: req.get("X-VybeBot-Timestamp"),
        signature: req.get("X-VybeBot-Signature"),
        rawBody,
        nowSeconds: options.nowSeconds?.() ?? Math.floor(Date.now() / 1000),
      };
      try { verifyVoteSignature(verification); }
      catch(error) {
        if (!options.previousSigningSecret || verification.nowSeconds >= options.previousSecretExpiresAt!) throw error;
        verifyVoteSignature({...verification,secret:options.previousSigningSecret});
      }
      let payload: unknown;
      try { payload = JSON.parse(rawBody.toString("utf8")); }
      catch { throw new VoteWebhookError(422, "invalid_event"); }
      const event = parseVoteEvent(payload);
      if (req.get("X-VybeBot-Event-Id") !== event.id) throw new VoteWebhookError(422, "event_id_mismatch");
      if (event.data.projectId !== options.projectId || event.data.listingId !== options.listingId ||
        event.data.bot.id !== options.applicationId) throw new VoteWebhookError(403, "wrong_destination");
      const result = options.inbox.process(event, options.reward);
      res.status(200).json({ eventId: event.id, status: result });
    } catch (error) {
      if (error instanceof VoteWebhookError) {
        res.status(error.status).json({ error: { code: error.code } });
      } else {
        // Do not expose secrets, voter identities or creator SQL errors.
        res.status(503).json({ error: { code: "reward_processing_failed" } });
      }
    }
  });
  router.use((error: { type?: string }, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (error.type === "entity.too.large") res.status(413).json({ error: { code: "payload_too_large" } });
    else if (error.type === "encoding.unsupported") res.status(415).json({ error: { code: "content_encoding_unsupported" } });
    else next(error);
  });
  return router;
}
