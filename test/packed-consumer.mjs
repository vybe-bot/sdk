import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

const project = mkdtempSync(join(tmpdir(), "vybebot-sdk-consumer-"));
const npmCli = process.env.npm_execpath;
if (!npmCli) throw new Error("Run the consumer test with npm run test:pack");

function run(args, cwd) {
  const result = spawnSync(process.execPath, args, { cwd, stdio: "inherit" });
  assert.equal(result.status, 0, result.error?.message);
}

try {
  const packed = spawnSync(process.execPath, [npmCli, "pack", "--json", "--pack-destination", project], {
    cwd: process.cwd(), stdio: ["ignore", "pipe", "inherit"], encoding: "utf8",
  });
  assert.equal(packed.status, 0, packed.error?.message);
  const [{ filename }] = JSON.parse(packed.stdout.slice(packed.stdout.indexOf("[")));
  writeFileSync(join(project, "package.json"), JSON.stringify({ private: true, type: "module" }));
  run([npmCli, "install", "--omit=optional", "--no-audit", "--no-fund", "./" + filename], project);
  run(["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { createServer } from "node:http";
    import { onVybeBotEvent, setVybeBotReady, startVybeBotEventServer } from "@vybebot/sdk/events";
    import { signEnvelope, signingVectors } from "@vybebot/sdk/testing";
    import { watches } from "@vybebot/sdk/connectors";
    assert.equal(typeof watches.list, "function");
    const probe = createServer();
    await new Promise(resolve => probe.listen(0, resolve));
    process.env.PORT = String(probe.address().port);
    await new Promise(resolve => probe.close(resolve));
    process.env.VYBEBOT_EVENTS_SECRET = signingVectors.secret;
    let calls = 0;
    onVybeBotEvent("twitch", "stream.online", () => { calls++; });
    const server = await startVybeBotEventServer();
    try {
      const { rawBody, headers } = signEnvelope(signingVectors.event, signingVectors.secret);
      const send = () => fetch("http://127.0.0.1:" + process.env.PORT + "/vybebot/events", { method: "POST", body: rawBody, headers });
      assert.equal((await send()).status, 503);
      setVybeBotReady(true);
      assert.equal((await send()).status, 200);
      assert.equal((await send()).status, 200);
      assert.equal(calls, 1);
    } finally {
      server.close();
    }
  `], project);
  // Votes use Express, an optional peer: install it the way a bot would.
  run([npmCli, "install", "--no-audit", "--no-fund", "express@^5.1.0"], project);
  run(["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { mkdtempSync } from "node:fs";
    import { tmpdir } from "node:os";
    import { join } from "node:path";
    import { createConfiguredVoteReceiver, signVoteBody, voteUrl, VOTE_WEBHOOK_PATH } from "@vybebot/sdk/votes";
    assert.equal(VOTE_WEBHOOK_PATH, "/votes/webhook");
    assert.match(signVoteBody("s", "1700000000", Buffer.from("{}")), /^v1=[a-f0-9]{64}$/);
    assert.equal(voteUrl({ VYBEBOT_VOTE_URL: "https://vybebot.com/explore/x" }), "https://vybebot.com/explore/x");
    const receiver = createConfiguredVoteReceiver(() => {}, {
      PERSISTENT_DATA_DIR: mkdtempSync(join(tmpdir(), "votes-")),
      VYBEBOT_VOTE_SIGNING_SECRET: "x".repeat(32),
      VYBEBOT_VOTE_PROJECT_ID: "project-1",
      VYBEBOT_VOTE_LISTING_ID: "listing-1",
      VYBEBOT_VOTE_APPLICATION_ID: "123456789012345678",
    });
    assert.equal(typeof receiver.router, "function");
    receiver.inbox.close();
  `], project);
} finally {
  rmSync(project, { recursive: true, force: true });
}

