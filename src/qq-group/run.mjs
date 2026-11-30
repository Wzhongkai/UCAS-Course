import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { createPacedSender, QqApiError, QqClient } from "../qq/client.mjs";
import { createGateway } from "../qq/gateway.mjs";
import { createInbox } from "../qq/inbox.mjs";
import { createGroupAdmin } from "./admin.mjs";
import { createGroupCommands } from "./commands.mjs";
import { createGroupLoginVerifier, createGroupSign } from "./sign.mjs";
import { openGroupStore, validOpenId } from "./store.mjs";

const log = (message) => console.log(`[QQ 群签到] ${message}`);

function requireSetting(name, valid) {
  const value = process.env[name] ?? "";
  if (!valid(value)) throw new Error(`请配置 ${name}`);
  return value;
}

async function start() {
  const appId = requireSetting("QQ_GROUP_APP_ID", (value) => /^\d{1,32}$/u.test(value));
  const appSecret = requireSetting("QQ_GROUP_APP_SECRET", Boolean);
  const groupId = requireSetting("QQ_GROUP_OPENID", validOpenId);
  const adminId = requireSetting("QQ_GROUP_ADMIN_OPENID", validOpenId);
  const adminToken = requireSetting("QQ_GROUP_ADMIN_TOKEN", (value) => /^[!-~]{24,128}$/u.test(value));
  const inboxSecret = requireSetting("QQ_GROUP_INBOX_SECRET", (value) => /^[a-f0-9]{64}$/iu.test(value));
  const password = requireSetting("QQ_GROUP_UCAS_PASSWORD", Boolean);
  const port = Number(process.env.QQ_GROUP_ADMIN_PORT || "3111");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("QQ_GROUP_ADMIN_PORT 无效");

  const directory = resolve(process.env.QQ_GROUP_DATA_DIR || "data/qq-group", appId, groupId);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const store = openGroupStore(resolve(directory, "bindings.sqlite"));
  const inbox = createInbox({ directory, appId, secret: inboxSecret });
  const shutdown = new AbortController();
  const api = new QqClient({ appId, appSecret, signal: shutdown.signal });
  const sendPrivate = createPacedSender(api, { signal: shutdown.signal });
  let stopped = false;

  const signNow = createGroupSign({ store, password });
  const verifyLogin = createGroupLoginVerifier({ password });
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
  const admin = createGroupAdmin({ store, token: adminToken });
  await new Promise((done, reject) => {
    admin.once("error", reject);
    admin.listen(port, "127.0.0.1", done);
  });
  log(`管理后台 http://127.0.0.1:${port}`);

  async function stop() {
    if (stopped) return;
    stopped = true;
    shutdown.abort();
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
