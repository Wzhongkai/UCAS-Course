import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createGroupLoginVerifier, createGroupSign } from "../src/qq-group/sign.mjs";

const sqliteAvailable = await import("node:sqlite").then(() => true, (error) => {
  if (error.code === "ERR_UNKNOWN_BUILTIN_MODULE") return false;
  throw error;
});

test("群绑定自动校验 UCAS 登录并立即生效，且保持学号和 QQ 唯一", { skip: !sqliteAvailable }, async () => {
  const { openGroupStore } = await import("../src/qq-group/store.mjs");
  const { createGroupCommands } = await import("../src/qq-group/commands.mjs");
  const store = openGroupStore(":memory:");
  let loginCalls = 0;
  let loginOutcome = "ok";
  const verifyLogin = createGroupLoginVerifier({
    password: "test-password",
    createClient: ({ username, password }) => {
      assert.equal(password, "test-password");
      loginCalls++;
      return {
        login: async () => {
          if (loginOutcome === "auth-fail") throw new Error("UCAS 登录失败，请检查学号和密码");
          if (loginOutcome === "network-fail") throw new Error("fetch failed");
          assert.match(username, /^(?=.*\d)[A-Za-z0-9]{6,24}$/u);
        }
      };
    }
  });
  const signNow = createGroupSign({
    store,
    password: "test-password",
    createClient: () => { throw new Error("unexpected sign upstream call"); }
  });
  const handle = createGroupCommands({ store, adminId: "admin-private", signNow, verifyLogin });
  const group = (userId, content) => handle({ userId, groupId: "target-group", content });
  try {
    assert.match(await group("member-a", "绑定 abc"), /请发送“绑定 学号”/u);
    assert.match(await group("member-a", "绑定 abcdef"), /请发送“绑定 学号”/u);
    assert.match(await group("member-a", "绑定状态"), /尚未绑定/u);
    assert.equal(loginCalls, 0);

    loginOutcome = "auth-fail";
    assert.match(await group("member-a", "绑定 20260001"), /登录校验失败/u);
    assert.equal(store.binding("member-a"), undefined);
    assert.equal(loginCalls, 1);

    loginOutcome = "network-fail";
    assert.match(await group("member-a", "绑定 20260001"), /请求失败/u);
    assert.equal(store.binding("member-a"), undefined);
    assert.equal(loginCalls, 2);

    loginOutcome = "ok";
    assert.match(await group("member-a", '<qqbot-at-user id="bot" /> 绑定 20260001'), /绑定成功/u);
    assert.equal(store.binding("member-a")?.student_id, "20260001");
    assert.match(await group("member-a", "绑定状态"), /已绑定/u);
    assert.equal(loginCalls, 3);

    // 15-digit numeric and 15-char alphanumeric UCAS student IDs (with or without space / slash) are accepted.
    assert.match(await group("member-c", "绑定202628018629030"), /绑定成功/u);
    assert.equal(store.binding("member-c")?.student_id, "202628018629030");
    assert.match(await group("member-d", "/绑定 2026E8018629030"), /绑定成功/u);
    assert.equal(store.binding("member-d")?.student_id, "2026E8018629030");
    assert.match(await group("member-d", "/绑定状态"), /已绑定/u);
    assert.equal(loginCalls, 5);

    // Duplicate QQ or already-taken student ID should reject before calling upstream login.
    assert.match(await group("member-a", "<@bot> 绑定 20260002"), /已绑定学号/u);
    assert.match(await group("member-b", "绑定 20260001"), /已有绑定/u);
    assert.equal(loginCalls, 5);

    // Unrecognized chatter or welcome messages must stay silent to prevent bot-to-bot loops.
    assert.equal(await group("member-a", "嗨~，我是Q群管家，欢迎入群"), "");
    assert.match(await group("member-a", "帮助"), /群签到助手/u);
    assert.match(await group("member-a", ""), /群签到助手/u);
  } finally {
    store.close();
  }
});

test("群成员支持自助解绑与换绑，未绑定时拦截签到", { skip: !sqliteAvailable }, async () => {
  const { openGroupStore } = await import("../src/qq-group/store.mjs");
  const { createGroupCommands } = await import("../src/qq-group/commands.mjs");
  const store = openGroupStore(":memory:");
  let signCalls = 0;
  const verifyLogin = async () => ({ ok: true });
  const signNow = createGroupSign({
    store,
    password: "test",
    createClient: () => { signCalls++; throw new Error("unexpected upstream call"); }
  });
  const handle = createGroupCommands({ store, adminId: "admin-private", signNow, verifyLogin });
  const group = (userId, content) => handle({ userId, groupId: "target-group", content });
  try {
    assert.match(await group("member-a", "解绑"), /尚未绑定/u);
    assert.match(await group("member-a", "绑定 20260001"), /绑定成功/u);
    assert.match(await group("member-a", "解绑"), /已解除绑定/u);
    assert.equal(store.binding("member-a"), undefined);
    assert.match(await group("member-a", "绑定状态"), /尚未绑定/u);
    assert.match(await group("member-a", "签到"), /请先发送“绑定 学号”/u);
    assert.equal(signCalls, 0);

    // Another member can now bind the released student ID, and member-a can bind a new one.
    assert.match(await group("member-b", "绑定 20260001"), /绑定成功/u);
    assert.match(await group("member-a", "绑定 20260002"), /绑定成功/u);
    assert.equal(store.binding("member-a")?.student_id, "20260002");
    assert.equal(store.binding("member-b")?.student_id, "20260001");
  } finally {
    store.close();
  }
});

