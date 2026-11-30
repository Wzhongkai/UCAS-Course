"use client";

import { FormEvent, useCallback, useEffect, useState } from "react";
import { appUrl } from "../app-path";

type GroupEntry = {
  group_id: string;
  name: string;
  enabled: boolean;
  created_at: number;
};

type BindingEntry = {
  qq_openid: string;
  student_id: string;
};

type EventEntry = {
  at: string;
  message: string;
};

type RemoteState = {
  configured: boolean;
  reachable?: boolean;
  protocol?: string;
  runtime?: {
    connected?: boolean;
    botQq?: string;
    updatedAt?: string;
  } | null;
  groups?: GroupEntry[];
  bindings?: BindingEntry[];
  config?: {
    adminQq?: string;
    passwordConfigured?: boolean;
  };
  events?: EventEntry[];
  message?: string;
};

function formatTime(iso: string | undefined) {
  if (!iso) return "--";
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) return "--";
  return new Date(time).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false });
}

export default function QqGroupPanel() {
  const [state, setState] = useState<RemoteState | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{ kind: "info" | "success" | "error"; text: string } | null>(null);

  const [newGroupId, setNewGroupId] = useState("");
  const [newGroupName, setNewGroupName] = useState("");
  const [adminQqDraft, setAdminQqDraft] = useState("");
  const [adminQqTouched, setAdminQqTouched] = useState(false);
  const [passwordDraft, setPasswordDraft] = useState("");

  const [searchKeyword, setSearchKeyword] = useState("");
  const [manualQq, setManualQq] = useState("");
  const [manualStudent, setManualStudent] = useState("");

  const load = useCallback(async () => {
    try {
      const response = await fetch(appUrl("/api/qq-group"), { cache: "no-store" });
      const data = (await response.json()) as RemoteState;
      setState(data);
      if (!adminQqTouched && typeof data.config?.adminQq === "string") {
        setAdminQqDraft(data.config.adminQq);
      }
    } catch {
      setState({ configured: true, reachable: false, message: "无法读取群签到管理状态" });
    } finally {
      setLoading(false);
    }
  }, [adminQqTouched]);

  useEffect(() => {
    const initial = window.setTimeout(() => { void load(); }, 0);
    const timer = window.setInterval(() => { void load(); }, 10_000);
    return () => {
      window.clearTimeout(initial);
      window.clearInterval(timer);
    };
  }, [load]);

  async function mutate(body: Record<string, unknown>, successText: string) {
    setSaving(true);
    setNotice(null);
    try {
      const response = await fetch(appUrl("/api/qq-group"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body)
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.message ?? "操作失败");
      setNotice({ kind: "success", text: successText });
      await load();
      return true;
    } catch (error) {
      setNotice({ kind: "error", text: error instanceof Error ? error.message : "操作失败" });
      return false;
    } finally {
      setSaving(false);
    }
  }

  async function onAddGroup(event: FormEvent) {
    event.preventDefault();
    const ok = await mutate(
      { action: "add-group", groupId: newGroupId.trim(), name: newGroupName.trim() },
      `已将群 ${newGroupId.trim()} 加入白名单`
    );
    if (ok) {
      setNewGroupId("");
      setNewGroupName("");
    }
  }

  async function onSaveSettings(event: FormEvent) {
    event.preventDefault();
    const payload: Record<string, unknown> = {
      action: "save-settings",
      adminQq: adminQqDraft.trim()
    };
    if (passwordDraft.length > 0) {
      payload.password = passwordDraft;
    }
    const ok = await mutate(payload, "群签到配置已保存");
    if (ok) {
      setAdminQqTouched(false);
      setPasswordDraft("");
    }
  }

  async function onAddBinding(event: FormEvent) {
    event.preventDefault();
    const ok = await mutate(
      { action: "add-binding", qq: manualQq.trim(), student: manualStudent.trim() },
      `已绑定学号 ${manualStudent.trim()}`
    );
    if (ok) {
      setManualQq("");
      setManualStudent("");
    }
  }

  const groups = state?.groups ?? [];
  const bindings = state?.bindings ?? [];
  const events = state?.events ?? [];
  const enabledGroupCount = groups.filter((group) => group.enabled).length;
  const keyword = searchKeyword.trim().toLowerCase();
  const filteredBindings = keyword
    ? bindings.filter((item) => item.student_id.toLowerCase().includes(keyword) || item.qq_openid.toLowerCase().includes(keyword))
    : bindings;

  if (loading && !state) {
    return (
      <section className="panel rounded-3xl p-6 text-sm text-[color:var(--muted)]">
        正在读取群签到服务状态…
      </section>
    );
  }

  if (state && !state.configured) {
    return (
      <section className="panel rounded-3xl p-6">
        <h2 className="text-lg font-semibold text-[color:var(--ink)]">QQ 群单次签到后台未配置</h2>
        <p className="mt-2 text-sm text-[color:var(--muted)]">
          当前服务器尚未配置 <code>QQ_GROUP_REMOTE_URL</code> 与 <code>QQ_GROUP_REMOTE_TOKEN</code>，无法连接远端群签到服务。
        </p>
      </section>
    );
  }

  return (
    <section id="main-content" className="space-y-6">
      {/* 状态概览 */}
      <div className="panel rounded-3xl p-5 sm:p-6">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <p className="text-xs font-semibold tracking-wider text-[color:var(--accent)] uppercase">
              QQ Group Single Sign-In ({state?.protocol === "onebot" ? "OneBot 11 / NapCatQQ" : "Official"})
            </p>
            <h2 className="mt-1 text-xl font-bold text-[color:var(--ink)]">QQ 群单次签到管理</h2>
            <p className="mt-1 text-sm text-[color:var(--muted)]">
              集中管理群白名单、管理员 QQ、统一校验密码与成员绑定。群内发送 <code>@机器人 绑定 学号</code> 校验登录后自动生效。
            </p>
          </div>
          <button
            type="button"
            disabled={saving}
            onClick={() => void load()}
            className="rounded-xl border border-[color:var(--line-strong)] bg-white px-4 py-2 text-sm font-medium text-[color:var(--ink)] shadow-xs transition hover:bg-slate-50 disabled:opacity-50"
          >
            刷新状态
          </button>
        </div>

        <div className="mt-5 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div className="sub-card p-3.5">
            <div className="text-xs text-[color:var(--muted)]">服务与协议连接</div>
            <div className="mt-1 flex items-center gap-2 text-sm font-semibold text-[color:var(--ink)]">
              <span
                className={`inline-block h-2.5 w-2.5 rounded-full ${
                  !state?.reachable
                    ? "bg-red-500"
                    : state.runtime?.connected
                      ? "bg-emerald-500"
                      : "bg-amber-500"
                }`}
              />
              {!state?.reachable
                ? "管理通道未连通"
                : state.runtime?.connected
                  ? "OneBot 已在线"
                  : "等待 NapCatQQ 登录/连接"}
            </div>
            <div className="mt-1 text-xs text-[color:var(--muted)]">
              更新：{formatTime(state?.runtime?.updatedAt)}
            </div>
          </div>

          <div className="sub-card p-3.5">
            <div className="text-xs text-[color:var(--muted)]">当前登录机器人 QQ</div>
            <div className="mt-1 font-mono text-sm font-semibold text-[color:var(--ink)]">
              {state?.runtime?.botQq || "尚未获取（扫码后自动识别）"}
            </div>
            <div className="mt-1 text-xs text-[color:var(--muted)]">
              管理员：{state?.config?.adminQq || "未设置"}
            </div>
          </div>

          <div className="sub-card p-3.5">
            <div className="text-xs text-[color:var(--muted)]">群白名单</div>
            <div className="mt-1 text-sm font-semibold text-[color:var(--ink)]">
              已启用 {enabledGroupCount} / 共 {groups.length} 个群
            </div>
            <div className="mt-1 text-xs text-[color:var(--muted)]">
              仅响应已启用群内的 @机器人 指令
            </div>
          </div>

          <div className="sub-card p-3.5">
            <div className="text-xs text-[color:var(--muted)]">已绑定成员与密码</div>
            <div className="mt-1 text-sm font-semibold text-[color:var(--ink)]">
              {bindings.length} 人已绑定
            </div>
            <div className="mt-1 text-xs text-[color:var(--muted)]">
              UCAS 统一密码：{state?.config?.passwordConfigured ? "已加密配置" : "未配置"}
            </div>
          </div>
        </div>

        {!state?.reachable && state?.message && (
          <div className="mt-4 rounded-xl border border-[color:var(--status-error-border)] bg-[color:var(--status-error-bg)] px-4 py-3 text-sm text-[color:var(--status-error-text)]">
            {state.message}
          </div>
        )}

        {notice && (
          <div
            className={`mt-4 rounded-xl border px-4 py-3 text-sm ${
              notice.kind === "success"
                ? "border-[color:var(--status-success-border)] bg-[color:var(--status-success-bg)] text-[color:var(--status-success-text)]"
                : notice.kind === "error"
                  ? "border-[color:var(--status-error-border)] bg-[color:var(--status-error-bg)] text-[color:var(--status-error-text)]"
                  : "border-[color:var(--status-info-border)] bg-[color:var(--status-info-bg)] text-[color:var(--status-info-text)]"
            }`}
          >
            {notice.text}
          </div>
        )}
      </div>

      {/* 群白名单 + 基础设置 */}
      <div className="grid gap-6 lg:grid-cols-2">
        <div className="panel rounded-3xl p-5 sm:p-6">
          <h3 className="text-base font-semibold text-[color:var(--ink)]">群白名单管理</h3>
          <p className="mt-1 text-xs text-[color:var(--muted)]">
            只有加入白名单并处于“启用”状态的 QQ 群，机器人才会响应群内 <code>@机器人</code> 指令。
          </p>

          <form onSubmit={onAddGroup} className="mt-4 flex flex-col gap-2.5 sm:flex-row">
            <input
              type="text"
              required
              pattern="\d{5,16}"
              value={newGroupId}
              onChange={(event) => setNewGroupId(event.target.value)}
              placeholder="QQ 群号（5-16 位数字）"
              className="flex-1 rounded-xl border border-[color:var(--line-strong)] bg-white px-3.5 py-2 text-sm text-[color:var(--ink)] outline-none focus:border-[color:var(--accent)]"
            />
            <input
              type="text"
              maxLength={60}
              value={newGroupName}
              onChange={(event) => setNewGroupName(event.target.value)}
              placeholder="群备注（可选）"
              className="flex-1 rounded-xl border border-[color:var(--line-strong)] bg-white px-3.5 py-2 text-sm text-[color:var(--ink)] outline-none focus:border-[color:var(--accent)]"
            />
            <button
              type="submit"
              disabled={saving || !state?.reachable}
              className="rounded-xl bg-[color:var(--accent)] px-4 py-2 text-sm font-semibold text-white shadow-xs transition hover:bg-[color:var(--accent-strong)] disabled:opacity-50"
            >
              添加群
            </button>
          </form>

          <div className="mt-4 space-y-2.5">
            {groups.length === 0 ? (
              <div className="sub-card px-4 py-5 text-center text-sm text-[color:var(--muted)]">
                暂无白名单群，请在上方添加群号。
              </div>
            ) : (
              groups.map((group) => (
                <div key={group.group_id} className="clay-card flex flex-wrap items-center justify-between gap-3 rounded-2xl px-4 py-3">
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-sm font-semibold text-[color:var(--ink)]">{group.group_id}</span>
                      {group.name && (
                        <span className="rounded-md bg-slate-100 px-2 py-0.5 text-xs text-[color:var(--ink-soft)]">
                          {group.name}
                        </span>
                      )}
                      <span
                        className={`rounded-full px-2 py-0.5 text-xs font-medium ${
                          group.enabled
                            ? "bg-emerald-50 text-emerald-700"
                            : "bg-slate-100 text-slate-600"
                        }`}
                      >
                        {group.enabled ? "已启用" : "已停用"}
                      </span>
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => void mutate(
                        { action: "toggle-group", groupId: group.group_id, enabled: !group.enabled },
                        `已${group.enabled ? "停用" : "启用"}群 ${group.group_id}`
                      )}
                      className="rounded-lg border border-[color:var(--line-strong)] bg-white px-3 py-1.5 text-xs font-medium text-[color:var(--ink)] hover:bg-slate-50 disabled:opacity-50"
                    >
                      {group.enabled ? "停用" : "启用"}
                    </button>
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => void mutate(
                        { action: "remove-group", groupId: group.group_id },
                        `已移除群 ${group.group_id}`
                      )}
                      className="rounded-lg border border-red-200 bg-red-50 px-3 py-1.5 text-xs font-medium text-red-700 hover:bg-red-100 disabled:opacity-50"
                    >
                      移除
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>

        <div className="panel rounded-3xl p-5 sm:p-6">
          <h3 className="text-base font-semibold text-[color:var(--ink)]">运行配置</h3>
          <p className="mt-1 text-xs text-[color:var(--muted)]">
            密码会使用 AES-256-GCM 加密保存在群签到服务的 SQLite 数据库中，仅用于后台校验与签到，网页不回显明文。
          </p>

          <form onSubmit={onSaveSettings} className="mt-4 space-y-4">
            <div>
              <label className="block text-xs font-medium text-[color:var(--ink-soft)]">
                管理员 QQ 号（私聊机器人发送 <code>已绑定</code> / <code>解绑 学号</code>）
              </label>
              <input
                type="text"
                value={adminQqDraft}
                onChange={(event) => {
                  setAdminQqTouched(true);
                  setAdminQqDraft(event.target.value);
                }}
                placeholder="例如：123456789（留空则关闭私聊管理）"
                className="mt-1.5 w-full rounded-xl border border-[color:var(--line-strong)] bg-white px-3.5 py-2 text-sm text-[color:var(--ink)] outline-none focus:border-[color:var(--accent)]"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-[color:var(--ink-soft)]">
                UCAS 统一密码（当前状态：{state?.config?.passwordConfigured ? "已配置，留空表示不修改" : "尚未配置"}）
              </label>
              <input
                type="password"
                autoComplete="new-password"
                value={passwordDraft}
                onChange={(event) => setPasswordDraft(event.target.value)}
                placeholder={state?.config?.passwordConfigured ? "输入新密码以更新（留空不改）" : "请输入群签到账号共用的 UCAS 密码"}
                className="mt-1.5 w-full rounded-xl border border-[color:var(--line-strong)] bg-white px-3.5 py-2 text-sm text-[color:var(--ink)] outline-none focus:border-[color:var(--accent)]"
              />
            </div>

            <button
              type="submit"
              disabled={saving || !state?.reachable}
              className="rounded-xl bg-[color:var(--accent)] px-5 py-2 text-sm font-semibold text-white shadow-xs transition hover:bg-[color:var(--accent-strong)] disabled:opacity-50"
            >
              保存配置
            </button>
          </form>

          <div className="sub-card mt-5 p-3.5 text-xs leading-5 text-[color:var(--muted)]">
            <div className="font-semibold text-[color:var(--ink-soft)]">群内可用指令</div>
            <div className="mt-1 space-y-0.5">
              <div><code>@机器人 绑定 学号</code> — 自动检验登录并生效</div>
              <div><code>@机器人 绑定状态</code> — 查看当前 QQ 绑定状态</div>
              <div><code>@机器人 解绑</code> — 解除当前绑定以便换绑</div>
              <div><code>@机器人 签到 [课程名]</code> — 开课前 30 分钟至下课窗口内单次签到</div>
            </div>
          </div>
        </div>
      </div>

      {/* 成员绑定管理 + 最近动态 */}
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)]">
        <div className="panel rounded-3xl p-5 sm:p-6">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="text-base font-semibold text-[color:var(--ink)]">已绑定成员（{bindings.length}）</h3>
              <p className="mt-0.5 text-xs text-[color:var(--muted)]">一个 QQ 与一个学号一一对应，跨白名单群共享。</p>
            </div>
            <input
              type="search"
              value={searchKeyword}
              onChange={(event) => setSearchKeyword(event.target.value)}
              placeholder="搜索学号或 QQ 号"
              className="w-48 rounded-xl border border-[color:var(--line-strong)] bg-white px-3 py-1.5 text-xs text-[color:var(--ink)] outline-none focus:border-[color:var(--accent)]"
            />
          </div>

          <form onSubmit={onAddBinding} className="mt-4 flex flex-col gap-2 sm:flex-row">
            <input
              type="text"
              required
              pattern="\d{5,16}"
              value={manualQq}
              onChange={(event) => setManualQq(event.target.value)}
              placeholder="成员 QQ 号"
              className="flex-1 rounded-xl border border-[color:var(--line-strong)] bg-white px-3 py-1.5 text-sm text-[color:var(--ink)] outline-none focus:border-[color:var(--accent)]"
            />
            <input
              type="text"
              required
              pattern="[A-Za-z0-9]{6,24}"
              value={manualStudent}
              onChange={(event) => setManualStudent(event.target.value)}
              placeholder="学号"
              className="flex-1 rounded-xl border border-[color:var(--line-strong)] bg-white px-3 py-1.5 text-sm text-[color:var(--ink)] outline-none focus:border-[color:var(--accent)]"
            />
            <button
              type="submit"
              disabled={saving || !state?.reachable}
              className="rounded-xl border border-[color:var(--line-strong)] bg-white px-4 py-1.5 text-sm font-medium text-[color:var(--ink)] hover:bg-slate-50 disabled:opacity-50"
            >
              手动添加
            </button>
          </form>

          <div className="mt-4 max-h-80 space-y-2 overflow-y-auto pr-1">
            {filteredBindings.length === 0 ? (
              <div className="sub-card px-4 py-5 text-center text-sm text-[color:var(--muted)]">
                {bindings.length === 0 ? "暂无已绑定成员" : "没有匹配的绑定记录"}
              </div>
            ) : (
              filteredBindings.map((item) => (
                <div
                  key={`${item.qq_openid}-${item.student_id}`}
                  className="clay-card flex items-center justify-between gap-3 rounded-xl px-3.5 py-2.5"
                >
                  <div className="min-w-0 text-sm">
                    <span className="font-mono font-semibold text-[color:var(--ink)]">{item.student_id}</span>
                    <span className="mx-2 text-[color:var(--muted)]">↔</span>
                    <span className="font-mono text-xs text-[color:var(--ink-soft)]">QQ {item.qq_openid}</span>
                  </div>
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => void mutate(
                      { action: "unbind", qq: item.qq_openid, student: item.student_id },
                      `已解绑学号 ${item.student_id}`
                    )}
                    className="shrink-0 rounded-lg border border-red-200 bg-red-50 px-2.5 py-1 text-xs font-medium text-red-700 hover:bg-red-100 disabled:opacity-50"
                  >
                    解绑
                  </button>
                </div>
              ))
            )}
          </div>
        </div>

        <div className="panel rounded-3xl p-5 sm:p-6">
          <h3 className="text-base font-semibold text-[color:var(--ink)]">最近动态</h3>
          <p className="mt-0.5 text-xs text-[color:var(--muted)]">保留最近 50 条群签到、绑定与后台操作记录。</p>
          <div className="mt-4 max-h-96 space-y-2 overflow-y-auto pr-1">
            {events.length === 0 ? (
              <div className="sub-card px-4 py-5 text-center text-sm text-[color:var(--muted)]">
                暂无动态记录
              </div>
            ) : (
              events.map((event, index) => (
                <div key={`${event.at}-${index}`} className="sub-card px-3 py-2 text-xs">
                  <div className="font-mono text-[11px] text-[color:var(--muted)]">{formatTime(event.at)}</div>
                  <div className="mt-0.5 text-[color:var(--ink)]">{event.message}</div>
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
