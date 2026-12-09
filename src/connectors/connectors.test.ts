import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { watches } from "./index.js";

const watchId = "10d78469-7cb1-4faa-8a52-7afcd723b550";

beforeEach(() => {
  vi.stubEnv("VYBEBOT_WATCH_API_BASE_URL", "https://app.example.com/api/runtime/event-connectors");
  vi.stubEnv("VYBEBOT_WATCH_API_TOKEN", "fixture-token");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("runtime watch client", () => {
  it("sends the expected requests with a server-side bearer token", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ id: watchId }, { status: 201 }))
      .mockResolvedValueOnce(Response.json({ watches: [], nextCursor: null }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetch);
    expect(await watches.add("twitch", { target: "example", eventType: "stream.online" })).toEqual({ id: watchId });
    expect(await watches.list("twitch", { cursor: watchId })).toEqual({ watches: [], nextCursor: null });
    expect(await watches.remove("twitch", watchId)).toBeUndefined();
    const [[create, post], [list, get], [remove, del]] = fetch.mock.calls;
    expect(create.href).toBe("https://app.example.com/api/runtime/event-connectors/twitch/watches");
    expect(JSON.parse(post.body)).toEqual({ target: "example", eventType: "stream.online" });
    expect(list.searchParams.get("cursor")).toBe(watchId);
    expect(remove.pathname.endsWith("/" + watchId)).toBe(true);
    expect([post.method, get.method, del.method]).toEqual(["POST", "GET", "DELETE"]);
    for (const init of [post, get, del]) {
      expect(init.redirect).toBe("error");
      expect(init.headers.get("authorization")).toBe("Bearer fixture-token");
    }
  });

  it("retries transient errors and exposes a long Retry-After without waiting", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockResolvedValueOnce(new Response(null, { status: 502 }))
      .mockResolvedValueOnce(Response.json({ watches: [], nextCursor: null }))
      .mockResolvedValueOnce(Response.json({ error: "At capacity", code: "capacity_reached" }, {
        status: 503, headers: { "retry-after": "3600" },
      }));
    vi.stubGlobal("fetch", fetch);
    expect(await watches.list("twitch")).toEqual({ watches: [], nextCursor: null });
    await expect(watches.add("twitch", { target: "example", eventType: "stream.online" })).rejects
      .toMatchObject({ status: 503, code: "capacity_reached", retryAfterMs: 3_600_000 });
    expect(fetch).toHaveBeenCalledTimes(4);
  });
});
