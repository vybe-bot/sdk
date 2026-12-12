import { describe, expect, it } from "vitest";
import { voteUrl } from "./index.js";
describe("configured vote URL", () => {
 it("preserves the authoritative listing URL", () => expect(voteUrl({VYBEBOT_VOTE_URL:"https://vybebot.com/explore/project"})).toBe("https://vybebot.com/explore/project"));
 it("rejects missing or unsafe settings", () => {
  for (const value of [undefined,"http://example.com","https://user:pass@example.com","https://example.com/#secret"]) expect(() => voteUrl({VYBEBOT_VOTE_URL:value})).toThrow();
 });
});
