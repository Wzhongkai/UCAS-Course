import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { validOpenId, validStudentId } from "./store.mjs";

const clock = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai", dateStyle: "short", timeStyle: "short"
});
const notificationLabels = {
  queued: "待发送", sent: "已发送", failed: "未送达"
};

function escape(value) {
  return String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

function hash(value) {
  return createHash("sha256").update(value).digest();
}

export function createGroupAdmin({ store, token }) {
  const expected = hash(`Basic ${Buffer.from(`admin:${token}`).toString("base64")}`);
  const csrf = randomBytes(24).toString("hex");
  const hidden = (name, value) => `<input type="hidden" name="${name}" value="${escape(value)}">`;
  const form = (action, label, fields) => `<form method="post" action="/${action}">${hidden("csrf", csrf)}${fields}<button>${label}</button></form>`;

  function page() {
    const pendingRows = store.pending();
    const pending = pendingRows.map((item) => `<tr>
      <td><code>${escape(item.id)}</code></td><td>${escape(item.student_id)}</td>
      <td><code>${escape(item.qq_openid)}</code></td><td>${clock.format(item.created_at)}</td>
      <td>${notificationLabels[item.notification] ?? "待发送"}</td>
      <td>${form("reject", "撤销申请", hidden("id", item.id))}</td></tr>`).join("");
    const pendingSection = pendingRows.length > 0 ? `<section>
    <h2>历史待审核申请</h2><p>群绑定已切换为自动校验生效，以下为历史遗留申请，可在此清理。</p>
    <table><thead><tr><th>申请编号</th><th>学号</th><th>群成员 OpenID</th><th>申请时间</th><th>私聊通知</th><th>操作</th></tr></thead>
    <tbody>${pending}</tbody></table>
  </section>` : "";
    const bindings = store.bindings().map((item) => `<tr>
      <td>${escape(item.student_id)}</td><td><code>${escape(item.qq_openid)}</code></td>
      <td>${form("unbind", "解绑", hidden("qq", item.qq_openid) + hidden("student", item.student_id))}</td></tr>`).join("");
    return `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>QQ 群签到管理</title>
<style>
  :root { font: 16px/1.5 system-ui, sans-serif; color: #17232f; background: #f4f6f8; }
  main { max-width: 68rem; margin: 2rem auto; padding: 0 1rem; }
  header { display: flex; flex-wrap: wrap; gap: 1rem; align-items: center; justify-content: space-between; }
  section { margin: 1rem 0 2rem; padding: 1rem; background: #fff; border: 1px solid #d9e0e6; border-radius: .65rem; overflow-x: auto; }
  h1, h2 { margin: 0; } h2 { font-size: 1.1rem; }
  p { margin: .6rem 0; } table { width: 100%; border-collapse: collapse; margin-top: .7rem; }
  td, th { border-bottom: 1px solid #e6ecf0; padding: .55rem .45rem; text-align: left; }
  td:first-child { white-space: nowrap; } code { overflow-wrap: anywhere; }
  button, a { color: #173d63; } button { font: inherit; border: 1px solid #aab9c8; background: #fff; border-radius: .3rem; cursor: pointer; padding: .25rem .6rem; white-space: nowrap; }
</style>
<main>
  <header><h1>QQ 群签到管理</h1><a href="/">刷新</a></header>
  <section>
    <h2>已绑定</h2><p>群内绑定会经 UCAS 登录校验后自动生效。管理员也可在此或私聊发送 <code>解绑 学号</code> 强制解绑。</p>
    <table><thead><tr><th>学号</th><th>群成员 OpenID</th><th>操作</th></tr></thead>
    <tbody>${bindings || '<tr><td colspan="3">暂无已绑定成员</td></tr>'}</tbody></table>
  </section>
  ${pendingSection}
</main></html>`;
  }

  return createServer({ requestTimeout: 10_000 }, async (request, response) => {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'");
    if (!timingSafeEqual(hash(request.headers.authorization ?? ""), expected)) {
      response.writeHead(401, { "WWW-Authenticate": 'Basic realm="QQ group admin"' }).end();
      return;
    }
    try {
      if (request.method === "GET" && request.url === "/") {
        response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(page());
        return;
      }
      if (request.method !== "POST" || !["/reject", "/unbind"].includes(request.url)) {
        response.writeHead(404).end();
        return;
      }
      let body = "";
      for await (const chunk of request) {
        body += chunk;
        if (body.length > 4096) {
          response.writeHead(413).end();
          return;
        }
      }
      const fields = new URLSearchParams(body);
      if (!timingSafeEqual(hash(fields.get("csrf") ?? ""), hash(csrf))) {
        response.writeHead(403).end();
        return;
      }
      const id = fields.get("id");
      const qq = fields.get("qq");
      const student = fields.get("student");
      if (request.url === "/reject" && id && /^[a-f0-9]{16}$/u.test(id)) store.cancel(id);
      else if (request.url === "/unbind" && validOpenId(qq) && validStudentId(student)) store.unbind(qq, student);
      else { response.writeHead(400).end(); return; }
      response.writeHead(303, { Location: "/" }).end();
    } catch {
      response.writeHead(500).end();
    }
  });
}