test("管理员私聊保留已绑定查询与强制解绑功能，非管理员私聊忽略", { skip: !sqliteAvailable }, async () => {
  const { openGroupStore } = await import("../src/qq-group/store.mjs");
  const { createGroupCommands } = await import("../src/qq-group/commands.mjs");
  const store = openGroupStore(":memory:");
  const handle = createGroupCommands({
    store,
    adminId: "admin-private",
    signNow: async () => "ok",
    verifyLogin: async () => ({ ok: true })
  });
  const direct = (userId, content) => handle({ userId, content });
  try {
    assert.equal(await direct("untrusted", "已绑定"), "");
    assert.equal(await direct("untrusted", "解绑 20260001"), "");

    assert.match(await direct("admin-private", "已绑定"), /目前没有已绑定成员/u);
    store.bind("member-a", "20260001");
    store.bind("member-b", "20260002");

    const listReply = await direct("admin-private", "已绑定");
    assert.match(listReply, /已绑定 2 人/u);
    assert.match(listReply, /20260001/u);
    assert.match(listReply, /member-b/u);

    assert.match(await direct("admin-private", "确认绑定 1234567890abcdef"), /无需审核/u);
    assert.match(await direct("admin-private", "解绑"), /请发送“解绑 学号”/u);
    assert.match(await direct("admin-private", "解绑 20269999"), /尚未绑定/u);
    assert.match(await direct("admin-private", "解绑 20260001"), /已解绑学号 20260001/u);
    assert.equal(store.binding("member-a"), undefined);
    assert.equal(store.binding("member-b")?.student_id, "20260002");
  } finally {
    store.close();
  }
});

test("群签到在指定窗口内才提交，重复消息、解绑换绑及已签到课程不重复提交", { skip: !sqliteAvailable }, async () => {
  const { openGroupStore } = await import("../src/qq-group/store.mjs");
  const store = openGroupStore(":memory:");
  const member = "member-1";
  const member2 = "member-2";
  const student = "20260001";
  let clock = Date.parse("2026-11-30T09:29:59+08:00");
  let calls = 0;
  let signed = false;
  const signNow = createGroupSign({
    store,
    password: "test",
    now: () => clock,
    createClient: () => ({
      login: async () => {},
      schedule: async (date) => {
        assert.equal(date, "20261130");
        return [{ id: "1234567", courseName: "高等数学", classBeginTime: "10:00", classEndTime: "11:40", signStatus: signed ? "1" : "0" }];
      },
      serverTimestamp: async () => clock,
      sign: async () => { calls++; return { data: { STATUS: "0", result: { stuSignStatus: "1" } } }; }
    })
  });
  try {
    assert.equal(store.bind(member, student).status, "created");
    assert.match(await signNow(member), /没有处于签到窗口/u);
    clock += 1000;
    assert.match(await signNow(member), /高等数学：签到成功/u);
    assert.match(await signNow(member), /高等数学：已签到/u);

    // Unbinding and rebinding the same student ID within the active window keeps sign_attempts protection.
    assert.ok(store.unbindByQq(member));
    assert.match(await signNow(member), /请先发送/u);
    assert.equal(store.bind(member2, student).status, "created");
    assert.match(await signNow(member2), /高等数学：已签到/u);

    signed = true;
    assert.match(await signNow(member2), /高等数学：已签到/u);
    assert.equal(calls, 1);
    clock = Date.parse("2026-11-30T11:40:01+08:00");
    assert.match(await signNow(member2), /没有处于签到窗口/u);
    store.unbind(member2, student);
    assert.match(await signNow(member2), /请先发送/u);
  } finally {
    store.close();
  }
});

