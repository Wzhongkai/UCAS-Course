import { validOpenId, validStudentId } from "./store.mjs";

function hintId(value) {
  const str = String(value ?? "");
  return str.length > 6 ? `${str.slice(0, 3)}***${str.slice(-3)}` : "***";
}

function oneLine(value) {
  return String(value ?? "").replace(/\s+/gu, " ").trim();
}

const GROUP_HELP = [
  "📌 群签到助手（@机器人 或直接发 /指令）",
  "· 绑定 学号 — 验证登录并绑定（如 /绑定 2026...）",
  "· 绑定状态 — 查看当前绑定",
  "· 签到 [课程名] — 当前课次单次签到",
  "· 解绑 — 解除当前绑定"
].join("\n");

const ADMIN_HELP = [
  "🛠️ 群签到管理（群绑定已自动生效，无需审核）",
  "· 已绑定 — 查看已绑定成员",
  "· 解绑 学号 — 强制解绑指定学号"
].join("\n");

export function createGroupCommands({ store, adminId, getAdminId = () => adminId, signNow, verifyLogin, onEvent = () => {} }) {
  return async function handleCommand({ userId, groupId, content }) {
    if (!validOpenId(userId)) return "";
    const text = content.trim();
    const currentAdminId = getAdminId();
    if (!groupId) {
      if (!currentAdminId || userId !== currentAdminId) return "";
      if (text === "已绑定" || text === "绑定列表") {
        const list = store.bindings();
        if (list.length === 0) return "ℹ️ 目前没有已绑定成员。";
        const preview = list.slice(0, 20).map((item, idx) => `${idx + 1}. ${item.student_id} · QQ ${item.qq_openid}`).join("\n");
        const suffix = list.length > 20 ? "\n\n……完整列表请查看网页管理后台。" : "";
        return `📋 已绑定 ${list.length} 人\n${preview}${suffix}`;
      }
      const unbindMatch = /^解绑(?:\s+(\S+))?$/u.exec(text);
      if (unbindMatch) {
        if (!validStudentId(unbindMatch[1])) return "⚠️ 请发送“解绑 学号”。";
        const removed = store.unbindByStudent(unbindMatch[1]);
        if (removed) onEvent(`管理员私聊解绑学号 ${removed.student_id}`);
        return removed ? `✅ 已解绑学号 ${removed.student_id}。` : "ℹ️ 该学号尚未绑定。";
      }
      return ADMIN_HELP;
    }

    const command = text
      .replace(/^(?:(?:<@!?[a-z0-9_-]+>|<qqbot-at-user\s+id="[a-z0-9_-]+"\s*\/>)\s*)+/iu, "")
      .replace(/^[/／]+/u, "")
      .trim();
    if (command === "绑定状态") {
      return store.binding(userId)
        ? "✅ 当前已绑定\n· 可发送“签到”或“解绑”。"
        : "ℹ️ 当前尚未绑定\n· 请发送“绑定 学号”。";
    }
    const binding = /^绑定(?:学号)?(?:\s*(\S+))?$/u.exec(command);
    if (binding) {
      if (!validStudentId(binding[1])) {
        return "⚠️ 请发送“绑定 学号”\n· 示例：@机器人 绑定 202628018629030";
      }
      const pre = store.canBind(userId, binding[1]);
      if (pre.status === "bound") return "⚠️ 这个 QQ 已绑定学号\n· 如需更换，请先发送“解绑”。";
      if (pre.status === "taken") return "⚠️ 该学号已有绑定\n· 如有异常请联系管理员处理。";
      const check = await verifyLogin(binding[1]);
      if (!check.ok) {
        onEvent(`群 ${groupId} · QQ ${hintId(userId)} 绑定学号 ${binding[1]} 校验失败`);
        return check.reason;
      }
      const result = store.bind(userId, binding[1]);
      if (result.status === "bound") return "⚠️ 这个 QQ 已绑定学号\n· 如需更换，请先发送“解绑”。";
      if (result.status === "taken") return "⚠️ 该学号已有绑定\n· 如有异常请联系管理员处理。";
      onEvent(`群 ${groupId} · QQ ${hintId(userId)} 绑定学号 ${binding[1]} 成功`);
      return "✅ 绑定成功\n· 状态：已通过 UCAS 登录校验\n· 使用：开课前 30 分钟至下课可发送“签到”";
    }
    if (/^解绑(?:学号)?$/u.test(command)) {
      const removed = store.unbindByQq(userId);
      if (removed) onEvent(`群 ${groupId} · QQ ${hintId(userId)} 自助解绑学号 ${removed.student_id}`);
      return removed
        ? "✅ 已解除绑定\n· 如需继续使用，请重新发送“绑定 学号”。"
        : "ℹ️ 尚未绑定，无需解绑。";
    }
    if (command === "" || /^(?:帮助|菜单|指令|help|\?|？)$/iu.test(command)) {
      return GROUP_HELP;
    }
    const sign = /^签到(?:\s+(.{1,120}))?$/u.exec(command);
    if (!sign) return "";
    const result = await signNow(userId, sign[1]);
    onEvent(`群 ${groupId} · QQ ${hintId(userId)} 发起签到：${oneLine(result)}`);
    return result;
  };
}
