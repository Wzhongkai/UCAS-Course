import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { createPacedSender, QqApiError, QqClient } from "../qq/client.mjs";
import { createGateway } from "../qq/gateway.mjs";
import { createInbox } from "../qq/inbox.mjs";
import { createGroupAdmin } from "./admin.mjs";
import { createGroupCommands } from "./commands.mjs";
import { createOneBotGateway } from "./onebot.mjs";
import { createGroupLoginVerifier, createGroupSign } from "./sign.mjs";
import { openGroupStore, validOpenId } from "./store.mjs";

const log = (message) => console.log(`[QQ 群签到] ${message}`);
const validQqNumber = (value) => typeof value === "string" && /^\d{5,16}$/u.test(value);

function requireSetting(name, valid, value = process.env[name] ?? "") {
  if (!valid(value)) throw new Error(`请配置 ${name}`);
  return value;
}

function createOfficialGateway({ store, adminId, signNow, verifyLogin, directory }) {
  const appId = requireSetting("QQ_GROUP_APP_ID", (value) => /^\d{1,32}$/u.test(value));
  const appSecret = requireSetting("QQ_GROUP_APP_SECRET", Boolean);
  const groupId = requireSetting("QQ_GROUP_OPENID", validOpenId);
  const inboxSecret = requireSetting("QQ_GROUP_INBOX_SECRET", (value) => /^[a-f0-9]{64}$/iu.test(value));

  const inbox = createInbox({ directory, appId, secret: inboxSecret });
  const shutdown = new AbortController();
  const api = new QqClient({ appId, appSecret, signal: shutdown.signal });
  const sendPrivate = createPacedSender(api, { signal: shutdown.signal });
  const handleCommand = createGroupCommands({ store, adminId, signNow, verifyLogin });
  const send = async (recipient, content, { msgId, msgSeq } = {}) => {
    if (!recipient.startsWith("group:")) return sendPrivate(recipient, content, { msgId, msgSeq });
    const member = recipient.slice("group:".length);
    if (!validOpenId(member) || !msgId) throw new QqApiError();
    const result = await api.call(`/v2/groups/${encodeURIComponent(groupId)}/messages`, {
      method: "POST",
      body: { content: `<qqbot-at-user id="${member}" /> ${content}`, msg_type: 0, msg_id: msgId, msg_seq: msgSeq }
    });
    if (!result?.id) throw new QqApiError();
    return result;
  };
  const gateway = createGateway({
    api, inbox, groupId, handleCommand, send, log,
    store: { setRuntimeStatus: () => {} }
  });
  return {
    start: () => gateway.start(),
    stop: async () => {
      shutdown.abort();
      await gateway.stop();
    }
  };
}

