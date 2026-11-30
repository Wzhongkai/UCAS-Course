import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import WebSocket, { WebSocketServer } from "ws";
import { createGroupCommands } from "../src/qq-group/commands.mjs";
import { createOneBotGateway, extractOneBotMessage } from "../src/qq-group/onebot.mjs";
import { createGroupLoginVerifier, createGroupSign } from "../src/qq-group/sign.mjs";

const sqliteAvailable = await import("node:sqlite").then(() => true, (error) => {
  if (error.code === "ERR_UNKNOWN_BUILTIN_MODULE") return false;
  throw error;
});

async function until(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("extractOneBotMessage 解析消息段数组、CQ 码和私聊文本", () => {
  assert.deepEqual(
    extractOneBotMessage({
      message_type: "group",
      message: [
        { type: "at", data: { qq: "999001" } },
        { type: "text", data: { text: "  绑定 20260001 " } }
      ]
    }, "999001"),
    { mentioned: true, text: "绑定 20260001" }
  );
  assert.deepEqual(
    extractOneBotMessage({
      message_type: "group",
      message: "[CQ:at,qq=999001,name=bot] 签到 高等数学&#91;1&#93;"
    }, "999001"),
    { mentioned: true, text: "签到 高等数学[1]" }
  );
  assert.equal(
    extractOneBotMessage({
      message_type: "group",
      message: "[CQ:at,qq=123456] 签到"
    }, "999001").mentioned,
    false
  );
  assert.deepEqual(
    extractOneBotMessage({
      message_type: "group",
      message: [{ type: "text", data: { text: "/绑定2026E8018682055" } }]
    }, "999001"),
    { mentioned: true, text: "/绑定2026E8018682055" }
  );
  assert.equal(
    extractOneBotMessage({
      message_type: "group",
      message: [{ type: "text", data: { text: "/随便说点别的" } }]
    }, "999001").mentioned,
    false
  );
  assert.deepEqual(
    extractOneBotMessage({
      message_type: "private",
      message: " 解绑 20260001 "
    }, "999001"),
    { mentioned: true, text: "解绑 20260001" }
  );
});

test("OneBot 正向 WebSocket 校验鉴权、过滤群消息并完整执行绑定/签到/解绑", { skip: !sqliteAvailable }, async () => {
  const { openGroupStore } = await import("../src/qq-group/store.mjs");
  const store = openGroupStore(":memory:");
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(wss, "listening");
  const port = wss.address().port;

  let socket;
  let authHeader = "";
  const sentActions = [];
  wss.on("connection", (client, req) => {
    socket = client;
    authHeader = req.headers.authorization ?? "";
    client.on("message", (raw) => {
      sentActions.push(JSON.parse(raw.toString()));
    });
  });

  const nowClock = Date.parse("2026-11-30T09:50:00+08:00");
  const verifyLogin = createGroupLoginVerifier({
    password: "test-password",
    createClient: ({ username }) => ({
      login: async () => {
        if (username !== "20260001") throw new Error("UCAS 登录失败");
      }
    })
  });
  const signNow = createGroupSign({
    store,
    password: "test-password",
    now: () => nowClock,
    createClient: () => ({
      login: async () => {},
      schedule: async () => [{ id: "1234567", courseName: "算法导论", classBeginTime: "10:00", classEndTime: "11:40", signStatus: "0" }],
      serverTimestamp: async () => nowClock,
      sign: async () => ({ data: { STATUS: "0", result: { stuSignStatus: "1" } } })
    })
  });
  const handleCommand = createGroupCommands({ store, adminId: "10001", signNow, verifyLogin });
  const gateway = createOneBotGateway({
    groupId: "888888",
    adminId: "10001",
    handleCommand,
    wsUrl: `ws://127.0.0.1:${port}`,
    token: "secret-onebot-token-1234"
  });

  try {
    await gateway.start();
    await until(() => Boolean(socket));
    assert.equal(authHeader, "Bearer secret-onebot-token-1234");

    // Ignored events: other group, missing @, self message, official QQ bot (Q群管家), untrusted private.
    socket.send(JSON.stringify({ post_type: "message", message_type: "group", group_id: 999999, user_id: 20001, self_id: 999001, message_id: 1, message: [{ type: "at", data: { qq: "999001" } }, { type: "text", data: { text: "绑定 20260001" } }] }));
    socket.send(JSON.stringify({ post_type: "message", message_type: "group", group_id: 888888, user_id: 20001, self_id: 999001, message_id: 2, message: [{ type: "text", data: { text: "绑定 20260001" } }] }));
    socket.send(JSON.stringify({ post_type: "message", message_type: "group", group_id: 888888, user_id: 999001, self_id: 999001, message_id: 3, message: [{ type: "at", data: { qq: "999001" } }, { type: "text", data: { text: "绑定 20260001" } }] }));
    socket.send(JSON.stringify({ post_type: "message", message_type: "group", group_id: 888888, user_id: 2854196310, self_id: 999001, message_id: 31, message: [{ type: "at", data: { qq: "999001" } }, { type: "text", data: { text: "帮助" } }] }));
    socket.send(JSON.stringify({ post_type: "message", message_type: "group", group_id: 888888, user_id: 20001, self_id: 999001, message_id: 32, message: [{ type: "at", data: { qq: "999001" } }, { type: "text", data: { text: "欢迎入群，请查看群公告" } }] }));
    socket.send(JSON.stringify({ post_type: "message", message_type: "private", user_id: 20001, self_id: 999001, message_id: 4, message: "已绑定" }));
    await gateway.idle();
    assert.equal(sentActions.length, 0);

    // Valid group bind (plus duplicate message_id 5 ignored).
    const bindMsg = {
      post_type: "message", message_type: "group", group_id: 888888, user_id: 20001, self_id: 999001, message_id: 5,
      message: [{ type: "at", data: { qq: "999001" } }, { type: "text", data: { text: " 绑定 20260001" } }]
    };
    socket.send(JSON.stringify(bindMsg));
    socket.send(JSON.stringify(bindMsg));
    await until(() => sentActions.length === 1);
    assert.equal(sentActions[0].action, "send_group_msg");
    assert.equal(sentActions[0].params.group_id, 888888);
    assert.equal(sentActions[0].params.message[0].data.qq, "20001");
    assert.match(sentActions[0].params.message[1].data.text, /绑定成功/u);

    // Group sign-in via CQ-code string.
    socket.send(JSON.stringify({
      post_type: "message", message_type: "group", group_id: 888888, user_id: 20001, self_id: 999001, message_id: 6,
      message: "[CQ:at,qq=999001] 签到"
    }));
    await until(() => sentActions.length === 2);
    assert.match(sentActions[1].params.message[1].data.text, /算法导论：签到成功/u);

    // Admin private list & forced unbind.
    socket.send(JSON.stringify({
      post_type: "message", message_type: "private", user_id: 10001, self_id: 999001, message_id: 7,
      message: [{ type: "text", data: { text: "已绑定" } }]
    }));
    await until(() => sentActions.length === 3);
    assert.equal(sentActions[2].action, "send_private_msg");
    assert.equal(sentActions[2].params.user_id, 10001);
    assert.match(sentActions[2].params.message[0].data.text, /20260001/u);

    socket.send(JSON.stringify({
      post_type: "message", message_type: "private", user_id: 10001, self_id: 999001, message_id: 8,
      message: "解绑 20260001"
    }));
    await until(() => sentActions.length === 4);
    assert.match(sentActions[3].params.message[0].data.text, /已解绑学号 20260001/u);
    assert.equal(store.binding("20001"), undefined);
  } finally {
    await gateway.stop();
    for (const client of wss.clients) client.terminate();
    await new Promise((done) => wss.close(done));
    store.close();
  }
});

test("OneBot 反向 WebSocket 拒绝未授权连接并在鉴权通过后正常处理消息", async () => {
  const probe = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(probe, "listening");
  const listenPort = probe.address().port;
  await new Promise((done) => probe.close(done));

  const gateway = createOneBotGateway({
    groupId: "888888",
    adminId: "10001",
    listenHost: "127.0.0.1",
    listenPort,
    token: "reverse-secret-token-5678",
    handleCommand: async ({ content }) => `收到:${content}`
  });

  await gateway.start();
  try {
    const unauthorized = new WebSocket(`ws://127.0.0.1:${listenPort}`, {
      headers: { Authorization: "Bearer wrong-token" }
    });
    const [closeCode] = await once(unauthorized, "close");
    assert.equal(closeCode, 1008);

    const authorized = new WebSocket(`ws://127.0.0.1:${listenPort}`, {
      headers: { Authorization: "Bearer reverse-secret-token-5678" }
    });
    await once(authorized, "open");
    const replies = [];
    authorized.on("message", (raw) => replies.push(JSON.parse(raw.toString())));
    authorized.send(JSON.stringify({
      post_type: "message", message_type: "group", group_id: 888888, user_id: 30001, self_id: 999001, message_id: 11,
      message: [{ type: "at", data: { qq: "999001" } }, { type: "text", data: { text: "绑定状态" } }]
    }));
    await until(() => replies.length === 1);
    assert.equal(replies[0].action, "send_group_msg");
    assert.match(replies[0].params.message[1].data.text, /收到:绑定状态/u);
    authorized.terminate();
  } finally {
    await gateway.stop();
  }
});

test("OneBot 多群白名单只响应已启用群并按来源群号回复", async () => {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(wss, "listening");
  const port = wss.address().port;
  let socket;
  const sentActions = [];
  wss.on("connection", (client) => {
    socket = client;
    client.on("message", (raw) => sentActions.push(JSON.parse(raw.toString())));
  });

  const enabledGroups = new Set(["111111", "222222"]);
  const gateway = createOneBotGateway({
    isAllowedGroup: (gid) => enabledGroups.has(String(gid)),
    isAdmin: () => false,
    handleCommand: async ({ groupId, content }) => `${groupId}:${content}`,
    wsUrl: `ws://127.0.0.1:${port}`,
    token: "multi-group-token-1234"
  });

  try {
    await gateway.start();
    await until(() => Boolean(socket));

    socket.send(JSON.stringify({ post_type: "message", message_type: "group", group_id: 333333, user_id: 20001, self_id: 999001, message_id: 1, message: "[CQ:at,qq=999001] 绑定状态" }));
    socket.send(JSON.stringify({ post_type: "message", message_type: "group", group_id: 111111, user_id: 20001, self_id: 999001, message_id: 2, message: "[CQ:at,qq=999001] 绑定状态" }));
    socket.send(JSON.stringify({ post_type: "message", message_type: "group", group_id: 222222, user_id: 20002, self_id: 999001, message_id: 3, message: "[CQ:at,qq=999001] 签到" }));
    await until(() => sentActions.length === 2);

    assert.equal(sentActions[0].params.group_id, 111111);
    assert.match(sentActions[0].params.message[1].data.text, /111111:绑定状态/u);
    assert.equal(sentActions[1].params.group_id, 222222);
    assert.match(sentActions[1].params.message[1].data.text, /222222:签到/u);
  } finally {
    await gateway.stop();
    for (const client of wss.clients) client.terminate();
    await new Promise((done) => wss.close(done));
  }
});
