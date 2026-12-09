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
} finally {
  rmSync(project, { recursive: true, force: true });
}

