import { mkdirSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import express, { type Router } from "express";
import { VoteInbox } from "./inbox.js";
import type { VoteRewardHandler } from "./inbox.js";
import { createVoteRouter } from "./router.js";

/** Explicit opt-in; backend provisions identity and secret through runtime env. */
export function createConfiguredVoteReceiver(reward: VoteRewardHandler, env: NodeJS.ProcessEnv = process.env): {
  router: Router; inbox: VoteInbox;
} {
  const required = (key: string): string => {
    const value = env[key];
    if (!value) throw new Error(`Missing vote receiver setting: ${key}`);
    return value;
  };
  const directory = required("PERSISTENT_DATA_DIR");
  if (!isAbsolute(directory)) throw new Error("Vote rewards require an absolute persistent data directory");
  mkdirSync(directory, { recursive: true });
  const inbox = new VoteInbox(join(directory, "directory-votes.sqlite"));
  try {
    const router = createVoteRouter({
      signingSecret: required("VYBEBOT_VOTE_SIGNING_SECRET"),
      previousSigningSecret: env.VYBEBOT_VOTE_PREVIOUS_SIGNING_SECRET,
      previousSecretExpiresAt: env.VYBEBOT_VOTE_PREVIOUS_SECRET_EXPIRES_AT === undefined ? undefined : Number(env.VYBEBOT_VOTE_PREVIOUS_SECRET_EXPIRES_AT),
      projectId: required("VYBEBOT_VOTE_PROJECT_ID"),
      listingId: required("VYBEBOT_VOTE_LISTING_ID"),
      applicationId: required("VYBEBOT_VOTE_APPLICATION_ID"),
      inbox, reward,
    });
    return { router, inbox };
  } catch (error) {
    inbox.close();
    throw error;
  }
}

/**
 * @deprecated Starts a server that can only serve votes, so nothing else can be
 * added to the bot later. Create one Express app for the whole bot instead and
 * mount `createConfiguredVoteReceiver(reward).router` on it.
 */
export function startVoteApi(reward: VoteRewardHandler, port = 3000): ReturnType<express.Express["listen"]> {
  const receiver = createConfiguredVoteReceiver(reward);
  const app = express();
  app.disable("x-powered-by");
  app.use(receiver.router);
  const server = app.listen(port);
  server.on("close", () => receiver.inbox.close());
  return server;
}

export * from "./protocol.js";
export * from "./inbox.js";
export * from "./router.js";
export { captureRawBody } from "../http/raw-body.js";

/** Canonical website voting URL provisioned by the platform. */
export function voteUrl(env: NodeJS.ProcessEnv = process.env): string {
  const value = env.VYBEBOT_VOTE_URL;
  if (!value) throw new Error("Missing VYBEBOT_VOTE_URL");
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.hash) throw new Error("Invalid VYBEBOT_VOTE_URL");
  return url.href;
}
