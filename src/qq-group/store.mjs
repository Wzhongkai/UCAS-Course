import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

export const validOpenId = (value) => typeof value === "string" && /^[a-z0-9_-]{1,128}$/iu.test(value);
export const validStudentId = (value) => typeof value === "string" && /^\d{6,12}$/u.test(value);

export function openGroupStore(filename) {
  const db = new DatabaseSync(filename);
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
