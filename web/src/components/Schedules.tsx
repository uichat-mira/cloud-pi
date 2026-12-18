import { useEffect, useState } from "react";
import type { ApiClient } from "../api/client";
import type { ScheduleCreateInput, ScheduleView } from "../api/types";

type Frequency = "daily" | "weekdays" | "weekly" | "hourly" | "every_5_minutes" | "once";

const FREQUENCY_LABELS: Record<Frequency, string> = {
  daily: "每天",
  weekdays: "工作日",
  weekly: "每周",
  hourly: "每小时",
  every_5_minutes: "每 5 分钟",
  once: "仅一次",
};

const WEEKDAY_LABELS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

interface FormState {
  name: string;
  topic: string;
  goal: string;
  frequency: Frequency;
  time: string;
  weekday: string;
  onceAt: string;
  timezone: string;
}

function emptyForm(): FormState {
  return {
    name: "",
    topic: "",
    goal: "",
    frequency: "daily",
    time: "09:00",
    weekday: "1",
    onceAt: "",
    timezone: "Asia/Shanghai",
  };
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

function cronFor(form: FormState): string {
  const [hourText, minuteText] = form.time.split(":");
  const hour = Number(hourText);
  const minute = Number(minuteText);
  switch (form.frequency) {
    case "daily":
      return `${minute} ${hour} * * *`;
    case "weekdays":
      return `${minute} ${hour} * * 1-5`;
    case "weekly":
      return `${minute} ${hour} * * ${form.weekday}`;
    case "hourly":
      return `${minute} * * * *`;
    case "every_5_minutes":
      return "*/5 * * * *";
    default:
      return `${minute} ${hour} * * *`;
  }
}

function detectFrequency(cron: string | null): Frequency {
  if (!cron) return "daily";
  if (cron.startsWith("*/5 ")) return "every_5_minutes";
  const parts = cron.split(/\s+/);
  if (parts.length >= 5) {
    if (parts[1] === "*") return "hourly";
    if (parts[4] === "1-5") return "weekdays";
    if (parts[4] === "*") return "daily";
    if (/^\d$/.test(parts[4])) return "weekly";
  }
  return "daily";
}

function formFromSchedule(schedule: ScheduleView): FormState {
  if (schedule.kind === "once") {
    const local = schedule.onceAt ?? "";
    return {
      ...emptyForm(),
      name: schedule.name,
      topic: schedule.request.topic,
      goal: schedule.request.goal,
      frequency: "once",
      onceAt: local.includes("T") ? local.slice(0, 16) : local,
      timezone: schedule.timezone,
    };
  }
  const cron = schedule.cron ?? "0 9 * * *";
  const parts = cron.split(/\s+/);
  return {
    ...emptyForm(),
    name: schedule.name,
    topic: schedule.request.topic,
    goal: schedule.request.goal,
    frequency: detectFrequency(cron),
    time: `${pad(Number(parts[1]) || 0)}:${pad(Number(parts[0]) || 0)}`,
    weekday: /^\d$/.test(parts[4] ?? "") ? parts[4] : "1",
    timezone: schedule.timezone,
  };
}

function relativeTime(iso: string | null): string {
  if (!iso) return "未安排";
  const value = Date.parse(iso);
  if (!Number.isFinite(value)) return iso;
  const deltaSeconds = Math.round((value - Date.now()) / 1_000);
  const formatter = new Intl.RelativeTimeFormat("zh-CN", { numeric: "auto" });
  if (Math.abs(deltaSeconds) < 60) return formatter.format(deltaSeconds, "second");
  const minutes = Math.round(deltaSeconds / 60);
  if (Math.abs(minutes) < 60) return formatter.format(minutes, "minute");
  const hours = Math.round(minutes / 60);
  if (Math.abs(hours) < 24) return formatter.format(hours, "hour");
  return formatter.format(Math.round(hours / 24), "day");
}

function statusLabel(schedule: ScheduleView): string {
  if (schedule.status === "active") return "运行中";
  if (schedule.status === "paused") return schedule.autoPauseReason ? "已自动暂停" : "已暂停";
  return "已完成";
}

function lastRunLabel(schedule: ScheduleView): string {
  const run = schedule.lastRun;
  if (!run) return "尚无执行记录";
  const status =
    run.status === "succeeded"
      ? "成功"
      : run.status === "partial"
        ? "部分成功"
        : run.status === "failed"
          ? "失败"
          : run.status === "timeout"
            ? "超时"
            : run.status === "cancelled"
              ? "已取消"
              : run.status ?? "未知";
  const at = run.finishedAt ? relativeTime(run.finishedAt) : "";
  return `最近${status}${at ? ` · ${at}` : ""}${run.runId ? ` · ${run.runId}` : ""}`;
}

export function Schedules({ api }: { api: ApiClient }) {
  const [schedules, setSchedules] = useState<ScheduleView[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [form, setForm] = useState<FormState>(emptyForm);
  const [editingId, setEditingId] = useState<string | null>(null);

  async function load() {
    setLoading(true);
    setError(null);
    try {
      const page = await api.listSchedules();
      setSchedules(page.schedules);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "无法加载定时任务");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load();
    // Load once on mount; refreshes are explicit.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function resetForm() {
    setForm(emptyForm());
    setEditingId(null);
  }

  function startEdit(schedule: ScheduleView) {
    setEditingId(schedule.scheduleId);
    setForm(formFromSchedule(schedule));
    setNotice(null);
    setError(null);
  }

  function toInput(): ScheduleCreateInput | null {
    if (!form.topic.trim()) {
      setError("请填写研究主题");
      return null;
    }
    const request = {
      topic: form.topic.trim(),
      ...(form.goal.trim() ? { goal: form.goal.trim() } : {}),
    };
    if (form.frequency === "once") {
      if (!form.onceAt) {
        setError("请选择执行时间");
        return null;
      }
      return {
        name: form.name.trim(),
        kind: "once",
        timezone: form.timezone,
        at: form.onceAt,
        request,
      };
    }
    return {
      name: form.name.trim(),
      kind: "recurring",
      timezone: form.timezone,
      cron: cronFor(form),
      request,
    };
  }

  async function submit() {
    if (busy) return;
    const input = toInput();
    if (!input) return;
    setBusy("save");
    setError(null);
    setNotice(null);
    try {
      if (editingId) {
        await api.updateSchedule(editingId, input);
        setNotice("定时任务已更新");
      } else {
        await api.createSchedule(input);
        setNotice("定时任务已创建，结果会进入该账号的“定时任务”会话。");
      }
      resetForm();
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "保存失败");
    } finally {
      setBusy(null);
    }
  }

  async function act(id: string, action: "pause" | "enable" | "delete" | "run") {
    if (busy) return;
    setBusy(id);
    setError(null);
    setNotice(null);
    try {
      if (action === "pause") await api.pauseSchedule(id);
      else if (action === "enable") await api.enableSchedule(id);
      else if (action === "delete") await api.deleteSchedule(id);
      else await api.runScheduleNow(id);
      setNotice(
        action === "pause"
          ? "已暂停"
          : action === "enable"
            ? "已恢复"
            : action === "delete"
              ? "已删除"
              : "已立即执行一次",
      );
      if (action === "delete" && editingId === id) resetForm();
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "操作失败");
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="workspace memory-workspace">
      <section className="memory" aria-label="定时任务">
        <div className="memory-header">
          <div>
            <h2>定时任务</h2>
            <p className="muted small">
              每个计划只属于当前账号，结果默认回到“定时任务”会话。连续失败会自动暂停并给出原因。
            </p>
          </div>
          <button type="button" className="secondary small" onClick={() => void load()} disabled={loading}>
            刷新
          </button>
        </div>

        {notice ? (
          <div className="notice notice-success" role="status">
            <span>{notice}</span>
          </div>
        ) : null}
        {error ? (
          <div className="notice notice-danger" role="alert">
            <span>{error}</span>
          </div>
        ) : null}
        {loading && schedules.length === 0 ? <p className="muted small">正在加载定时任务…</p> : null}

        <div className="memory-card schedule-form-card">
          <h3>{editingId ? "编辑计划" : "创建计划"}</h3>
          <div className="schedule-form">
            <label>
              名称
              <input
                value={form.name}
                onChange={(event) => setForm({ ...form, name: event.target.value })}
                placeholder="例如：每日 AI 进展"
                maxLength={200}
              />
            </label>
            <label>
              研究主题
              <input
                value={form.topic}
                onChange={(event) => setForm({ ...form, topic: event.target.value })}
                placeholder="例如：最近 48 小时 AI Agent 工程进展"
              />
            </label>
            <label>
              目标（可选）
              <input
                value={form.goal}
                onChange={(event) => setForm({ ...form, goal: event.target.value })}
                placeholder="例如：关注可落地的工程变化"
              />
            </label>
            <div className="schedule-row">
              <label>
                频率
                <select
                  value={form.frequency}
                  onChange={(event) =>
                    setForm({ ...form, frequency: event.target.value as Frequency })
                  }
                >
                  {Object.entries(FREQUENCY_LABELS).map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
              {form.frequency === "once" ? (
                <label>
                  执行时间
                  <input
                    type="datetime-local"
                    value={form.onceAt}
                    onChange={(event) => setForm({ ...form, onceAt: event.target.value })}
                  />
                </label>
              ) : form.frequency === "every_5_minutes" ? null : (
                <label>
                  时间点
                  <input
                    type="time"
                    value={form.time}
                    onChange={(event) => setForm({ ...form, time: event.target.value })}
                  />
                </label>
              )}
              {form.frequency === "weekly" ? (
                <label>
                  星期
                  <select
                    value={form.weekday}
                    onChange={(event) => setForm({ ...form, weekday: event.target.value })}
                  >
                    {WEEKDAY_LABELS.map((label, index) => (
                      <option key={label} value={String(index)}>
                        {label}
                      </option>
                    ))}
                  </select>
                </label>
              ) : null}
              <label>
                时区
                <input
                  value={form.timezone}
                  onChange={(event) => setForm({ ...form, timezone: event.target.value })}
                  placeholder="Asia/Shanghai"
                />
              </label>
            </div>
            <div className="memory-footer">
              <button type="button" className="primary small" onClick={() => void submit()} disabled={busy !== null}>
                {busy === "save" ? "正在保存…" : editingId ? "保存修改" : "创建计划"}
              </button>
              {editingId ? (
                <button type="button" className="secondary small" onClick={resetForm} disabled={busy !== null}>
                  取消编辑
                </button>
              ) : null}
            </div>
          </div>
        </div>

        {!loading && schedules.length === 0 ? (
          <div className="empty-chat">
            <h2>还没有定时任务</h2>
            <p className="muted">创建一个计划后，到点会自动执行并把结果投递到本账号的会话。</p>
          </div>
        ) : null}

        <ul className="memory-list">
          {schedules.map((schedule) => (
            <li key={schedule.scheduleId} className="memory-card schedule-card">
              <div className="memory-footer">
                <div>
                  <strong>{schedule.name || schedule.request.topic}</strong>
                  <p className="muted small">{schedule.request.topic}</p>
                </div>
                <span className={schedule.status === "active" ? "binding-status is-bound" : "binding-status"}>
                  {statusLabel(schedule)}
                </span>
              </div>
              <div className="memory-meta muted small">
                <span>
                  {schedule.kind === "once"
                    ? `一次 · ${schedule.onceAt ?? ""}`
                    : schedule.cron
                      ? `${FREQUENCY_LABELS[detectFrequency(schedule.cron)]} · ${schedule.cron}`
                      : "周期计划"}
                </span>
                <span>下次执行 {relativeTime(schedule.nextRunAt)}</span>
                <span>{lastRunLabel(schedule)}</span>
              </div>
              {schedule.autoPauseReason ? (
                <div className="notice notice-danger" role="status">
                  <span>{schedule.autoPauseReason}</span>
                  {schedule.autoPausedAt ? <span className="muted small">{relativeTime(schedule.autoPausedAt)}</span> : null}
                </div>
              ) : null}
              {schedule.lastRun?.error ? (
                <p className="muted small">失败原因：{schedule.lastRun.error.message}</p>
              ) : null}
              <div className="memory-footer schedule-actions">
                <button type="button" className="secondary small" onClick={() => startEdit(schedule)} disabled={busy !== null}>
                  编辑
                </button>
                {schedule.status === "active" ? (
                  <button type="button" className="secondary small" onClick={() => void act(schedule.scheduleId, "pause")} disabled={busy !== null}>
                    暂停
                  </button>
                ) : schedule.status === "paused" ? (
                  <button type="button" className="secondary small" onClick={() => void act(schedule.scheduleId, "enable")} disabled={busy !== null}>
                    恢复
                  </button>
                ) : null}
                <button type="button" className="primary small" onClick={() => void act(schedule.scheduleId, "run")} disabled={busy !== null}>
                  {busy === schedule.scheduleId ? "正在执行…" : "立即执行"}
                </button>
                <button type="button" className="danger small" onClick={() => void act(schedule.scheduleId, "delete")} disabled={busy !== null}>
                  删除
                </button>
              </div>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
