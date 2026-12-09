# VybeBot SDK

Server-side receiver for signed VybeBot events. Requires Node 22.13 or later. The receiver supports Twitch stream alerts and YouTube public video upload alerts.
Explicit Twitch offline watches generate `stream.offline` after the reconnect window. Register a handler with `onVybeBotEvent("twitch", "stream.offline", handler)` to receive them.

YouTube upload watches generate `video.uploaded`. Register a handler with `onVybeBotEvent("youtube", "video.uploaded", handler)`. The event data includes `videoId`, `title`, `url`, and `thumbnailUrl`.

```ts
import {
  onVybeBotEvent,
  setVybeBotReady,
  startVybeBotEventServer,
} from "@vybebot/sdk/events";

onVybeBotEvent("twitch", "stream.online", async (event) => {
  await alerts.send(event.target.name + " is live at " + event.data.url);
});

await startVybeBotEventServer();
client.once("ready", () => setVybeBotReady(true));
```

For an existing Express 5 server, mount `createVybeBotEventsRouter()` on that server before auth and CORS. If `express.json()` runs first, use `express.json({ verify: captureRawBody })` to preserve the signed bytes. Other frameworks can call `handleVybeBotRequest({ rawBody, headers })` and send its response.

The receiver reads `VYBEBOT_EVENTS_SECRET` and uses `VYBEBOT_EVENTS_PATH` (default `/vybebot/events`). The standalone server listens on `PORT`. Supply `PERSISTENT_DATA_DIR` to keep completed delivery IDs in SQLite across restarts. Without it, the SDK keeps them in memory. You can provide a custom store with `setVybeBotDedupeStore`. Entries expire after 24 hours.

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