test("后台需要授权并支持解绑，仅在有历史申请时展示清理区", { skip: !sqliteAvailable }, async () => {
  const { openGroupStore } = await import("../src/qq-group/store.mjs");
  const { createGroupAdmin } = await import("../src/qq-group/admin.mjs");
  const store = openGroupStore(":memory:");
  const token = "test-admin-password-123456";
  const server = createGroupAdmin({ store, token });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}`;
  const headers = { Authorization: `Basic ${Buffer.from(`admin:${token}`).toString("base64")}` };
  try {
    assert.equal((await fetch(url)).status, 401);
    store.bind("group-member", "20260003");
    const cleanPage = await (await fetch(url, { headers })).text();
    assert.doesNotMatch(cleanPage, /历史待审核申请/u);
    assert.match(cleanPage, /20260003/u);

    // Legacy pending request row is still shown for cleanup until cleared.
    const request = store.requestBinding("legacy-member", "20260004").request;
    const legacyPage = await (await fetch(url, { headers })).text();
    assert.match(legacyPage, /历史待审核申请/u);
    assert.match(legacyPage, new RegExp(request.id, "u"));

    const csrf = /name="csrf" value="([a-f0-9]+)"/u.exec(legacyPage)?.[1];
    assert.ok(csrf);
    const postBody = new URLSearchParams({ qq: "group-member", student: "20260003" });
    const unbind = () => fetch(`${url}/unbind`, { method: "POST", headers, body: postBody, redirect: "manual" });
    assert.equal((await unbind()).status, 403);
    postBody.set("csrf", csrf);
    assert.equal((await unbind()).status, 303);
    assert.equal(store.binding("group-member"), undefined);
  } finally {
    await new Promise((done) => server.close(done));
    store.close();
  }
});

test("群白名单、加密密码存储与 JSON 管理接口支持多群增删改和动态配置", { skip: !sqliteAvailable }, async () => {
  const { openGroupStore } = await import("../src/qq-group/store.mjs");
  const { createGroupAdmin } = await import("../src/qq-group/admin.mjs");
  const store = openGroupStore(":memory:", { secret: "admin-secret-token-for-encryption-1234" });
  const token = "test-admin-password-123456";
  const server = createGroupAdmin({
    store,
    token,
    protocol: "onebot",
    getRuntime: () => ({ connected: true, botQq: "999001", updatedAt: "2026-11-30T07:00:00.000Z" }),
    getEvents: () => [{ at: "2026-11-30T07:00:00.000Z", message: "测试事件" }],
    getAdminQq: () => store.getConfig("admin_qq"),
    hasPassword: () => store.hasPassword()
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}`;
  const auth = { Authorization: `Basic ${Buffer.from(`admin:${token}`).toString("base64")}`, "Content-Type": "application/json" };
  try {
    assert.equal((await fetch(`${url}/api/state`)).status, 401);

    const addGroup = await fetch(`${url}/api/groups`, {
      method: "POST", headers: auth, body: JSON.stringify({ action: "add", groupId: "111222333", name: "测试群" })
    });
    assert.equal(addGroup.status, 200);
    assert.equal(store.isGroupEnabled("111222333"), true);

    const toggleGroup = await fetch(`${url}/api/groups`, {
      method: "POST", headers: auth, body: JSON.stringify({ action: "toggle", groupId: "111222333", enabled: false })
    });
    assert.equal(toggleGroup.status, 200);
    assert.equal(store.isGroupEnabled("111222333"), false);

    const saveSettings = await fetch(`${url}/api/settings`, {
      method: "POST", headers: auth, body: JSON.stringify({ adminQq: "10001", password: "ucas-shared-secret" })
    });
    assert.equal(saveSettings.status, 200);
    const savedData = await saveSettings.json();
    assert.equal(savedData.config.adminQq, "10001");
    assert.equal(savedData.config.passwordConfigured, true);
    assert.equal(store.getPassword(), "ucas-shared-secret");
    assert.notEqual(store.getConfig("ucas_password_enc"), "ucas-shared-secret");

    const addBinding = await fetch(`${url}/api/bindings`, {
      method: "POST", headers: auth, body: JSON.stringify({ action: "add", qq: "20001", student: "20260001" })
    });
    assert.equal(addBinding.status, 200);
    const dupBinding = await fetch(`${url}/api/bindings`, {
      method: "POST", headers: auth, body: JSON.stringify({ action: "add", qq: "20002", student: "20260001" })
    });
    assert.equal(dupBinding.status, 409);

    const stateRes = await fetch(`${url}/api/state`, { headers: { Authorization: auth.Authorization } });
    assert.equal(stateRes.status, 200);
    const state = await stateRes.json();
    assert.equal(state.protocol, "onebot");
    assert.equal(state.runtime.botQq, "999001");
    assert.equal(state.groups.length, 1);
    assert.equal(state.bindings.length, 1);
    assert.equal(JSON.stringify(state).includes("ucas-shared-secret"), false);

    const removeGroup = await fetch(`${url}/api/groups`, {
      method: "POST", headers: auth, body: JSON.stringify({ action: "remove", groupId: "111222333" })
    });
    assert.equal(removeGroup.status, 200);
    assert.equal(store.groups().length, 0);
  } finally {
    await new Promise((done) => server.close(done));
    store.close();
  }
});
