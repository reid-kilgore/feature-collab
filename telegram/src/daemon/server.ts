// Unix socket daemon: owns the SQLite store and the Telegram poller, and serves the CLI's
// newline-delimited JSON requests. One daemon per laptop (one bot, one getUpdates consumer).

import net from "node:net";
import { unlinkSync, openSync, closeSync, writeFileSync, chmodSync, appendFileSync, readFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import {
  socketFile,
  lockFile,
  dbFile,
  logFile,
  getToken,
  readConfig,
  resolveMiniapp,
  resolveHubUrl,
  resolveAskdUrl,
  apiBase,
  redact,
  shortHostname,
  ensureDirs,
} from "../config.ts";
import { Store, newId, newShortId } from "../core/store.ts";
import { appendInquiry, entryFromInboxRow, findInquiry, readInquiries } from "../core/inquiry-log.ts";
import { checkStalledMessages } from "./stall.ts";
import { DispatcherHealer, parseSchedule, processProbes, windowProbes } from "./heal.ts";
import { activeDispatcher, readDispatcherConfig, validDispatcher } from "../dispatcher/config.ts";
import { BOT_COMMANDS_INBOX } from "../transports/telegram/handler.ts";
import { REACTION_HANDED_OFF } from "../transports/telegram/reactions.ts";
import type { QuestionStatus } from "../core/store.ts";
import type { ReplyMarkup } from "../transports/telegram/api.ts";
import { TelegramApi, classifyAttachment } from "../transports/telegram/api.ts";
import { createTelegramPort, BOT_COMMANDS, OPEN_COMMAND } from "../transports/telegram/handler.ts";
import type { HandlerContext } from "../transports/telegram/handler.ts";
import { Poller } from "../transports/telegram/poller.ts";
import { startBatch, cancelBatch, expireBatch, deleteFinishedBatchMessages, isBatchTimedOut, buildResult, advanceOrFinish } from "../core/interaction.ts";
import type { OnResolved } from "../core/interaction.ts";
import { validatePayload, ContractError } from "../contract/payload.ts";
import type { AskPayload, AskResult } from "../contract/payload.ts";
import { markdownToTelegramHtml, splitMessage } from "../core/markdown.ts";
import { singleLinkButton, buttonRows, isHttpUrl, withButtonFallback } from "../core/buttons.ts";
import { renderNotification } from "../transports/telegram/render.ts";
import { TailscaleWatcher, readTailscaleWatchConfig, describeWatchState } from "../inbox/tailscale-watch.ts";
import { pendingTailscaleChecks } from "../inbox/tailscale.ts";
import { createMiniappServer, listenLoopback } from "../miniapp/server.ts";
import { createMenuCountUpdater } from "../miniapp/menu-count.ts";
import { mergedListView } from "../miniapp/views.ts";
import { fetchAskdSets, createAskdAnswering } from "../miniapp/askd.ts";
import type { AskdSource } from "../miniapp/askd.ts";
import { resolveKeyedMessages } from "../core/keyed-messages.ts";
import type { DaemonRequest, DaemonResponse, ResolveResponse, ChannelStatus, DispatcherStatus, TailscaleStatus } from "./protocol.ts";

interface ChannelEntry {
  lastSendAt: number;
  listening: number;
  // When the last listener on this channel went away (0 = never), for "is this channel live".
  lastListenEndAt: number;
}

// Test hook: AGENT_TELEGRAM_SWEEP_MS shortens the interval so a test need not wait 30 s.
const SWEEP_INTERVAL_MS = Number(process.env.AGENT_TELEGRAM_SWEEP_MS) > 0 ? Number(process.env.AGENT_TELEGRAM_SWEEP_MS) : 30000;

// The dispatcher channel's unconsumed-message alarm: a message unread this long is handed to the default
// target by the daemon itself. Test hooks shorten both.
const STALL_AFTER_MS = Number(process.env.AGENT_TELEGRAM_STALL_MS) > 0 ? Number(process.env.AGENT_TELEGRAM_STALL_MS) : 5 * 60_000;
const STALL_CHECK_MS = Number(process.env.AGENT_TELEGRAM_STALL_CHECK_MS) > 0 ? Number(process.env.AGENT_TELEGRAM_STALL_CHECK_MS) : 30_000;

// The dispatcher self-heal (heal.ts): AGENT_TELEGRAM_HEAL_MIN="5,15,60" sets the waits in minutes, "off" disables it.
const HEAL_CHECK_MS = Number(process.env.AGENT_TELEGRAM_HEAL_CHECK_MS) > 0 ? Number(process.env.AGENT_TELEGRAM_HEAL_CHECK_MS) : 30_000;

function log(line: string): void {
  const stamped = `${new Date().toISOString()} ${redact(line)}\n`;
  try {
    appendFileSync(logFile(), stamped, { mode: 0o600 });
  } catch {
    // ignore logging failures
  }
}

export async function runDaemon(): Promise<void> {
  const config = readConfig();
  if (!config) {
    console.error("No config found. Run `tg setup` first.");
    process.exitCode = 1;
    return;
  }
  const token = getToken();
  if (!token) {
    console.error("No bot token found. Run `tg setup --token <token>` first.");
    process.exitCode = 1;
    return;
  }

  ensureDirs();
  if (!acquireLock()) {
    log("another daemon instance is already running; exiting");
    return;
  }

  const store = new Store(dbFile());
  const api = new TelegramApi(token, apiBase());
  const hostname = shortHostname();
  const port = createTelegramPort(api, undefined, log);
  const startedAt = new Date();

  const waiters = new Map<string, Array<(result: AskResult) => void>>();
  // Set once the Mini App is running; a no-op until then.
  let menuChanged = () => {};
  const onResolved: OnResolved = (batchId, result) => {
    menuChanged();
    const list = waiters.get(batchId);
    if (list) {
      for (const resolve of list) resolve(result);
      waiters.delete(batchId);
    }
  };

  // `tg recv --wait` listeners: a count (for the 👀 vs ✍ reaction) plus a list of
  // resolvers woken whenever handler.ts records a new inbox message.
  let listeningCount = 0;
  let inboxWaiters: Array<() => void> = [];
  const isListening = () => listeningCount > 0;
  const notifyInbox = () => {
    const list = inboxWaiters;
    inboxWaiters = [];
    for (const resolve of list) resolve();
  };

  // Per-channel activity, for "Inbox routing with several agents": in-memory only (a
  // daemon restart just falls back to "unrouted" until a channel sends or listens again).
  const channelState = new Map<string, ChannelEntry>();
  const touchChannel = (channel: string): ChannelEntry => {
    let entry = channelState.get(channel);
    if (!entry) {
      entry = { lastSendAt: 0, listening: 0, lastListenEndAt: 0 };
      channelState.set(channel, entry);
    }
    return entry;
  };
  const markSend = (channel: string) => {
    touchChannel(channel).lastSendAt = Date.now();
  };
  // The dispatcher being down is announced once per outage (section 3 of DESIGN-dispatcher.md):
  // a timer starts when a message is queued for it, the notice goes out if the message is still
  // unread when the timer fires, and the next time the dispatcher listens re-arms the notice.
  let outageNotified = false;
  let downTimer: ReturnType<typeof setTimeout> | undefined;
  const markListen = (channel: string, delta: 1 | -1) => {
    const entry = touchChannel(channel);
    entry.listening += delta;
    if (delta === -1) entry.lastListenEndAt = Date.now();
    if (delta === 1 && channel === validDispatcher()?.channel) dispatcherSeen();
  };
  // The dispatcher has just read its queue, so it is alive: the next outage gets its own notice.
  const dispatcherSeen = () => {
    outageNotified = false;
    if (downTimer) clearTimeout(downTimer);
    downTimer = undefined;
  };
  const isChannelListening = (channel: string): boolean => (channelState.get(channel)?.listening ?? 0) > 0;
  const isChannelLive = (channel: string, ttlSeconds: number): boolean => {
    const entry = channelState.get(channel);
    if (!entry) return false;
    return entry.listening > 0 || (entry.lastListenEndAt > 0 && Date.now() - entry.lastListenEndAt < ttlSeconds * 1000);
  };
  // How long the channel has had no listener (0 while one listens). With no listener since this daemon started,
  // the gap runs from the start: a daemon cannot know about a gap before it.
  const noListenerSeconds = (channel: string): number => {
    const entry = channelState.get(channel);
    if (entry && entry.listening > 0) return 0;
    const since = entry && entry.lastListenEndAt > 0 ? entry.lastListenEndAt : startedAt.getTime();
    return Math.max(0, Math.floor((Date.now() - since) / 1000));
  };
  const dispatcherStatus = (): DispatcherStatus => {
    const state = readDispatcherConfig();
    if (state.state === "absent") return { mode: "off" };
    if (state.state === "invalid") return { mode: "invalid", error: state.error };
    const channel = state.config.channel;
    const oldest = store.oldestUnreadAt(channel);
    return {
      mode: state.config.enabled ? "on" : "disabled",
      channel,
      listening: isChannelListening(channel),
      queued: store.countUnreadForChannel(channel),
      noListenerSeconds: noListenerSeconds(channel),
      oldestUnconsumedSeconds: oldest ? Math.max(0, Math.floor((Date.now() - Date.parse(oldest)) / 1000)) : null,
    };
  };
  const dispatcherQueued = () => {
    const d = activeDispatcher();
    if (!d || outageNotified || downTimer) return;
    downTimer = setTimeout(() => {
      downTimer = undefined;
      const now = activeDispatcher();
      if (!now || outageNotified || isChannelListening(now.channel)) return;
      const queued = store.countUnreadForChannel(now.channel);
      if (queued === 0) return;
      outageNotified = true;
      api
        .sendMessage(config.chatId, `Dispatcher is not listening. ${queued} message${queued === 1 ? " is" : "s are"} queued and will be handled when it returns.`)
        .catch((error) => log(`dispatcher down notice failed: ${(error as Error).message}`));
    }, d.downNoticeAfterSeconds * 1000);
  };
  // Reply-to routing is tried first by the caller; this covers steps 2-3: prefer a
  // currently-listening channel (ties broken by most recent send), else the channel that
  // most recently sent anything, else undefined (unrouted).
  const pickActiveChannel = (): string | undefined => {
    let bestListening: string | undefined;
    let bestListeningAt = -1;
    let bestAny: string | undefined;
    let bestAnyAt = -1;
    for (const [channel, entry] of channelState) {
      if (entry.listening > 0 && entry.lastSendAt > bestListeningAt) {
        bestListening = channel;
        bestListeningAt = entry.lastSendAt;
      }
      if (entry.lastSendAt > bestAnyAt) {
        bestAny = channel;
        bestAnyAt = entry.lastSendAt;
      }
    }
    return bestListening ?? bestAny;
  };

  // The Mini App is optional: nothing below runs unless config.json has a "miniapp" block, and
  // a bad block or a busy port is logged and leaves the rest of the daemon running.
  const miniappSettings = resolveMiniapp(config);
  if (miniappSettings && "error" in miniappSettings) log(`mini app disabled: ${miniappSettings.error}`);
  const miniapp = miniappSettings && !("error" in miniappSettings) ? miniappSettings : undefined;
  // askd, on this machine, says what is waiting; the Mini App and the menu button count follow it (src/miniapp/askd.ts).
  const askdUrl = resolveAskdUrl(config);
  const askdSource: AskdSource = () => fetchAskdSets(askdUrl);
  const miniappServer = miniapp
    ? createMiniappServer({
        store,
        port,
        onResolved,
        botToken: token,
        allowedUserId: config.userId,
        secret: miniapp.secret,
        maxAgeSeconds: miniapp.maxAgeSeconds,
        hubUrl: resolveHubUrl(config),
        askd: askdSource,
        askdAnswering: createAskdAnswering(askdUrl),
        log,
      })
    : undefined;
  let miniappUrl: string | undefined;

  const ctx: HandlerContext = {
    store,
    api,
    port,
    onResolved,
    allowed: { chatId: config.chatId, userId: config.userId },
    daemonStartedAt: startedAt,
    isListening,
    notifyInbox,
    channelForMessage: (messageId) => store.getChannelForMessage(messageId),
    pickActiveChannel,
    dispatcher: () => activeDispatcher(),
    isChannelLive,
    isChannelListening,
    dispatcherQueued,
    dispatcherStatus,
    inboxCommandsEnabled: () => {
      const state = readDispatcherConfig();
      return state.state !== "ok" || state.config.inboxCommands;
    },
    logInquiry: (entry) => appendInquiry(entry),
    get miniappUrl() {
      return miniappUrl;
    },
  };

  // Registers the "/" menu Telegram shows in the chat UI. Best-effort: a failure here
  // (network blip, API change) is logged and never stops the daemon from starting.
  if (miniapp && miniappServer) {
    try {
      const bound = await listenLoopback(miniappServer, miniapp.port);
      miniappUrl = miniapp.url;
      log(`mini app listening on 127.0.0.1:${bound}`);
    } catch (error) {
      log(`mini app disabled, could not listen on 127.0.0.1:${miniapp.port}: ${(error as Error).message}`);
    }
  }
  try {
    const dispatcherAtStart = readDispatcherConfig();
    const inboxCommandsAtStart = dispatcherAtStart.state !== "ok" || dispatcherAtStart.config.inboxCommands;
    const menu = inboxCommandsAtStart ? BOT_COMMANDS : BOT_COMMANDS.filter((c) => !BOT_COMMANDS_INBOX.includes(c.command));
    await api.setMyCommands(miniappUrl ? [...menu, OPEN_COMMAND] : menu);
  } catch (error) {
    log(`setMyCommands failed: ${(error as Error).message}`);
  }
  // The button text carries the number of open sets (src/miniapp/menu-count.ts).
  let menuUpdater: ReturnType<typeof createMenuCountUpdater> | undefined;
  let menuTicker: ReturnType<typeof setInterval> | undefined;
  if (miniappUrl) {
    const url = miniappUrl;
    menuUpdater = createMenuCountUpdater({
      getCount: async () => mergedListView(store, await askdSource()).batches.length,
      setText: (text) => api.setChatMenuButton(config.chatId, text, url),
      log,
    });
    menuChanged = () => menuUpdater!.schedule();
    // askd sets that never touch this daemon (a quiz, a link-only set) come and go unseen, so look again every minute.
    menuTicker = setInterval(() => menuUpdater!.schedule(), 60_000);
    menuTicker.unref();
    await menuUpdater.syncNow();
  } else {
    try {
      await api.resetChatMenuButton(config.chatId);
    } catch (error) {
      log(`setChatMenuButton failed: ${(error as Error).message}`);
    }
  }

  await recoverOnStartup(store, port, onResolved, log);

  const poller = new Poller(store, api, ctx, log);
  poller.start();

  // The standing Tailscale re-approval watch: off unless tailscale.json exists. It talks to Reid through
  // the same chat as everything else, and a failure in it is logged, never raised.
  const tailscaleWatcher = new TailscaleWatcher({
    send: async (html, url, key) => {
      const sent = await api.sendMessage(config.chatId, html, {
        html: true,
        ...(url ? { replyMarkup: { inline_keyboard: [[{ text: "Approve", url }]] } } : {}),
      });
      if (key) store.recordKeyedMessage(key, sent.message_id);
    },
    resolve: async (key) => {
      await resolveKey(store, api, config.chatId, key);
    },
    now: () => Date.now(),
    localName: hostname,
    getMeta: (key) => store.getMeta(key),
    setMeta: (key, value) => store.setMeta(key, value),
    log,
    config: () => readTailscaleWatchConfig(log),
    pending: pendingTailscaleChecks,
  });
  tailscaleWatcher.start();
  const tailscaleStatus = (): TailscaleStatus => {
    const c = readTailscaleWatchConfig(() => {});
    if (!c) return { mode: "off" };
    return { mode: "on", rows: describeWatchState((k) => store.getMeta(k), c.hosts, c.reverse, c.local ?? hostname, Date.now()) };
  };

  const notifyUser = (text: string) => api.sendMessage(config.chatId, text).then(() => undefined);

  const sweepTimer = setInterval(() => {
    sweepExpired(store, port, onResolved).catch((error) => log(`sweep error: ${(error as Error).message}`));
    sweepSenderless(store, port, onResolved, notifyUser).catch((error) => log(`senderless sweep error: ${(error as Error).message}`));
  }, SWEEP_INTERVAL_MS);

  // The unconsumed-message alarm (DESIGN-dispatcher.md, "The stall alarm"): runs with no Claude session involved.
  const stallTimer = setInterval(() => {
    checkStalledMessages({ store, api, chatId: config.chatId, log, thresholdMs: STALL_AFTER_MS }).catch((error) => log(`stall alarm error: ${(error as Error).message}`));
  }, STALL_CHECK_MS);

  // The dispatcher self-heal: a session that stays up with no listener (usage limit, login prompt) is restarted by pid.
  const healer = new DispatcherHealer({
    now: Date.now,
    active: () => activeDispatcher() !== undefined,
    listening: () => {
      const d = activeDispatcher();
      return d ? isChannelListening(d.channel) : false;
    },
    noListenerSeconds: () => {
      const d = activeDispatcher();
      return d ? noListenerSeconds(d.channel) : 0;
    },
    findPid: () => {
      const d = activeDispatcher();
      return d ? windowProbes(d.session.tmuxSession, d.session.window).findPid() : undefined;
    },
    screen: () => {
      const d = activeDispatcher();
      return d ? windowProbes(d.session.tmuxSession, d.session.window).screen() : "";
    },
    ...processProbes(),
    notify: (text) => api.sendMessage(config.chatId, text).then(() => undefined),
    audit: (kind, detail) => store.appendAudit(kind, null, null, detail),
    log,
    scheduleMs: parseSchedule(process.env.AGENT_TELEGRAM_HEAL_MIN),
  });
  const healTimer = setInterval(() => {
    healer.tick().catch((error) => log(`dispatcher self-heal error: ${(error as Error).message}`));
  }, HEAL_CHECK_MS);

  const registerInboxWaiter = (resolve: () => void) => {
    inboxWaiters.push(resolve);
  };
  const addListener = (delta: 1 | -1) => {
    listeningCount += delta;
  };

  // Tracked so shutdown() can force-close client connections (an `ask`/`recv --wait`
  // socket left open would otherwise hold the process open past graceful shutdown).
  const openSockets = new Set<net.Socket>();
  let shuttingDown = false;
  const isShuttingDown = () => shuttingDown;

  const server = net.createServer((socket) => {
    openSockets.add(socket);
    socket.once("close", () => openSockets.delete(socket));
    handleConnection(socket, {
      store,
      api,
      port,
      onResolved,
      waiters,
      hostname,
      config,
      startedAt,
      registerInboxWaiter,
      notifyInbox,
      dispatcherSeen,
      notifyUser,
      addListener,
      isListening,
      markSend,
      markListen,
      channelState,
      isShuttingDown,
      dispatcherStatus,
      tailscaleStatus,
      menuChanged: () => menuChanged(),
      miniappUrl: () => miniappUrl,
    }).catch((error) => {
      log(`connection error: ${(error as Error).message}`);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketFile(), () => resolve());
  });
  try {
    chmodSync(socketFile(), 0o600);
  } catch {
    // best-effort
  }
  log(`daemon started, bot=${hostname}, socket=${socketFile()}`);

  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`received ${signal}, shutting down`);
    // Hard floor: whatever else happens, do not let a stuck poll or socket keep the
    // process (and launchd's restart of it) waiting indefinitely.
    const forceExitTimer = setTimeout(() => {
      log("shutdown grace period elapsed, forcing exit");
      process.exit(0);
    }, 3000);
    forceExitTimer.unref();
    try {
      clearInterval(sweepTimer);
      clearInterval(stallTimer);
      clearInterval(healTimer);
      tailscaleWatcher.stop();
      menuUpdater?.stop();
      if (menuTicker) clearInterval(menuTicker);
      for (const socket of openSockets) socket.destroy();
      await Promise.race([poller.stop(), sleep(2500)]);
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (miniappServer?.listening) {
        miniappServer.closeAllConnections();
        await new Promise<void>((resolve) => miniappServer.close(() => resolve()));
      }
      store.close();
      releaseLock();
    } catch (error) {
      log(`error during shutdown: ${(error as Error).message}`);
    } finally {
      clearTimeout(forceExitTimer);
      process.exit(0);
    }
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

// Exclusive lock: a lock file holding the owning PID. A second daemon exits immediately
// unless the lock file is stale (holder process no longer alive), in which case it is
// reclaimed. The socket file is removed so a fresh `net.createServer().listen()` doesn't
// collide with a leftover file from a crashed daemon.
function acquireLock(): boolean {
  const takeLock = (): boolean => {
    try {
      const fd = openSync(lockFile(), "wx");
      writeFileSync(fd, String(process.pid));
      closeSync(fd);
      return true;
    } catch {
      return false;
    }
  };

  if (takeLock()) {
    try {
      unlinkSync(socketFile());
    } catch {
      // ignore: no stale socket
    }
    return true;
  }

  try {
    const pid = Number(readFileSync(lockFile(), "utf8").trim());
    if (pid && processAlive(pid)) return false;
  } catch {
    // fallthrough: unreadable lock file, treat as stale
  }
  try {
    unlinkSync(lockFile());
  } catch {
    // ignore
  }
  if (takeLock()) {
    try {
      unlinkSync(socketFile());
    } catch {
      // ignore
    }
    return true;
  }
  return false;
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function releaseLock(): void {
  try {
    unlinkSync(lockFile());
  } catch {
    // ignore
  }
  try {
    unlinkSync(socketFile());
  } catch {
    // ignore
  }
}

interface ConnectionDeps {
  store: Store;
  api: TelegramApi;
  port: ReturnType<typeof createTelegramPort>;
  onResolved: OnResolved;
  waiters: Map<string, Array<(result: AskResult) => void>>;
  hostname: string;
  config: { chatId: string; userId: string; botUsername: string };
  startedAt: Date;
  registerInboxWaiter: (resolve: () => void) => void;
  notifyInbox: () => void;
  dispatcherSeen: () => void;
  notifyUser: (text: string) => Promise<void>;
  addListener: (delta: 1 | -1) => void;
  isListening: () => boolean;
  markSend: (channel: string) => void;
  markListen: (channel: string, delta: 1 | -1) => void;
  channelState: Map<string, ChannelEntry>;
  isShuttingDown: () => boolean;
  dispatcherStatus: () => DispatcherStatus;
  tailscaleStatus: () => TailscaleStatus;
  // A set was created (resolved sets are reported through onResolved): the menu count may differ.
  menuChanged: () => void;
  // The Mini App's address while it is running, else undefined.
  miniappUrl: () => string | undefined;
}

async function handleConnection(socket: net.Socket, deps: ConnectionDeps): Promise<void> {
  let buffer = "";
  let disconnectedBatchId: string | undefined;

  socket.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    let newlineIndex: number;
    while ((newlineIndex = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, newlineIndex);
      buffer = buffer.slice(newlineIndex + 1);
      if (!line.trim()) continue;
      void handleLine(line);
    }
  });

  // A client may close before its reply is written (a `tg pending` that was killed, a probe with a short
  // timeout). The write then fails with EPIPE as an 'error' event; with no listener Node ends the whole
  // daemon. The 'close' event that follows does the cleanup, so the error itself needs no action.
  socket.on("error", () => {});

  // Callbacks to run when the client goes away, so a `recv --wait` blocked on the inbox stops
  // waiting for a reader that no longer exists (see the recv case below).
  const closeHooks = new Set<() => void>();
  socket.on("close", () => {
    for (const hook of [...closeHooks]) hook();
    // Only a genuine CLI disconnect cancels the question. A daemon-initiated shutdown
    // (graceful restart) destroys this same socket, but the batch must stay pending so a
    // restarted daemon resumes it and `tg wait <id>` can still re-attach (DESIGN.md: "A
    // batch whose CLI socket is gone after restart stays pending until Reid answers").
    if (disconnectedBatchId && !deps.isShuttingDown()) {
      cancelBatch(deps.store, deps.port, deps.onResolved, disconnectedBatchId).catch(() => {});
    }
  });

  const write = (obj: DaemonResponse) => {
    if (!socket.writable) return;
    socket.write(JSON.stringify(obj) + "\n");
  };

  const handleLine = async (line: string) => {
    let request: DaemonRequest;
    try {
      request = JSON.parse(line);
    } catch {
      write({ error: "invalid JSON request" });
      return;
    }
    try {
      switch (request.op) {
        case "notify": {
          const messageId = await sendNotification(deps, request);
          write({ ok: true, ...(messageId !== undefined ? { messageId } : {}) });
          return;
        }
        case "resolve": {
          if (typeof request.key !== "string" || !request.key) throw new Error("resolve needs a key");
          write(await resolveKey(deps.store, deps.api, deps.config.chatId, request.key));
          return;
        }
        case "ask": {
          const payload = validatePayload(request.payload);
          const batchId = createAskBatch(deps, payload, request.askerPath, request.askerTmuxWindow, request.timeoutSeconds, request.onTimeout, request.askerAddress, request.key);
          write({ id: batchId });
          const resultPromise = new Promise<AskResult>((resolve) => {
            const list = deps.waiters.get(batchId) ?? [];
            list.push(resolve);
            deps.waiters.set(batchId, list);
          });
          void startBatch(deps.store, deps.port, batchId).catch((error) => log(`startBatch error: ${(error as Error).message}`));
          disconnectedBatchId = batchId;
          const result = await resultPromise;
          disconnectedBatchId = undefined;
          write({ result });
          return;
        }
        case "status": {
          const pending = deps.store.listPendingQuestions();
          const lastOffset = deps.store.getMeta("last_update_at");
          const unreadByChannel = new Map(deps.store.countUnreadInboxByChannel().map((r) => [r.channel, r.count]));
          const channelNames = new Set<string>([...deps.channelState.keys(), ...unreadByChannel.keys()]);
          channelNames.delete("(unrouted)");
          const channels: ChannelStatus[] = [...channelNames].map((channel) => {
            const entry = deps.channelState.get(channel);
            return {
              channel,
              lastSendAgeSeconds: entry && entry.lastSendAt > 0 ? Math.floor((Date.now() - entry.lastSendAt) / 1000) : null,
              listening: (entry?.listening ?? 0) > 0,
              unread: unreadByChannel.get(channel) ?? 0,
            };
          });
          write({
            alive: true,
            botUsername: deps.config.botUsername,
            hostname: deps.hostname,
            allowedUserId: deps.config.userId,
            allowedChatId: deps.config.chatId,
            pendingCount: pending.length,
            lastUpdateAgeSeconds: lastOffset ? Math.floor((Date.now() - Number(lastOffset)) / 1000) : null,
            startedAt: deps.startedAt.toISOString(),
            unreadInbox: deps.store.countUnreadInbox(),
            listening: deps.isListening(),
            channels,
            dispatcher: deps.dispatcherStatus(),
            tailscale: deps.tailscaleStatus(),
          });
          return;
        }
        case "recv": {
          const channel = request.channel;
          if (!request.peek && channel === validDispatcher()?.channel) deps.dispatcherSeen();
          const takeUnread = () => deps.store.listUnreadInboxForChannel(channel);
          let unread = takeUnread();

          if (unread.length === 0 && request.wait) {
            // One listener on the dispatcher channel: a second would race the first for messages.
            if (channel === validDispatcher()?.channel && (deps.channelState.get(channel)?.listening ?? 0) > 0) {
              write({ error: `the dispatcher channel "${channel}" already has a listener; only one session may run as the dispatcher` });
              return;
            }
            deps.addListener(1);
            deps.markListen(channel, 1);
            const deadline = request.timeoutSeconds ? Date.now() + request.timeoutSeconds * 1000 : undefined;
            // A wake-up can be for another channel's message; keep waiting (against the
            // same overall deadline) until this channel actually has something.
            while (unread.length === 0) {
              const remainingMs = deadline !== undefined ? deadline - Date.now() : undefined;
              if (remainingMs !== undefined && remainingMs <= 0) break;
              const arrived = await new Promise<boolean>((resolve) => {
                let settled = false;
                let timer: ReturnType<typeof setTimeout> | undefined;
                const finish = (value: boolean) => {
                  if (settled) return;
                  settled = true;
                  if (timer) clearTimeout(timer);
                  closeHooks.delete(onClose);
                  resolve(value);
                };
                const onClose = () => finish(false);
                closeHooks.add(onClose);
                deps.registerInboxWaiter(() => finish(true));
                if (remainingMs !== undefined) timer = setTimeout(() => finish(false), remainingMs);
              });
              if (!arrived) break;
              unread = takeUnread();
            }
            deps.addListener(-1);
            deps.markListen(channel, -1);
            // The reader died while we waited: leave the message unread for the next listener.
            if (!socket.writable) return;
            if (unread.length === 0) {
              write({ version: 1, status: "timeout", messages: [] });
              return;
            }
          }

          const messages = unread.map((row) => ({
            id: row.id,
            at: row.at,
            ...(row.text !== null ? { text: row.text } : {}),
            ...(row.photo_path ? { photoPath: row.photo_path } : {}),
            ...(row.file_path ? { filePath: row.file_path } : {}),
            ...(row.tg_message_id !== null ? { tgMessageId: row.tg_message_id } : {}),
            ...(row.reply_to_message_id !== null
              ? {
                  replyTo: {
                    messageId: row.reply_to_message_id,
                    ...(row.reply_quote ? { quote: row.reply_quote } : {}),
                    ...(row.reply_channel ? { channel: row.reply_channel } : {}),
                  },
                }
              : {}),
            ...(row.inquiry_id ? { inquiry: row.inquiry_id } : {}),
          }));
          // Consume only once the reply has been handed to a live socket. A reply written to a
          // closed socket is lost, and so would the message be if it were already consumed.
          if (!socket.writable) return;
          const consumeIds = request.peek ? [] : unread.map((r) => r.id);
          socket.write(JSON.stringify({ version: 1, status: "received", messages }) + "\n", (error) => {
            if (!error && consumeIds.length) deps.store.consumeInbox(consumeIds);
          });
          return;
        }
        case "inquiry": {
          const known = findInquiry(readInquiries(), request.id);
          if (!known) {
            write({ error: `unknown inquiry ${request.id}` });
            return;
          }
          const at = new Date().toISOString();
          if (request.action === "state") {
            appendInquiry({ op: "state", id: known.id, at, state: request.state ?? "handed_off", ...(request.target ? { target: request.target } : {}), ...(request.ref ? { ref: request.ref } : {}) });
            if ((request.state ?? "handed_off") === "handed_off" && known.tgMessageId) {
              void deps.api.setMessageReaction(deps.config.chatId, known.tgMessageId, REACTION_HANDED_OFF);
            }
            write({ ok: true });
            return;
          }
          if (request.action === "asked") {
            if (request.tgMessageId === undefined) {
              write({ error: "asked needs tgMessageId" });
              return;
            }
            appendInquiry({ op: "asked", id: known.id, at, tgMessageId: request.tgMessageId });
            deps.store.recordMessageInquiry(request.tgMessageId, known.id);
            write({ ok: true });
            return;
          }
          // revive: put the logged text back in the dispatcher's inbox as a new unread row.
          const dispatcher = validDispatcher();
          if (!dispatcher) {
            write({ error: "no valid dispatcher.json; there is nowhere to revive to" });
            return;
          }
          const reviveId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
          deps.store.addRevivedInbox({
            id: reviveId,
            text: known.text,
            photo_path: known.photoPath,
            file_path: known.filePath,
            channel: dispatcher.channel,
            tg_message_id: known.tgMessageId,
            inquiry_id: known.id,
          });
          appendInquiry({ op: "revived", id: known.id, at, row: reviveId });
          deps.notifyInbox();
          write({ ok: true, revived: true });
          return;
        }
        case "trial": {
          const dispatcher = validDispatcher();
          if (!dispatcher) {
            write({ error: "no valid dispatcher.json" });
            return;
          }
          const text = request.text.trim();
          if (!text) {
            write({ error: "trial needs text" });
            return;
          }
          const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
          deps.store.addInboxMessage({ id, update_id: null, text, photo_path: null, file_path: null, channel: dispatcher.channel });
          appendInquiry({ op: "received", id, at: new Date().toISOString(), state: "received", text, photoPath: null, filePath: null, routedTo: dispatcher.channel, tgMessageId: null });
          deps.notifyInbox();
          write({ ok: true, id });
          return;
        }
        case "quarantine": {
          // Move unrouted unread messages out of the shared inbox into the inquiry log as
          // "legacy". Each line is written before its row is consumed, so a crash in between
          // duplicates a line on re-run at worst, and never loses a message.
          let byChannel: Array<{ channel: string; count: number; oldest: string }> | undefined;
          let rows;
          if (request.staleChannels) {
            // Skip the dispatcher channel (its queue is live work) and any channel with a listener.
            const exclude = [validDispatcher()?.channel, ...[...deps.channelState].filter(([, e]) => e.listening > 0).map(([c]) => c)].filter((c): c is string => Boolean(c));
            const cutoff = new Date(Date.now() - (request.olderSeconds ?? 86400) * 1000).toISOString();
            rows = deps.store.listUnreadOnChannelsBefore(cutoff, exclude);
            const grouped = new Map<string, { count: number; oldest: string }>();
            for (const row of rows) {
              const g = grouped.get(row.channel!) ?? { count: 0, oldest: row.at };
              g.count++;
              if (row.at < g.oldest) g.oldest = row.at;
              grouped.set(row.channel!, g);
            }
            byChannel = [...grouped].map(([channel, g]) => ({ channel, ...g }));
          } else {
            rows = deps.store.listUnroutedUnread();
          }
          if (!request.dryRun) {
            const logged = new Set(readInquiries().map((i) => i.id));
            for (const row of rows) {
              // A row the log already has (received since this build) gets a state line; an older
              // one is logged now, as legacy.
              if (logged.has(row.id)) appendInquiry({ op: "state", id: row.id, at: new Date().toISOString(), state: "legacy" });
              else appendInquiry(entryFromInboxRow(row, "legacy"));
              deps.store.consumeInbox([row.id]);
            }
          }
          write({ quarantined: rows.length, dryRun: request.dryRun, ...(byChannel ? { byChannel } : {}) });
          return;
        }
        case "pending": {
          const rows = deps.store.listPendingQuestions();
          const items = rows.map((row) => {
            const batch = deps.store.getBatch(row.batch_id)!;
            const payload = JSON.parse(batch.payload_json) as AskPayload;
            const question = payload.questions[row.idx]!;
            return {
              batchId: batch.id,
              questionId: row.id,
              title: payload.title,
              prompt: question.prompt,
              createdAt: row.created_at,
              askerPath: batch.asker_path,
              ...(batch.asker_address ? { sender: batch.asker_address } : {}),
              ...(batch.ask_key ? { key: batch.ask_key } : {}),
            };
          });
          const batches = deps.store.listPendingBatches().map((b) => ({
            id: b.id,
            title: (JSON.parse(b.payload_json) as AskPayload).title ?? null,
            key: b.ask_key,
            sender: b.asker_address,
            created_at: b.created_at,
          }));
          write({ items, batches });
          return;
        }
        case "cancel": {
          let count = 0;
          if (request.key !== undefined) {
            const ids: string[] = [];
            for (const batch of deps.store.listPendingBatchesByKey(request.key)) {
              await cancelBatch(deps.store, deps.port, deps.onResolved, batch.id, { deleteMessages: request.delete === true });
              deps.store.appendAudit("batch_cancelled_by_key", batch.id, null, { key: request.key });
              ids.push(batch.id);
            }
            // With --delete, also remove the messages of asks under this key that already finished (answered in
            // Telegram, so there was nothing pending to cancel).
            let deleted: number | undefined;
            if (request.delete === true) {
              deleted = 0;
              for (const batch of deps.store.listFinishedBatchesByKey(request.key)) {
                deleted += await deleteFinishedBatchMessages(deps.store, deps.port, batch.id);
              }
            }
            write({ cancelled: ids.length, ids, ...(deleted !== undefined ? { deleted } : {}) });
            return;
          }
          if (request.id === "all") {
            for (const batch of deps.store.listPendingBatches()) {
              await cancelBatch(deps.store, deps.port, deps.onResolved, batch.id);
              count++;
            }
          } else {
            const batch = request.id ? deps.store.getBatch(request.id) : undefined;
            if (batch && batch.status === "pending") {
              await cancelBatch(deps.store, deps.port, deps.onResolved, batch.id);
              count = 1;
            }
          }
          write({ cancelled: count });
          return;
        }
        case "sweep": {
          if (request.action === "due") {
            // A question with no asker is cancelled here, never listed: no session can be asked about it.
            await sweepSenderless(deps.store, deps.port, deps.onResolved, deps.notifyUser);
            const now = Date.now();
            const due = deps.store.listSweepDue(SWEEP_STALE_MS, SWEEP_QUIET_MS, now).map((b) => ({
              id: b.id,
              title: (JSON.parse(b.payload_json) as AskPayload).title ?? null,
              key: b.ask_key,
              sender: b.asker_address,
              created_at: b.created_at,
              ageMinutes: Math.round((now - Date.parse(b.created_at)) / 60000),
            }));
            write({ due });
            return;
          }
          const batch = request.id ? deps.store.getBatch(request.id) : undefined;
          if (!batch || batch.status !== "pending") {
            write({ error: `no pending question ${request.id ?? "(no id given)"}` });
            return;
          }
          if (request.action === "ping") {
            deps.store.appendAudit("sweep_ping", batch.id, null, { sender: batch.asker_address });
            write({ ok: true });
            return;
          }
          // askd asks tg itself, from a process of its own, and ends the question on an answer, on its own expiry,
          // or by `tg cancel --key`. The session this sweep nudges is not the waiter, so it being out of reach
          // says nothing about the question. Nothing is recorded and nothing is cancelled, however often it is asked.
          if (isAskdOwned(batch)) {
            write({ ok: true, cancelled: false, deferred: "owned-by-askd" });
            return;
          }
          if (deps.store.hasAnswerProgress(batch.id)) {
            write({ error: `refusing to cancel ${batch.id}: the user has already answered or skipped part of it, or is answering it now. Only \`tg cancel ${batch.id}\` by the asker or the user can cancel it.` });
            return;
          }
          // A failed lookup of the sender is weak evidence that it is gone. The first unreachable report is
          // recorded and nothing is cancelled; a second one, at least one sweep interval later with no ping
          // between, cancels.
          const now = Date.now();
          const lastPing = deps.store.lastAuditAt(batch.id, "sweep_ping");
          const firstAt = deps.store.lastAuditAt(batch.id, "sweep_unreachable");
          const firstCounts = firstAt !== undefined && (lastPing === undefined || firstAt > lastPing);
          if (!firstCounts) {
            deps.store.appendAudit("sweep_unreachable", batch.id, null, { sender: batch.asker_address });
            write({ ok: true, cancelled: false, deferred: "first-unreachable" });
            return;
          }
          if (now - Date.parse(firstAt) < SWEEP_RECHECK_MS) {
            write({ ok: true, cancelled: false, deferred: "too-soon" });
            return;
          }
          await cancelBatch(deps.store, deps.port, deps.onResolved, batch.id);
          deps.store.appendAudit("sweep_cancel", batch.id, null, { sender: batch.asker_address });
          write({ ok: true, cancelled: true });
          return;
        }
        case "wait": {
          const batch = deps.store.getBatch(request.id);
          if (!batch) {
            write({ error: `unknown batch ${request.id}` });
            return;
          }
          if (batch.result_json) {
            write({ result: JSON.parse(batch.result_json) as AskResult });
            return;
          }
          const resultPromise = new Promise<AskResult>((resolve) => {
            const list = deps.waiters.get(request.id) ?? [];
            list.push(resolve);
            deps.waiters.set(request.id, list);
          });
          disconnectedBatchId = undefined; // reattach does not cancel on disconnect
          const result = await resultPromise;
          write({ result });
          return;
        }
        default:
          write({ error: `unknown op` });
      }
    } catch (error) {
      if (error instanceof ContractError) {
        write({ error: error.message + (error.issues.length ? `: ${JSON.stringify(error.issues)}` : "") });
      } else {
        write({ error: redact((error as Error).message ?? String(error)) });
      }
    }
  };
}

// The dispatcher's sweep: a question open longer than an hour is asked about; one asked about is left
// alone for three hours.
const SWEEP_STALE_MS = 60 * 60 * 1000;
const SWEEP_QUIET_MS = 3 * 60 * 60 * 1000;
// Two unreachable reports at least this far apart (one dispatcher sweep interval) are needed to cancel.
const SWEEP_RECHECK_MS = 30 * 60 * 1000;
// A question asked by askd (ask key `askd-<set id>`) is never cancelled by the sweep; askd ends it itself.
const ASKD_KEY_PREFIX = "askd-";
function isAskdOwned(batch: { ask_key: string | null }): boolean {
  return batch.ask_key?.startsWith(ASKD_KEY_PREFIX) === true;
}

function createAskBatch(
  deps: ConnectionDeps,
  payload: AskPayload,
  askerPath: string,
  askerTmuxWindow: string | undefined,
  timeoutSeconds: number | undefined,
  onTimeout: "cancel" | "default" | undefined,
  askerAddress?: string,
  key?: string,
): string {
  const id = newId();
  const effectiveTimeoutSeconds = timeoutSeconds ?? payload.timeoutSeconds;
  const timeoutAt = effectiveTimeoutSeconds ? new Date(Date.now() + effectiveTimeoutSeconds * 1000).toISOString() : null;
  deps.store.createBatch({
    id,
    status: "pending",
    asker_path: askerPath,
    asker_tmux_window: askerTmuxWindow ?? null,
    asker_address: askerAddress ?? null,
    ask_key: key ?? payload.key ?? null,
    payload_json: JSON.stringify(payload),
    timeout_at: timeoutAt,
    on_timeout: onTimeout ?? payload.onTimeout ?? "cancel",
    chat_id: deps.config.chatId,
    user_id: deps.config.userId,
  });
  deps.menuChanged();
  payload.questions.forEach((_q, idx) => {
    deps.store.createQuestion({
      id: newId(),
      batch_id: id,
      idx,
      short_id: newShortId(),
      status: (idx === 0 ? "waiting" : "waiting") as QuestionStatus,
      selected_json: null,
      text_answer: null,
      message_id: null,
      force_reply_message_id: null,
    });
  });
  deps.store.appendAudit("batch_created", id, null, { askerPath });
  return id;
}

// Delete (or, when Telegram refuses, edit to "Resolved.") every open message sent under this key.
function resolveKey(store: Store, api: TelegramApi, chatId: string, key: string): Promise<ResolveResponse> {
  return resolveKeyedMessages(
    store,
    {
      tryDelete: (c, m) => api.tryDeleteMessage(c, m),
      edit: (c, m, text) => api.editMessageText(c, m, text, { replyMarkup: { inline_keyboard: [] } }),
    },
    chatId,
    key,
  );
}

async function sendNotification(
  deps: ConnectionDeps,
  request: {
    level: "info" | "success" | "warning" | "error";
    title?: string;
    body?: string;
    imagePath?: string;
    filePath?: string;
    caption?: string;
    channel: string;
    replyToMessageId?: number;
    inquiryId?: string;
    sender?: string;
    buttons?: Array<{ text: string; url: string }>;
    noButton?: boolean;
    miniappSet?: string;
    key?: string;
  },
): Promise<number | undefined> {
  const bodyHtml = request.body ? markdownToTelegramHtml(request.body) : undefined;
  const text = renderNotification(request.level, request.title, bodyHtml, request.sender);

  let firstMessageId: number | undefined;
  const recordSent = (messageId: number) => {
    if (firstMessageId === undefined) firstMessageId = messageId;
    deps.store.recordMessageChannel(messageId, request.channel);
    if (request.inquiryId) deps.store.recordMessageInquiry(messageId, request.inquiryId);
    if (request.key) deps.store.recordKeyedMessage(request.key, messageId);
    deps.markSend(request.channel);
  };

  // Explicit buttons win; otherwise a lone link in the text (or the caption) becomes one, unless switched off.
  const explicit = (request.buttons ?? []).filter((b) => b.text && isHttpUrl(b.url));
  const auto = explicit.length || request.noButton ? undefined : singleLinkButton(request.caption ?? request.body);
  const urlMarkup = buttonRows(explicit.length ? explicit : auto ? [auto] : []);
  const markup = request.miniappSet ? withMiniappButton(urlMarkup, miniappSetUrl(deps, request.miniappSet)) : urlMarkup;

  const attachmentPath = request.imagePath ?? request.filePath;
  if (attachmentPath) {
    const { kind } = await classifyAttachment(attachmentPath);
    const captionSource = request.caption ?? request.body;
    const caption = captionSource ? markdownToTelegramHtml(captionSource) : undefined;
    const captionFits = caption !== undefined && caption.length <= 1024;
    const inlineCaption = captionFits ? caption : undefined;
    // The buttons ride on the attachment, or on the follow-up text when the caption was too long for it.
    const onAttachment = captionFits || caption === undefined ? markup : undefined;
    if (kind === "photo" && request.imagePath) {
      const sent = await withButtonFallback(onAttachment, (m) => deps.api.sendPhoto(deps.config.chatId, request.imagePath!, inlineCaption, m as ReplyMarkup | undefined), log);
      recordSent(sent.message_id);
    } else {
      const sent = await withButtonFallback(onAttachment, (m) => deps.api.sendDocument(deps.config.chatId, attachmentPath, inlineCaption, m as ReplyMarkup | undefined), log);
      recordSent(sent.message_id);
    }
    if (caption !== undefined && !captionFits) {
      await sendTextWithFallback(deps, caption, recordSent, undefined, markup);
    }
    return firstMessageId;
  }

  await sendTextWithFallback(deps, text, recordSent, request.replyToMessageId, markup);
  return firstMessageId;
}

// The Mini App address with the set to open: the page reads ?set= when it starts.
function miniappSetUrl(deps: ConnectionDeps, setId: string): string {
  const base = deps.miniappUrl();
  if (!base) throw new Error("the Mini App is not set up on this machine");
  if (!/^[0-9a-f]{12}$/.test(setId)) throw new Error("not an askd set id");
  const url = new URL(base);
  url.searchParams.set("set", setId);
  return url.href;
}

// An inline button that opens the Mini App (Telegram allows web_app buttons in a private chat), above any url buttons.
function withMiniappButton(markup: ReturnType<typeof buttonRows>, url: string): ReplyMarkup {
  return { inline_keyboard: [[{ text: "Answer in the app", web_app: { url } }], ...(markup?.inline_keyboard ?? [])] };
}

async function sendTextWithFallback(deps: ConnectionDeps, html: string, recordSent: (messageId: number) => void, replyToMessageId?: number, markup?: ReplyMarkup): Promise<void> {
  const chunks = splitMessage(html);
  for (const [index, chunk] of chunks.entries()) {
    const replyTo = index === 0 ? replyToMessageId : undefined;
    // Buttons go under the last chunk, where the reader ends up.
    const chunkMarkup = index === chunks.length - 1 ? markup : undefined;
    try {
      const sent = await withButtonFallback(chunkMarkup, (m) => deps.api.sendMessage(deps.config.chatId, chunk, { html: true, replyToMessageId: replyTo, replyMarkup: m as ReplyMarkup | undefined }), log);
      recordSent(sent.message_id);
    } catch (error) {
      const message = (error as Error).message ?? "";
      if (message.toLowerCase().includes("parse")) {
        // Formatting must never sink a notification: retry as plain text with tags stripped.
        const plain = chunk.replace(/<[^>]+>/g, "");
        const sent = await withButtonFallback(chunkMarkup, (m) => deps.api.sendMessage(deps.config.chatId, plain, { replyToMessageId: replyTo, replyMarkup: m as ReplyMarkup | undefined }), log);
        recordSent(sent.message_id);
      } else {
        throw error;
      }
    }
  }
}

export async function recoverOnStartup(store: Store, port: ReturnType<typeof createTelegramPort>, onResolved: OnResolved, logFn: (l: string) => void): Promise<void> {
  const pending = store.listPendingBatches();
  for (const batch of pending) {
    if (isBatchTimedOut(batch)) {
      await expireBatch(store, port, onResolved, batch.id);
      continue;
    }
    // A live question with no chat message was marked live by a Mini App submit that the crash
    // interrupted: nothing in chat can answer it, so put it back to waiting.
    for (const q of store.listQuestionsForBatch(batch.id)) {
      if ((q.status === "pending" || q.status === "awaiting_text") && q.message_id === null) {
        store.updateQuestion(q.id, { status: "waiting" });
      }
    }
    const questions = store.listQuestionsForBatch(batch.id);
    const live = questions.find((q) => q.status === "pending" || q.status === "awaiting_text");
    // Nothing sent yet (crash between insert and send); a "waiting" head-of-line question; or a
    // question moved to chat ahead of its turn, with the questions before it still waiting.
    const anyWaiting = questions.some((q) => q.status === "waiting");
    if (!live || anyWaiting) {
      try {
        if (questions.every((q) => q.status === "waiting")) await startBatch(store, port, batch.id);
        else await advanceOrFinish(store, port, onResolved, batch.id);
      } catch (error) {
        logFn(`recovery startBatch failed for ${batch.id}: ${(error as Error).message}`);
      }
    }
  }
}

async function sweepExpired(store: Store, port: ReturnType<typeof createTelegramPort>, onResolved: OnResolved): Promise<void> {
  const pending = store.listPendingBatches();
  for (const batch of pending) {
    if (isBatchTimedOut(batch)) {
      await expireBatch(store, port, onResolved, batch.id);
    }
  }
}

// A question open for over an hour that names no asker cannot be asked about, so the daemon cancels it
// itself: no dispatcher step, one notice to the user, one audit row. A sender that merely looks gone is
// not judged here: the daemon cannot see which sessions are alive (only a session's ListAgents can), so
// the dispatcher decides that through the sweep nudge and records it with `tg dispatcher sweep cancel`.
export async function sweepSenderless(
  store: Store,
  port: ReturnType<typeof createTelegramPort>,
  onResolved: OnResolved,
  notifyUser: (text: string) => Promise<void>,
): Promise<void> {
  for (const batch of store.listSenderlessStale(SWEEP_STALE_MS)) {
    await cancelBatch(store, port, onResolved, batch.id);
    store.appendAudit("sweep_cancel", batch.id, null, { sender: null, by: "daemon" });
    await notifyUser(`Cancelled the open question ${batch.id}: it had been open over an hour and named no session to ask about it.`).catch((error) => log(`senderless notice failed: ${(error as Error).message}`));
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
