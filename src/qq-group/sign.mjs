import { resolveSignTimestamp } from "../qq/backend-sign-service.mjs";
import { groupCourses, normalizeCourseName, shanghaiDate, signTargetsForMethod } from "../schedule.mjs";
import { DEFAULT_SIGN_METHOD } from "../sign-url.mjs";
import { UcasClient } from "../ucas.mjs";

const PREPARE_MS = 30 * 60_000;

function displayName(course) {
  return String(course.first.courseName ?? "").replace(/[<>\s]+/gu, " ").trim().slice(0, 100) || "未命名课程";
}

export function createGroupLoginVerifier({ password, getPassword = () => password, createClient = (credentials) => new UcasClient(credentials) }) {
  return async function verifyLogin(student) {
    const activePassword = getPassword() || "";
    if (!activePassword) {
      return { ok: false, reason: "⚠️ 尚未配置 UCAS 密码\n· 请联系管理员在后台设置。" };
    }
    const client = createClient({ username: student, password: activePassword });
    try {
      await client.login();
      return { ok: true };
    } catch (error) {
      if (typeof error?.message === "string" && error.message.includes("登录失败")) {
        return { ok: false, reason: "❌ UCAS 登录校验失败\n· 请检查学号是否正确，或联系管理员核对统一密码。" };
      }
      return { ok: false, reason: "⚠️ UCAS 登录校验请求失败\n· 请稍后再试。" };
    }
  };
}

export function createGroupSign({ store, password, getPassword = () => password, now = Date.now, createClient = (credentials) => new UcasClient(credentials) }) {
  return async function signNow(qq, requestedName) {
    const student = store.binding(qq)?.student_id;
    if (!student) return "⚠️ 尚未绑定\n· 请先发送“绑定 学号”。";
    const activePassword = getPassword() || "";
    if (!activePassword) return "⚠️ 尚未配置 UCAS 密码\n· 请联系管理员在后台设置。";

    const client = createClient({ username: student, password: activePassword });
    let courses;
    const date = shanghaiDate(now());
    try {
      await client.login();
      courses = await client.schedule(date);
    } catch {
      return "⚠️ UCAS 登录或课表查询失败\n· 请稍后再试。";
    }
    const current = now();
    const name = normalizeCourseName(requestedName ?? "");
    const active = groupCourses(courses, date).filter((course) =>
      current >= course.start - PREPARE_MS && current <= course.end
      && (!name || normalizeCourseName(course.first.courseName) === name));
    if (active.length === 0) {
      return "ℹ️ 当前没有处于签到窗口的匹配课程\n· 开课前 30 分钟至下课前可签到。";
    }
    if (active.length > 1) {
      const candidates = [...new Set(active.map(displayName))].slice(0, 5).join("、");
      return name
        ? "⚠️ 当前有多个同名课程场次，无法确定要签到的场次。"
        : `⚠️ 当前有多门课可签到\n· 可选：${candidates}\n· 请发送“签到 课程名”`;
    }

    const course = active[0];
    const label = displayName(course);
    if (store.binding(qq)?.student_id !== student) return "⚠️ 绑定已解除，请重新绑定。";
    if (course.courses.some((row) => String(row.signStatus) === "1")) return `✅ ${label}：已签到`;
    const [target] = signTargetsForMethod(course, DEFAULT_SIGN_METHOD);
    if (!target) return `❌ ${label}：签到失败\n· 原因：缺少有效签到编号`;

    const timestamp = await resolveSignTimestamp(client, now);
    const claim = store.claimSign(qq, student, course, now());
    if (claim === "revoked") return "⚠️ 绑定已解除，请重新绑定。";
    if (claim === "closed") return `⚠️ ${label}：签到窗口已结束`;
    if (claim === "signed") return `✅ ${label}：已签到`;
    if (claim === "uncertain") return `⏳ ${label}：上一次签到结果尚未确认，请稍后再查`;

    try {
      const { data } = await client.sign({
        uuid: target.uuid, courseSchedId: target.legacyId, method: DEFAULT_SIGN_METHOD
      }, timestamp);
      if (String(data?.STATUS) === "0" && String(data?.result?.stuSignStatus) === "1") {
        store.confirmSign(student, course.key);
        return `✅ ${label}：签到成功`;
      }
      if (data?.STATUS != null) {
        store.releaseSign(student, course.key);
        return `❌ ${label}：签到失败\n· 原因：UCAS 未确认成功`;
      }
    } catch {
      // A network error may happen after UCAS has accepted the submission.
    }
    return `⏳ ${label}：签到结果未确认，请稍后再查`;
  };
}
