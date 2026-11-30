import { authorized, sameOrigin } from "../automation/auth.mjs";

const LOOPBACK_URL = /^http:\/\/(127\.0\.0\.1|\[::1\]|localhost):(\d{1,5})$/u;
const VALID_QQ = /^\d{5,16}$/u;
const VALID_STUDENT = /^(?=.*\d)[A-Za-z0-9]{6,24}$/u;

export function resolveRemoteConfig(env = process.env) {
  const rawUrl = (env.QQ_GROUP_REMOTE_URL ?? "").trim().replace(/\/+$/u, "");
  const token = (env.QQ_GROUP_REMOTE_TOKEN ?? "").trim();
  if (!rawUrl || !token) return null;
  const match = LOOPBACK_URL.exec(rawUrl);
  const port = match ? Number(match[2]) : 0;
  if (!match || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("QQ_GROUP_REMOTE_URL 仅允许本机回环地址");
  }
  return {
    url: rawUrl,
    authHeader: `Basic ${Buffer.from(`admin:${token}`).toString("base64")}`
  };
}

async function callRemote(config, path, { method = "GET", body } = {}, fetchImpl = fetch) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6_000);
  try {
    const response = await fetchImpl(`${config.url}${path}`, {
      method,
      headers: {
        Authorization: config.authHeader,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {})
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      cache: "no-store",
      redirect: "error",
      signal: controller.signal
    });
    const text = await response.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch {}
    return { status: response.status, ok: response.ok, data };
  } finally {
    clearTimeout(timer);
  }
}

export async function handleQqGroupGet(request, { env = process.env, fetchImpl = fetch } = {}) {
  if (!authorized(request)) {
    return { status: 401, body: { message: "请先通过访问验证" } };
  }
  let config;
  try {
    config = resolveRemoteConfig(env);
  } catch (error) {
    return { status: 500, body: { configured: false, message: error.message } };
  }
  if (!config) {
    return { status: 200, body: { configured: false } };
  }
  try {
    const result = await callRemote(config, "/api/state", {}, fetchImpl);
    if (!result.ok || !result.data || typeof result.data !== "object") {
      return { status: 502, body: { configured: true, reachable: false, message: "群签到管理接口返回异常状态" } };
    }
    return { status: 200, body: { configured: true, reachable: true, ...result.data } };
  } catch {
    return { status: 200, body: { configured: true, reachable: false, message: "无法连接群签到服务，请检查服务或隧道状态" } };
  }
}

export async function handleQqGroupPost(request, { env = process.env, fetchImpl = fetch } = {}) {
  if (!sameOrigin(request)) {
    return { status: 403, body: { message: "非法来源请求" } };
  }
  if (!authorized(request)) {
    return { status: 401, body: { message: "请先通过访问验证" } };
  }
  let config;
  try {
    config = resolveRemoteConfig(env);
  } catch (error) {
    return { status: 500, body: { message: error.message } };
  }
  if (!config) {
    return { status: 400, body: { message: "尚未配置群签到远端连接" } };
  }

  let body;
  try { body = await request.json(); }
  catch { return { status: 400, body: { message: "请求格式错误" } }; }

  const { action } = body ?? {};
  let path = "";
  let payload = null;

  if (action === "add-group") {
    const groupId = typeof body.groupId === "string" ? body.groupId.trim() : "";
    const name = typeof body.name === "string" ? body.name.trim().slice(0, 60) : "";
    if (!VALID_QQ.test(groupId)) return { status: 400, body: { message: "群号必须是 5 到 16 位数字" } };
    path = "/api/groups";
    payload = { action: "add", groupId, name };
  } else if (action === "toggle-group") {
    const groupId = typeof body.groupId === "string" ? body.groupId.trim() : "";
    if (!VALID_QQ.test(groupId) || typeof body.enabled !== "boolean") {
      return { status: 400, body: { message: "群状态参数无效" } };
    }
    path = "/api/groups";
    payload = { action: "toggle", groupId, enabled: body.enabled };
  } else if (action === "remove-group") {
    const groupId = typeof body.groupId === "string" ? body.groupId.trim() : "";
    if (!VALID_QQ.test(groupId)) return { status: 400, body: { message: "群号无效" } };
    path = "/api/groups";
    payload = { action: "remove", groupId };
  } else if (action === "add-binding" || action === "unbind") {
    const qq = typeof body.qq === "string" ? body.qq.trim() : "";
    const student = typeof body.student === "string" ? body.student.trim() : "";
    if (!VALID_QQ.test(qq) || !VALID_STUDENT.test(student)) {
      return { status: 400, body: { message: "QQ 号或学号格式无效" } };
    }
    path = "/api/bindings";
    payload = { action: action === "add-binding" ? "add" : "unbind", qq, student };
  } else if (action === "save-settings") {
    payload = {};
    if (body.adminQq !== undefined) {
      if (typeof body.adminQq !== "string") return { status: 400, body: { message: "管理员 QQ 格式无效" } };
      const adminQq = body.adminQq.trim();
      if (adminQq !== "" && !VALID_QQ.test(adminQq)) {
        return { status: 400, body: { message: "管理员 QQ 必须是 5 到 16 位数字（或留空）" } };
      }
      payload.adminQq = adminQq;
    }
    if (body.password !== undefined) {
      if (typeof body.password !== "string" || body.password.length === 0 || body.password.length > 128) {
        return { status: 400, body: { message: "UCAS 密码长度无效" } };
      }
      payload.password = body.password;
    }
    if (Object.keys(payload).length === 0) {
      return { status: 400, body: { message: "没有需要保存的配置项" } };
    }
    path = "/api/settings";
  } else {
    return { status: 400, body: { message: "未知操作" } };
  }

  try {
    const result = await callRemote(config, path, { method: "POST", body: payload }, fetchImpl);
    const message = typeof result.data?.message === "string" ? result.data.message : undefined;
    if (!result.ok) {
      return {
        status: result.status >= 400 && result.status < 500 ? result.status : 502,
        body: { message: message || "群签到服务操作失败" }
      };
    }
    return { status: 200, body: result.data ?? { ok: true } };
  } catch {
    return { status: 502, body: { message: "无法连接群签到服务，请检查服务或隧道状态" } };
  }
}
