# VybeBot SDK

Server-side receiver for signed VybeBot events and Explore votes. Requires Node 22.13 or later. The events receiver supports Twitch stream alerts and YouTube public video upload alerts; `@vybebot/sdk/votes` receives votes from the VybeBot Explore directory.
Explicit Twitch offline watches generate `stream.offline` after the reconnect window. Register a handler with `onVybeBotEvent("twitch", "stream.offline", handler)` to receive them.

YouTube upload watches generate `video.uploaded`. Register a handler with `onVybeBotEvent("youtube", "video.uploaded", handler)`. The event data includes `videoId`, `title`, `url`, and `thumbnailUrl`.

## One server for the whole bot

The SDK gives you Express routers, not servers. Create one Express app for the bot, listen on `PORT` once, and mount every receiver and route on it. Adding votes, alerts, another site's webhook or your own API later is then one more `app.use` line.

```ts
// src/server.ts
import express from "express";
import { captureRawBody, createVybeBotEventsRouter } from "@vybebot/sdk/events";
import { createConfiguredVoteReceiver } from "@vybebot/sdk/votes";
import { grantVoteReward } from "./votes/reward.js";

export const app = express();
// One JSON parser for every route. captureRawBody keeps the signed bytes for the receivers.
app.use(express.json({ verify: captureRawBody }));

if (process.env.VYBEBOT_EVENTS_SECRET) app.use(createVybeBotEventsRouter());
if (process.env.VYBEBOT_VOTE_SIGNING_SECRET) app.use(createConfiguredVoteReceiver(grantVoteReward).router);
// Your own routes. Put session or auth middleware on them, never on the whole app.
app.use("/dashboard", requireLogin, dashboardRouter);

app.listen(Number(process.env.PORT ?? 3000));
```

Both receivers also work when mounted before `express.json()`. `captureRawBody` is the same function from `@vybebot/sdk/events` and `@vybebot/sdk/votes`. `startVybeBotEventServer()` and `startVoteApi()` still work but are deprecated: each starts a server that can serve nothing else.

## Events

```ts
import { onVybeBotEvent, setVybeBotReady } from "@vybebot/sdk/events";

onVybeBotEvent("twitch", "stream.online", async (event) => {
  await alerts.send(event.target.name + " is live at " + event.data.url);
});

client.once("ready", () => setVybeBotReady(true));
```

Mount `createVybeBotEventsRouter()` on the bot's server as shown above. Other frameworks can call `handleVybeBotRequest({ rawBody, headers })` and send its response.

The receiver reads `VYBEBOT_EVENTS_SECRET` and uses `VYBEBOT_EVENTS_PATH` (default `/vybebot/events`). Supply `PERSISTENT_DATA_DIR` to keep completed delivery IDs in SQLite across restarts. Without it, the SDK keeps them in memory. You can provide a custom store with `setVybeBotDedupeStore`. Entries expire after 24 hours.

Delivery is at least once. Throw from a handler to retry. A crash after performing a side effect can repeat it. Pass `event.deliveryId` as the idempotency key where the destination supports it.

## Receiver contract

VybeBot sends a POST containing the JSON envelope with `schemaVersion: 1`, `id`, `deliveryId`, `source`, `type`, `occurredAt`, and `data`. Watch events also carry `watchId`, `target`, and optional `config`.

The signature header is `X-VybeBot-Signature: t=<unix>,v1=<hex>`. The digest is HMAC-SHA256 over the timestamp, a period, and the original request bytes. The timestamp must be within 300 seconds of the receiver clock. `X-VybeBot-Event-Id` and `X-VybeBot-Source` carry envelope metadata.

The receiver returns 200 on success, completed duplicates, and unknown types or schema versions. It returns 503 until ready or while the same delivery is in flight, 500 on handler failure, 401 for bad signatures, 413 over 64 KiB, and 422 for malformed signed payloads. A signed `vybebot / endpoint.verify` event echoes `data.challenge` in a JSON response.

Use `@vybebot/sdk/testing` for signing vectors and `signEnvelope()`.

## Runtime watches

On a branch with Twitch or YouTube linked, VybeBot sets `VYBEBOT_WATCH_API_BASE_URL` and `VYBEBOT_WATCH_API_TOKEN` at deployment. Use them from bot server code through `@vybebot/sdk/connectors`.

```ts
import { watches } from "@vybebot/sdk/connectors";

const watch = await watches.add("twitch", { target: "example", eventType: "stream.online" });
const firstPage = await watches.list("twitch");
await watches.remove("twitch", watch.id);
```

Pass `firstPage.nextCursor` as `cursor` when it is present to get the next page. Your bot determines who may change watches and how to associate them with its own server or user lists. Watch API errors expose `status`, `code`, and `retryAfterMs` when the server provides it.


## Explore votes

`@vybebot/sdk/votes` receives the signed `vote.accepted` events VybeBot sends when someone votes for a bot listed on Explore, and runs a reward exactly once per vote. It needs Express 5 (an optional peer dependency) and uses the built-in `node:sqlite`.

```ts
// src/votes/reward.ts
import type { VoteRewardHandler } from "@vybebot/sdk/votes";

// Synchronous SQL only, against the supplied database. It commits in the
// same transaction as the inbox record, so a vote is never rewarded twice.
export const grantVoteReward: VoteRewardHandler = (database, event) => {
  database
    .prepare("UPDATE wallets SET coins = coins + 100 WHERE user_id = ?")
    .run(event.data.voter.id);
};
```

```ts
import { voteUrl } from "@vybebot/sdk/votes";

// For a "Vote for us" button. Never build the URL from IDs.
const url = voteUrl();
```

Mount `createConfiguredVoteReceiver(reward).router` on the bot's server as shown above, ahead of any session or auth middleware, and call `inbox.close()` at shutdown. The router answers on `/votes/webhook` and `/api/votes/webhook`.

VybeBot provisions `VYBEBOT_VOTE_SIGNING_SECRET`, `VYBEBOT_VOTE_PROJECT_ID`, `VYBEBOT_VOTE_LISTING_ID`, `VYBEBOT_VOTE_APPLICATION_ID` and `VYBEBOT_VOTE_URL` at deployment. Keep `PERSISTENT_DATA_DIR` on durable storage: the inbox lives in `directory-votes.sqlite` there. Missing settings fail at startup.

The signature header is `X-VybeBot-Signature: v1=<hex>`, an HMAC-SHA256 over `X-VybeBot-Timestamp`, a period and the raw body, within 300 seconds. Bodies are limited to 16 KiB. Secret rotation accepts an explicit previous key for at most 24 hours. Signed test events (`test: true`) are recorded and answered but grant nothing. Rewards that call external APIs need their own idempotent adapter.

`signVoteBody()` and `parseVoteEvent()` are exported for tests.