async function start() {
  const protocol = (process.env.QQ_GROUP_PROTOCOL || "official").trim().toLowerCase();
  if (protocol !== "official" && protocol !== "onebot") {
    throw new Error("QQ_GROUP_PROTOCOL 仅支持 official 或 onebot");
  }
  const adminToken = requireSetting("QQ_GROUP_ADMIN_TOKEN", (value) => /^[!-~]{24,128}$/u.test(value));
  const adminHost = process.env.QQ_GROUP_ADMIN_HOST || "127.0.0.1";
  if (adminHost !== "127.0.0.1" && adminHost !== "0.0.0.0") {
    throw new Error("QQ_GROUP_ADMIN_HOST 仅允许 127.0.0.1 或 0.0.0.0");
  }
  const port = Number(process.env.QQ_GROUP_ADMIN_PORT || "3111");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("QQ_GROUP_ADMIN_PORT 无效");

  const envPassword = process.env.QQ_GROUP_UCAS_PASSWORD ?? "";
  if (protocol === "official" && !envPassword) {
    throw new Error("请配置 QQ_GROUP_UCAS_PASSWORD");
  }

  let directory;
  let envAdminId = "";
  let groupId = "";
  let seededGroups = [];
  let onebotConfig = null;

  if (protocol === "onebot") {
    const rawGroupIds = [process.env.QQ_GROUP_IDS || "", process.env.QQ_GROUP_ID || "", process.env.QQ_GROUP_OPENID || ""]
      .flatMap((raw) => raw.split(","))
      .map((item) => item.trim())
      .filter(Boolean);
    for (const id of rawGroupIds) {
      if (!validQqNumber(id)) throw new Error(`群号配置无效：${id}`);
    }
    seededGroups = [...new Set(rawGroupIds)];
    envAdminId = (process.env.QQ_GROUP_ADMIN_QQ || process.env.QQ_GROUP_ADMIN_OPENID || "").trim();
    if (envAdminId && !validQqNumber(envAdminId)) throw new Error("QQ_GROUP_ADMIN_QQ 无效");

    const wsUrl = (process.env.QQ_GROUP_ONEBOT_WS_URL || "").trim();
    const listenPortRaw = (process.env.QQ_GROUP_ONEBOT_LISTEN_PORT || "").trim();
    if (Boolean(wsUrl) === Boolean(listenPortRaw)) {
      throw new Error("请配置 QQ_GROUP_ONEBOT_WS_URL 或 QQ_GROUP_ONEBOT_LISTEN_PORT（二选一）");
    }
    const token = requireSetting("QQ_GROUP_ONEBOT_TOKEN", (value) => /^[!-~]{16,128}$/u.test(value));
    const listenHost = process.env.QQ_GROUP_ONEBOT_LISTEN_HOST || "127.0.0.1";
    const listenPort = listenPortRaw ? Number(listenPortRaw) : undefined;
    directory = resolve(process.env.QQ_GROUP_DATA_DIR || "data/qq-group", "onebot");
    onebotConfig = { wsUrl, listenHost, listenPort, token };
  } else {
    const appId = requireSetting("QQ_GROUP_APP_ID", (value) => /^\d{1,32}$/u.test(value));
    groupId = requireSetting("QQ_GROUP_OPENID", validOpenId);
    envAdminId = requireSetting("QQ_GROUP_ADMIN_OPENID", validOpenId);
    directory = resolve(process.env.QQ_GROUP_DATA_DIR || "data/qq-group", appId, groupId);
  }

  await mkdir(directory, { recursive: true, mode: 0o700 });
  const store = openGroupStore(resolve(directory, "bindings.sqlite"), { secret: adminToken });

  if (protocol === "onebot") {
    const existingGroups = new Set(store.groups().map((item) => item.group_id));
    for (const id of seededGroups) {
      if (!existingGroups.has(id)) store.upsertGroup(id, "", true);
    }
    if (envAdminId && !store.getConfig("admin_qq")) {
      store.setConfig("admin_qq", envAdminId);
    }
  }

  const getPassword = () => store.getPassword() || envPassword;
  const getAdminId = () => (protocol === "onebot" ? (store.getConfig("admin_qq") || envAdminId) : envAdminId);
  const runtimeState = { connected: false, botQq: "", updatedAt: new Date().toISOString() };
  let recentEvents = [];
  const recordEvent = (message) => {
    const safe = String(message ?? "").slice(0, 240);
    if (!safe) return;
    recentEvents = [{ at: new Date().toISOString(), message: safe }, ...recentEvents].slice(0, 50);
  };

  const signNow = createGroupSign({ store, getPassword });
  const verifyLogin = createGroupLoginVerifier({ getPassword });
  const handleCommand = createGroupCommands({
    store,
    adminId: envAdminId,
    getAdminId,
    signNow,
    verifyLogin,
    onEvent: recordEvent
  });

  const gateway = protocol === "onebot"
    ? createOneBotGateway({
      isAllowedGroup: (incomingGroupId) => store.isGroupEnabled(incomingGroupId),
      isAdmin: (incomingUserId) => {
        const currentAdmin = getAdminId();
        return Boolean(currentAdmin) && String(incomingUserId) === String(currentAdmin);
      },
      handleCommand,
      wsUrl: onebotConfig.wsUrl,
      listenHost: onebotConfig.listenHost,
      listenPort: onebotConfig.listenPort,
      token: onebotConfig.token,
      onStatus: (next) => {
        runtimeState.connected = next.connected === true;
        if (next.botQq) runtimeState.botQq = String(next.botQq);
        runtimeState.updatedAt = next.updatedAt || new Date().toISOString();
      },
      log
    })
    : createOfficialGateway({ store, adminId: envAdminId, signNow, verifyLogin, directory });

  let stopped = false;
  const admin = createGroupAdmin({
    store,
    token: adminToken,
    protocol,
    getRuntime: () => runtimeState,
    getEvents: () => recentEvents,
    getAdminQq: getAdminId,
    hasPassword: () => Boolean(getPassword()),
    onEvent: recordEvent
  });
  await new Promise((done, reject) => {
    admin.once("error", reject);
    admin.listen(port, adminHost, done);
  });
  log(`管理后台 http://${adminHost}:${port}`);

  async function stop() {
    if (stopped) return;
    stopped = true;
    const closing = new Promise((done) => admin.close(done));
    await gateway.stop();
    await closing;
    store.close();
  }
  process.once("SIGINT", () => { void stop(); });
  process.once("SIGTERM", () => { void stop(); });
  await gateway.start();
}

start().catch((error) => {
  log(error.code === "EADDRINUSE" ? "管理端口已占用，请检查服务实例" : error.message);
  process.exitCode = 1;
});
