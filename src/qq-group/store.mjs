import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

export const validOpenId = (value) => typeof value === "string" && /^[a-z0-9_-]{1,128}$/iu.test(value);
export const validStudentId = (value) => typeof value === "string" && /^(?=.*\d)[A-Za-z0-9]{6,24}$/u.test(value);

function sanitizeGroupName(value) {
  return String(value ?? "").replace(/[\u0000-\u001f\u007f<>]/gu, " ").replace(/\s+/gu, " ").trim().slice(0, 60);
}

export function openGroupStore(filename, { secret = "" } = {}) {
  const db = new DatabaseSync(filename);
  const cipherKey = typeof secret === "string" && secret.length > 0
    ? createHash("sha256").update(secret).digest()
    : null;
  db.exec(`
    PRAGMA busy_timeout = 3000;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS bindings (
      qq_openid TEXT PRIMARY KEY,
      student_id TEXT NOT NULL UNIQUE
    ) STRICT;
    CREATE TABLE IF NOT EXISTS requests (
      id TEXT PRIMARY KEY,
      qq_openid TEXT NOT NULL UNIQUE,
      student_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      notification TEXT NOT NULL DEFAULT 'queued'
    ) STRICT;
    CREATE TABLE IF NOT EXISTS sign_attempts (
      student_id TEXT NOT NULL,
      course_key TEXT NOT NULL,
      state TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      PRIMARY KEY (student_id, course_key)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS groups (
      group_id TEXT PRIMARY KEY,
      name TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS config (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    ) STRICT;
  `);

  const bindingByQq = db.prepare("SELECT qq_openid, student_id FROM bindings WHERE qq_openid = ?");
  const bindingByStudent = db.prepare("SELECT qq_openid FROM bindings WHERE student_id = ?");
  const requestByQq = db.prepare("SELECT * FROM requests WHERE qq_openid = ?");
  const requestById = db.prepare("SELECT * FROM requests WHERE id = ?");

  function transaction(fn) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  function canBind(qq, student) {
    if (!validOpenId(qq) || !validStudentId(student)) throw new Error("绑定参数无效");
    const existingQq = bindingByQq.get(qq);
    if (existingQq) return { status: "bound", studentId: existingQq.student_id };
    if (bindingByStudent.get(student)) return { status: "taken" };
    return { status: "ok" };
  }

  function bind(qq, student) {
    if (!validOpenId(qq) || !validStudentId(student)) throw new Error("绑定参数无效");
    return transaction(() => {
      const existingQq = bindingByQq.get(qq);
      if (existingQq) return { status: "bound", studentId: existingQq.student_id };
      if (bindingByStudent.get(student)) return { status: "taken" };
      db.prepare("INSERT INTO bindings (qq_openid, student_id) VALUES (?, ?)").run(qq, student);
      db.prepare("DELETE FROM requests WHERE qq_openid = ?").run(qq);
      return { status: "created", binding: bindingByQq.get(qq) };
    });
  }

  function unbindByQq(qq) {
    if (!validOpenId(qq)) throw new Error("绑定参数无效");
    return transaction(() => {
      const existing = bindingByQq.get(qq);
      if (!existing) return null;
      db.prepare("DELETE FROM bindings WHERE qq_openid = ?").run(qq);
      return existing;
    });
  }

  function unbindByStudent(student) {
    if (!validStudentId(student)) throw new Error("绑定参数无效");
    return transaction(() => {
      const existing = db.prepare("SELECT qq_openid, student_id FROM bindings WHERE student_id = ?").get(student);
      if (!existing) return null;
      db.prepare("DELETE FROM bindings WHERE student_id = ?").run(student);
      return existing;
    });
  }

  function requestBinding(qq, student) {
    if (!validOpenId(qq) || !validStudentId(student)) throw new Error("绑定参数无效");
    return transaction(() => {
      if (bindingByQq.get(qq)) return { status: "bound" };
      if (bindingByStudent.get(student)) return { status: "taken" };
      const previous = requestByQq.get(qq);
      if (previous) return { status: "pending", request: previous };
      const id = randomBytes(8).toString("hex");
      db.prepare("INSERT INTO requests (id, qq_openid, student_id, created_at) VALUES (?, ?, ?, ?)")
        .run(id, qq, student, Date.now());
      return { status: "created", request: requestById.get(id) };
    });
  }

  function approve(id) {
    return transaction(() => {
      const entry = requestById.get(id);
      if (!entry) return "missing";
      const inserted = db.prepare("INSERT OR IGNORE INTO bindings VALUES (?, ?)")
        .run(entry.qq_openid, entry.student_id);
      if (!inserted.changes) return "taken";
      db.prepare("DELETE FROM requests WHERE id = ?").run(id);
      return "approved";
    });
  }

  function claimSign(qq, student, course, now) {
    return transaction(() => {
      if (bindingByQq.get(qq)?.student_id !== student) return "revoked";
      if (now > course.end) return "closed";
      db.prepare("DELETE FROM sign_attempts WHERE expires_at < ?").run(now);
      const previous = db.prepare("SELECT state FROM sign_attempts WHERE student_id = ? AND course_key = ?")
        .get(student, course.key);
      if (previous) return previous.state;
      db.prepare("INSERT INTO sign_attempts VALUES (?, ?, 'uncertain', ?)").run(student, course.key, course.end);
      return "claimed";
    });
  }

  function getConfig(key) {
    if (typeof key !== "string" || !key) return "";
    return db.prepare("SELECT value FROM config WHERE key = ?").get(key)?.value ?? "";
  }

  function setConfig(key, value) {
    if (typeof key !== "string" || !key) throw new Error("配置键无效");
    const next = String(value ?? "");
    if (!next) {
      db.prepare("DELETE FROM config WHERE key = ?").run(key);
      return;
    }
    db.prepare(
      "INSERT INTO config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    ).run(key, next);
  }

  function setPassword(plain) {
    if (plain === "") {
      db.prepare("DELETE FROM config WHERE key = 'ucas_password_enc'").run();
      return;
    }
    if (typeof plain !== "string" || !cipherKey) throw new Error("未配置加密密钥");
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", cipherKey, iv);
    const encrypted = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    setConfig("ucas_password_enc", `v1:${iv.toString("hex")}:${tag.toString("hex")}:${encrypted.toString("hex")}`);
  }

  function getPassword() {
    const encoded = getConfig("ucas_password_enc");
    if (!encoded || !cipherKey) return "";
    const parts = encoded.split(":");
    if (parts.length !== 4 || parts[0] !== "v1") return "";
    try {
      const iv = Buffer.from(parts[1], "hex");
      const tag = Buffer.from(parts[2], "hex");
      const data = Buffer.from(parts[3], "hex");
      const decipher = createDecipheriv("aes-256-gcm", cipherKey, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
    } catch {
      return "";
    }
  }

  function groups() {
    return db.prepare("SELECT group_id, name, enabled, created_at FROM groups ORDER BY created_at DESC, group_id ASC")
      .all()
      .map((row) => ({ ...row, enabled: Boolean(row.enabled) }));
  }

  function isGroupEnabled(groupId) {
    if (!validOpenId(groupId)) return false;
    const row = db.prepare("SELECT enabled FROM groups WHERE group_id = ?").get(groupId);
    return Boolean(row && row.enabled === 1);
  }

  function upsertGroup(groupId, name = "", enabled = true) {
    if (!validOpenId(groupId)) throw new Error("群号无效");
    const safeName = sanitizeGroupName(name);
    const flag = enabled ? 1 : 0;
    db.prepare(`
      INSERT INTO groups (group_id, name, enabled, created_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(group_id) DO UPDATE SET name = excluded.name, enabled = excluded.enabled
    `).run(groupId, safeName, flag, Date.now());
    const row = db.prepare("SELECT group_id, name, enabled, created_at FROM groups WHERE group_id = ?").get(groupId);
    return row ? { ...row, enabled: Boolean(row.enabled) } : null;
  }

  function setGroupEnabled(groupId, enabled) {
    if (!validOpenId(groupId)) throw new Error("群号无效");
    return db.prepare("UPDATE groups SET enabled = ? WHERE group_id = ?").run(enabled ? 1 : 0, groupId);
  }

  function removeGroup(groupId) {
    if (!validOpenId(groupId)) throw new Error("群号无效");
    return db.prepare("DELETE FROM groups WHERE group_id = ?").run(groupId);
  }

  return {
    binding: (qq) => bindingByQq.get(qq),
    request: (qq) => requestByQq.get(qq),
    canBind,
    bind,
    unbindByQq,
    unbindByStudent,
    requestBinding,
    approve,
    pending: () => db.prepare("SELECT * FROM requests ORDER BY created_at DESC").all(),
    queued: () => db.prepare("SELECT * FROM requests WHERE notification = 'queued' ORDER BY created_at LIMIT 10").all(),
    notifyResult: (id, status) => db.prepare("UPDATE requests SET notification = ? WHERE id = ?").run(status, id),
    bindings: () => db.prepare("SELECT * FROM bindings ORDER BY student_id").all(),
    cancel: (id) => db.prepare("DELETE FROM requests WHERE id = ?").run(id),
    unbind: (qq, student) => db.prepare("DELETE FROM bindings WHERE qq_openid = ? AND student_id = ?")
      .run(qq, student),
    groups,
    isGroupEnabled,
    upsertGroup,
    setGroupEnabled,
    removeGroup,
    getConfig,
    setConfig,
    getPassword,
    setPassword,
    hasPassword: () => Boolean(getPassword()),
    claimSign,
    confirmSign: (student, key) => db.prepare(
      "UPDATE sign_attempts SET state = 'signed' WHERE student_id = ? AND course_key = ?"
    ).run(student, key),
    releaseSign: (student, key) => db.prepare(
      "DELETE FROM sign_attempts WHERE student_id = ? AND course_key = ?"
    ).run(student, key),
    close: () => db.close()
  };
}
