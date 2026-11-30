import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { accessCookieHeader } from "../src/automation/auth.mjs";
import { createGroupAdmin } from "../src/qq-group/admin.mjs";
import { handleQqGroupGet, handleQqGroupPost, resolveRemoteConfig } from "../src/qq-group/remote-proxy.mjs";

const sqliteAvailable = await import("node:sqlite").then(() => true, (error) => {
  if (error.code === "ERR_UNKNOWN_BUILTIN_MODULE") return false;
  throw error;
});

function makeRequest({ headers = {}, cookieHeader = "", body } = {}) {
  const map = new Map();
  for (const part of cookieHeader.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k) map.set(k, { value: rest.join("=") });
  }
  return {
    headers: new Headers(headers),
    cookies: { get: (name) => map.get(name) },
    json: async () => body
  };
}

test("resolveRemoteConfig 只允许本机回环地址", () => {
  assert.equal(resolveRemoteConfig({}), null);
  assert.throws(
    () => resolveRemoteConfig({ QQ_GROUP_REMOTE_URL: "https://example.com:3111", QQ_GROUP_REMOTE_TOKEN: "token" }),
    /仅允许本机回环地址/u
  );
  const valid = resolveRemoteConfig({ QQ_GROUP_REMOTE_URL: "http://127.0.0.1:13111/", QQ_GROUP_REMOTE_TOKEN: "secret" });
  assert.equal(valid.url, "http://127.0.0.1:13111");
  assert.match(valid.authHeader, /^Basic /u);
});

test("群签到远程代理校验访问权限、同源并透传管理操作", { skip: !sqliteAvailable }, async () => {
  const { openGroupStore } = await import("../src/qq-group/store.mjs");
  const store = openGroupStore(":memory:", { secret: "remote-admin-token-for-test-1234" });
  const remoteToken = "remote-admin-token-for-test-1234";
  const server = createGroupAdmin({
    store,
    token: remoteToken,
    protocol: "onebot",
    getRuntime: () => ({ connected: true, botQq: "999001", updatedAt: "2026-11-30T07:00:00.000Z" }),
    getEvents: () => [],
    getAdminQq: () => store.getConfig("admin_qq"),
    hasPassword: () => store.hasPassword()
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;

  const prevAccessKey = process.env.UCAS_ACCESS_KEY;
  const prevDesktop = process.env.LOCAL_DESKTOP_MODE;
  process.env.UCAS_ACCESS_KEY = "test-access-key-at-least-16-chars";
  process.env.LOCAL_DESKTOP_MODE = "0";
  const env = {
    QQ_GROUP_REMOTE_URL: `http://127.0.0.1:${port}`,
    QQ_GROUP_REMOTE_TOKEN: remoteToken
  };

  try {
    const cookie = accessCookieHeader();

    const unauthGet = await handleQqGroupGet(makeRequest(), { env });
    assert.equal(unauthGet.status, 401);

    const crossOriginPost = await handleQqGroupPost(makeRequest({
      headers: { Origin: "https://evil.example", Host: "127.0.0.1:3100" },
      cookieHeader: cookie,
      body: { action: "add-group", groupId: "888888" }
    }), { env });
    assert.equal(crossOriginPost.status, 403);

    const addGroup = await handleQqGroupPost(makeRequest({
      headers: { Origin: "http://127.0.0.1:3100", Host: "127.0.0.1:3100" },
      cookieHeader: cookie,
      body: { action: "add-group", groupId: "888888", name: "算法课群" }
    }), { env });
    assert.equal(addGroup.status, 200);
    assert.equal(store.isGroupEnabled("888888"), true);

    const saveSettings = await handleQqGroupPost(makeRequest({
      headers: { Origin: "http://127.0.0.1:3100", Host: "127.0.0.1:3100" },
      cookieHeader: cookie,
      body: { action: "save-settings", adminQq: "10001", password: "shared-password" }
    }), { env });
    assert.equal(saveSettings.status, 200);
    assert.equal(store.getPassword(), "shared-password");

    const authGet = await handleQqGroupGet(makeRequest({ cookieHeader: cookie }), { env });
    assert.equal(authGet.status, 200);
    assert.equal(authGet.body.configured, true);
    assert.equal(authGet.body.reachable, true);
    assert.equal(authGet.body.groups[0].group_id, "888888");
    assert.equal(authGet.body.config.adminQq, "10001");
    assert.equal(authGet.body.config.passwordConfigured, true);
  } finally {
    process.env.UCAS_ACCESS_KEY = prevAccessKey;
    process.env.LOCAL_DESKTOP_MODE = prevDesktop;
    await new Promise((done) => server.close(done));
    store.close();
  }
});
