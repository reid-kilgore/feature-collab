// A client that closes its socket before the daemon replies must not end the daemon. On 2026-12-18 the
// daemon on REDD-mason died with an unhandled EPIPE from a reply to `pending` (server.ts, the write after
// a client had gone); launchd restarted it, and until then no Telegram message could be sent.

import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { setupHarness, sleep, waitForSocketAt, daemonSocketPath } from "./support/harness.ts";

function hitAndRun(socketPath: string): Promise<void> {
  return new Promise((resolve) => {
    const socket = net.createConnection(socketPath, () => {
      // Several requests in one write: the daemon answers the first to a peer that is already gone,
      // and the next write gets EPIPE.
      socket.write('{"op":"pending"}\n'.repeat(8), () => {
        socket.destroy();
        resolve();
      });
    });
    socket.on("error", () => resolve());
  });
}

test("a client that leaves before the reply does not end the daemon", async () => {
  const h = await setupHarness();
  try {
    const daemon = h.spawnCli(["daemon"]);
    let exited = false;
    daemon.on("exit", () => {
      exited = true;
    });
    await waitForSocketAt(daemonSocketPath(h.home));

    for (let i = 0; i < 25; i++) await hitAndRun(daemonSocketPath(h.home));
    await sleep(300);

    assert.equal(exited, false, "the daemon must still be running");
    const status = await h.runCli(["status"]);
    assert.match(status.stdout, /pending questions: 0/);

    daemon.kill("SIGKILL");
  } finally {
    await h.teardown();
  }
});
