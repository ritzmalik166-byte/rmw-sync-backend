import { getSocketIo } from "../../sockets/io.instance.js";

/** Every step a task can take in its history. */
export const TASK_EVENTS = ["assigned", "received", "started", "delayed", "submitted", "approved", "sent_back", "edited", "reassigned", "deleted"];
export const EVENT_OF_STATUS = { received: "received", "in-progress": "started", delay: "delayed", completed: "submitted" };

/**
 * Adds one step to the history of a task and tells the people concerned (never the one who did it).
 * `tell`: { user_id, title, body, manage } where `manage` opens the manager's page instead of "My tasks".
 */
export async function recordTaskEvent(conn, { org_id, task_id, employee_id, actor_id, event, title, note = null, tell = [] }) {
  const [{ insertId }] = await conn.query(
    "INSERT INTO employee_task_events (org_id, task_id, employee_id, actor_id, event, task_title, note) VALUES (?, ?, ?, ?, ?, ?, ?)",
    [org_id, task_id, employee_id, actor_id, event, title, note]);
  const told = new Set([Number(actor_id)]);
  for (const t of tell) {
    if (!t.user_id || told.has(Number(t.user_id))) continue;
    told.add(Number(t.user_id));
    await conn.query(
      "INSERT INTO portal_notifications (org_id, user_id, type, title, body, dedupe_key) VALUES (?, ?, ?, ?, ?, ?)",
      [org_id, t.user_id, t.manage ? "task_manage" : "task", t.title.slice(0, 200), (t.body || title).slice(0, 600), `task:${task_id}:${insertId}`]);
  }
}

/** Open task pages reload when they hear this. Call it after the commit. */
export const tellTasksChanged = (org_id) => getSocketIo()?.to(`org:${org_id}`).emit("tasks_updated");
