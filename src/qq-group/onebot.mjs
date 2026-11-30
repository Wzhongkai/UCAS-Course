import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import WebSocket, { WebSocketServer } from "ws";

function hashToken(value) {
  return createHash("sha256").update(String(value)).digest();
}

function tokensEqual(a, b) {
  return timingSafeEqual(hashToken(a), hashToken(b));
}

function unescapeCq(value) {
  return String(value)
    .replaceAll("&#91;", "[")
    .replaceAll("&#93;", "]")
    .replaceAll("&#44;", ",")
    .replaceAll("&amp;", "&");
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const SLASH_GROUP_COMMAND = /^[/／](?:帮助$|菜单$|指令$|help$|绑定状态$|解绑(?:学号)?$|绑定(?:学号)?(?:\s*\S*)?$|签到(?:\s+.{1,120})?$)/iu;
const KNOWN_BOT_QQ = /^(?:2854\d{6}|3889\d{6,})$/u;

/**
 * Extract mention state and plain text command from an OneBot 11 message event.
 */
export function extractOneBotMessage(event, selfId) {
  const botId = String(selfId ?? "");
  const isGroup = event?.message_type === "group";
  const segments = Array.isArray(event?.message) ? event.message : null;
  if (segments) {
    const atBot = !isGroup || segments.some((seg) => seg?.type === "at" && String(seg.data?.qq ?? "") === botId);
    const text = segments
      .filter((seg) => seg?.type === "text" && typeof seg.data?.text === "string")
      .map((seg) => seg.data.text)
      .join("")
      .trim();
    const mentioned = atBot || (isGroup && SLASH_GROUP_COMMAND.test(text));
    return { mentioned, text };
  }
  const raw = typeof event?.message === "string"
    ? event.message
    : (typeof event?.raw_message === "string" ? event.raw_message : "");
  if (!isGroup) {
    return { mentioned: true, text: unescapeCq(raw).trim() };
  }
  if (!botId) return { mentioned: false, text: "" };
  const atPattern = new RegExp(`\\[CQ:at,qq=${escapeRegExp(botId)}(?:,[^\\]]*)?\\]`, "gu");
  const atBot = atPattern.test(raw);
  const stripped = raw.replace(atPattern, "");
  const text = unescapeCq(stripped).trim();
  const mentioned = atBot || SLASH_GROUP_COMMAND.test(text);
  return { mentioned, text };
}

/**
 * Create an OneBot 11 WebSocket gateway supporting Forward WS client and Reverse WS server modes.
 */
export function createOneBotGateway({
  groupId,
  adminId,
  isAllowedGroup = (incomingGroupId) => Boolean(groupId) && String(incomingGroupId) === String(groupId),
  isAdmin = (incomingUserId) => Boolean(adminId) && String(incomingUserId) === String(adminId),
  handleCommand,
  wsUrl,
  listenHost = "127.0.0.1",
  listenPort,
  token = "",
  WebSocketImpl = WebSocket,
  WebSocketServerImpl = WebSocketServer,
  onStatus = () => {},
  log = () => {},
  reconnectMs = 3000
}) {
  const hasUrl = typeof wsUrl === "string" && wsUrl.trim().length > 0;
  const hasPort = listenPort !== undefined && listenPort !== null && listenPort !== "";
  if (hasUrl === hasPort) {
    throw new Error("请配置 OneBot 正向 wsUrl 或反向 listenPort（二选一）");
  }
  if (hasUrl && !/^wss?:\/\//iu.test(wsUrl)) {
    throw new Error("OneBot wsUrl 必须以 ws:// 或 wss:// 开头");
  }
  if (hasPort && (!Number.isInteger(Number(listenPort)) || Number(listenPort) < 1 || Number(listenPort) > 65535)) {
    throw new Error("OneBot listenPort 无效");
  }
  if (hasPort && !token) {
    throw new Error("OneBot 反向 WebSocket 模式必须配置 token");
  }

  let stopped = true;
  let activeSocket = null;
  let wss = null;
  let reconnectTimer;
  let failures = 0;
  let generation = 0;
  let queued = 0;
  let tail = Promise.resolve();
  const seenIds = new Set();
  const rates = new Map();

  function rememberMessageId(id) {
    if (id === undefined || id === null || id === "") return true;
    const key = String(id);
    if (seenIds.has(key)) return false;
    seenIds.add(key);
    if (seenIds.size > 2000) {
      const oldest = seenIds.values().next().value;
      if (oldest !== undefined) seenIds.delete(oldest);
    }
    return true;
  }

  function allowedRate(senderKey, limit = 8) {
    const minute = Math.floor(Date.now() / 60_000);
    const item = rates.get(senderKey);
    if (rates.size > 2000) {
      for (const [id, value] of rates) {
        if (value.minute !== minute) rates.delete(id);
      }
    }
    const next = item?.minute === minute ? { minute, count: item.count + 1 } : { minute, count: 1 };
    rates.set(senderKey, next);
    return next.count <= limit;
  }

  function sendAction(socket, action, params) {
    if (!socket || socket.readyState !== 1) return;
    socket.send(JSON.stringify({ action, params, echo: randomUUID() }));
  }

  let knownBotQq = "";

  function emitStatus(connected, botQq = knownBotQq) {
    if (botQq) knownBotQq = String(botQq);
    try {
      onStatus({ connected, botQq: knownBotQq, updatedAt: new Date().toISOString() });
    } catch {}
  }

  async function processEvent(event, socket) {
    if (event?.self_id != null && !knownBotQq) {
      knownBotQq = String(event.self_id);
      emitStatus(true, knownBotQq);
    }
    if (event?.post_type === "meta_event") {
      if (event.meta_event_type === "lifecycle" && event.sub_type === "connect") {
        const self = event.self_id != null ? String(event.self_id) : "";
        emitStatus(true, self);
        log(`OneBot 11 已连接（机器人 QQ ${self || "未知"}）`);
      }
      return;
    }
    if (event?.post_type !== "message") return;
    const selfId = event.self_id != null ? String(event.self_id) : "";
    const userId = event.user_id != null ? String(event.user_id) : "";
    if (!userId || (selfId && userId === selfId)) return;
    if (event.is_robot === true || event.sender?.is_robot === true || KNOWN_BOT_QQ.test(userId)) return;
    if (!rememberMessageId(event.message_id)) return;

    if (event.message_type === "group") {
      const incomingGroupId = event.group_id != null ? String(event.group_id) : "";
      if (!incomingGroupId || !isAllowedGroup(incomingGroupId)) return;
      const { mentioned, text } = extractOneBotMessage(event, selfId);
      if (!mentioned) return;
      if (!allowedRate(`group:${userId}`)) return;
      let reply = "";
      try {
        reply = await handleCommand({ userId, groupId: incomingGroupId, content: text });
      } catch {
        reply = "暂时无法完成操作，请稍后再试。";
      }
      if (reply) {
        const prefix = reply.includes("\n") ? "\n" : " ";
        sendAction(socket, "send_group_msg", {
          group_id: Number(incomingGroupId),
          message: [
            { type: "at", data: { qq: userId } },
            { type: "text", data: { text: `${prefix}${reply}` } }
          ]
        });
      }
      return;
    }

    if (event.message_type === "private") {
      if (!isAdmin(userId)) return;
      const { text } = extractOneBotMessage(event, selfId);
      if (!allowedRate(`private:${userId}`)) return;
      let reply = "";
      try {
        reply = await handleCommand({ userId, content: text });
      } catch {
        reply = "暂时无法完成操作，请稍后再试。";
      }
      if (reply) {
        sendAction(socket, "send_private_msg", {
          user_id: Number(userId),
          message: [{ type: "text", data: { text: reply } }]
        });
      }
    }
  }

  function attachSocket(socket, version) {
    activeSocket = socket;
    socket.on("message", (raw) => {
      if (stopped || version !== generation) return;
      let event;
      try {
        event = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (!event || typeof event !== "object") return;
      if (queued >= 100) return;
      queued++;
      tail = tail.catch(() => {}).then(async () => {
        try {
          if (stopped || version !== generation) return;
          await processEvent(event, socket);
        } finally {
          queued--;
        }
      });
    });
  }

  function scheduleReconnect() {
    if (stopped || reconnectTimer || !hasUrl) return;
    const delay = Math.min(60_000, reconnectMs * 2 ** Math.min(failures++, 5));
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      connectForward();
    }, delay);
  }

  function connectForward() {
    if (stopped) return;
    const version = ++generation;
    const headers = token ? { Authorization: `Bearer ${token}` } : undefined;
    let socket;
    try {
      socket = new WebSocketImpl(wsUrl, {
        ...(headers ? { headers } : {}),
        maxPayload: 1024 * 1024,
        handshakeTimeout: 15_000
      });
    } catch {
      log("OneBot 11 连接初始化失败，稍后重试");
      scheduleReconnect();
      return;
    }
    attachSocket(socket, version);
    socket.on("open", () => {
      if (version !== generation) return;
      failures = 0;
      emitStatus(true);
      log("OneBot 11 正向 WebSocket 已连接");
    });
    socket.on("error", () => {
      if (version !== generation) return;
      emitStatus(false);
      log("OneBot 11 连接异常，将自动重连");
    });
    socket.on("close", () => {
      if (version !== generation) return;
      if (activeSocket === socket) activeSocket = null;
      emitStatus(false);
      scheduleReconnect();
    });
  }

  function startReverse() {
    const version = ++generation;
    const server = new WebSocketServerImpl({
      host: listenHost,
      port: Number(listenPort),
      maxPayload: 1024 * 1024
    });
    wss = server;
    server.on("connection", (socket, request) => {
      if (stopped || version !== generation) {
        socket.close(1001, "Server stopping");
        return;
      }
      const authHeader = String(request?.headers?.authorization ?? "");
      const bearerMatch = /^Bearer\s+(.+)$/iu.exec(authHeader);
      const url = new URL(request?.url || "/", "http://127.0.0.1");
      const provided = bearerMatch?.[1] ?? url.searchParams.get("access_token") ?? "";
      if (!provided || !tokensEqual(provided, token)) {
        socket.close(1008, "Unauthorized");
        return;
      }
      if (activeSocket && activeSocket !== socket) {
        activeSocket.terminate();
      }
      attachSocket(socket, version);
      emitStatus(true);
      socket.on("close", () => {
        if (activeSocket === socket) activeSocket = null;
        emitStatus(false);
      });
      log("OneBot 11 反向 WebSocket 客户端已接入");
    });
    return new Promise((resolve, reject) => {
      server.once("error", reject);
      server.once("listening", () => {
        server.off("error", reject);
        log(`OneBot 11 反向 WebSocket 监听 ws://${listenHost}:${listenPort}`);
        resolve();
      });
    });
  }

  return {
    async start() {
      if (!stopped) return;
      stopped = false;
      if (hasPort) {
        await startReverse();
      } else {
        connectForward();
      }
    },
    async stop() {
      stopped = true;
      generation++;
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
      activeSocket?.terminate();
      activeSocket = null;
      if (wss) {
        const server = wss;
        wss = null;
        for (const client of server.clients) client.terminate();
        await new Promise((done) => server.close(done));
      }
      await tail.catch(() => {});
    },
    async idle() {
      await tail;
    }
  };
}
