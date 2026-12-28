/**
 * The Tasks page for HR and managers.
 *
 *   HR, admins and the owner   every department
 *   Department managers        the people of the departments they manage
 *   Others with the feature    the people of the teams they lead
 * Everybody also sees tasks they assigned or have to review. Which actions a manager may use (create, update, delete)
 * comes from the "Tasks" feature permissions; the routes check those, this file decides whose tasks.
 */
import { pool } from "../../db/connect.js";
import activity_tracker from "../../helper/activity_tracking.js";
import { workingSql } from "../org/activity.js";
import { PERSON_COLUMNS, PERSON_FROM, toPerson } from "../org/people.js";
import { fail } from "../org/structure.js";
import { measure } from "./performance.js";
import { TASK_EVENTS, recordTaskEvent, tellTasksChanged } from "./taskEvents.js";

/** Finished tasks older than this are only in the history and the reports. */
export const RECENT_DAYS = 90;
const PRIORITIES = ["high", "medium", "low"];

// ---------------------------------------------------------------- whose tasks

/** Read from the database, not the login token, so a removed role stops working at once. */
export async function getTaskAccess(orgId, userId, conn = pool.promise()) {
  const [[me]] = await conn.query(
    `SELECT u.id, u.user_name AS name, o.owner_id = u.id AS is_owner,
       (SELECT GROUP_CONCAT(LOWER(TRIM(r.role_name))) FROM apt_user_roles ur JOIN apt_roles r ON r.id = ur.role_id AND r.org_id = ur.org_id
         WHERE ur.user_id = u.id AND ur.org_id = om.org_id) AS roles
     FROM apt_org_members om JOIN apt_users u ON u.id = om.user_id JOIN apt_organizations o ON o.id = om.org_id
     WHERE om.org_id = ? AND om.user_id = ? AND om.is_active = 1`, [orgId, userId]);
  if (!me) throw fail(403, "You are not an active member of this organization");
  const roles = String(me.roles ?? "").split(",");
  const full = Boolean(me.is_owner) || roles.includes("admin") || roles.includes("hr");
  const base = { user_id: me.id, name: me.name, full, is_owner: Boolean(me.is_owner) };
  if (full) return { ...base, managed: [], people: null, can_assign: true, can_edit: true, can_delete: true };

  const [departments] = await conn.query("SELECT id FROM org_departments WHERE org_id = ? AND manager_id = ?", [orgId, userId]);
  const [people] = await conn.query(
    `SELECT user_id FROM org_reporting_lines WHERE org_id = ? AND manager_id = ?
     UNION SELECT dm.user_id FROM org_department_members dm JOIN org_departments d ON d.id = dm.department_id WHERE d.org_id = ? AND d.manager_id = ?`,
    [orgId, userId, orgId, userId]);
  const [grants] = await conn.query(
    `SELECT s.sub_feature_path AS path, a.feature_access AS access FROM org_employee_sub_features_access a
     JOIN apt_sub_features s ON s.id = a.sub_feature_id
     JOIN org_employee_feature_access f ON f.employee_id = a.employee_id AND f.org_id = a.org_id AND f.feature_id = a.feature_id
     WHERE a.employee_id = ? AND a.org_id = ? AND a.access_permission = 1 AND f.access_permission = 1
       AND s.sub_feature_path IN ('manage-employees-tasks', 'assign-task-to-employees')`, [userId, orgId]);
  const may = (path, action) => grants.some((g) => g.path === path && String(g.access).split("-").includes(action));
  return {
    ...base, managed: departments.map((d) => d.id), people: people.map((p) => p.user_id),
    can_assign: may("assign-task-to-employees", "create"), can_edit: may("manage-employees-tasks", "update"), can_delete: may("manage-employees-tasks", "delete"),
  };
}

/** SQL condition on employee_tasks (alias `t`) for the tasks this person may see. */
export function taskScope(access, t = "et") {
  if (access.full) return { sql: "1 = 1", params: [] };
  return { sql: `(${t}.employee_id IN (?) OR ${t}.assigned_by = ? OR ${t}.reporting_manager = ?)`, params: [access.people.length ? access.people : [0], access.user_id, access.user_id] };
}

// ---------------------------------------------------------------- reading

const TASK_SQL = `
  SELECT et.id AS task_id, et.employee_id, et.task_title, et.task_description, et.task_priority, et.task_status, et.complete_status,
         et.task_start_date, et.task_deadline, et.employee_completed_at, et.manager_remarks, et.created_at, et.updated_at,
         et.assigned_by AS assigned_by_id, et.reporting_manager AS reporting_manager_id,
         e.user_name AS employee_name, e.user_image AS employee_image, a.user_name AS assigned_by_name, m.user_name AS reporting_manager_name,
         dm.department_id, d.department_name,
         (SELECT COUNT(*) FROM employee_task_events x WHERE x.task_id = et.id AND x.event = 'sent_back' AND x.employee_id = et.employee_id) AS sent_back
  FROM employee_tasks et
  JOIN apt_users e ON e.id = et.employee_id JOIN apt_users a ON a.id = et.assigned_by JOIN apt_users m ON m.id = et.reporting_manager
  LEFT JOIN org_department_members dm ON dm.user_id = et.employee_id AND dm.org_id = et.org_id
  LEFT JOIN org_departments d ON d.id = dm.department_id`;

/** What the signed-in person may do with one task. Nobody edits or reviews work that somebody else gave them. */
function withActions(access, t) {
  const own = t.employee_id === access.user_id, waiting = t.task_status === "completed" && t.complete_status === "pending";
  const mayChange = !own || t.assigned_by_id === access.user_id;
  return {
    ...t, can_edit: access.can_edit && mayChange && t.task_status !== "completed",
    can_delete: access.can_delete && mayChange && t.complete_status !== "approved",
    can_review: access.can_edit && waiting && (!own || access.is_owner),
  };
}

/** Everything the page needs: departments, people, teams, and the tasks that are open or were finished lately. */
export async function loadDesk(orgId, userId) {
  const db = pool.promise();
  const access = await getTaskAccess(orgId, userId);
  const scope = taskScope(access);
  const [[people], [departments], [members], [teams], [memberships], [tasks], [[org]]] = await Promise.all([
    db.query(`SELECT ${PERSON_COLUMNS} ${PERSON_FROM} AND ${workingSql("u.id", "om.org_id")} ORDER BY u.user_name`, [orgId]),
    db.query("SELECT id, department_name, manager_id FROM org_departments WHERE org_id = ? ORDER BY department_name", [orgId]),
    db.query("SELECT user_id, department_id FROM org_department_members WHERE org_id = ?", [orgId]),
    db.query("SELECT id, team_name, department_id, admin_id AS lead_id FROM org_teams WHERE org_id = ? AND archived_at IS NULL AND department_id IS NOT NULL ORDER BY team_name", [orgId]),
    db.query("SELECT user_id, team_id FROM team_members WHERE org_id = ? AND leave_date IS NULL", [orgId]),
    db.query(
      `${TASK_SQL} WHERE et.org_id = ? AND ${scope.sql} AND (et.task_status <> 'completed' OR et.complete_status <> 'approved' OR et.employee_completed_at >= NOW() - INTERVAL ? DAY)
       ORDER BY et.id DESC`, [orgId, ...scope.params, RECENT_DAYS]),
    db.query("SELECT org_name FROM apt_organizations WHERE id = ?", [orgId]),
  ]);
  const departmentOf = new Map(members.map((m) => [m.user_id, m.department_id])), teamIds = new Set(teams.map((t) => t.id));
  const teamOf = new Map(memberships.filter((m) => teamIds.has(m.team_id)).map((m) => [m.user_id, m.team_id]));
  const shown = people.filter((p) => access.full || access.people.includes(p.user_id))
    .map((p) => ({ ...toPerson(p), department_id: departmentOf.get(p.user_id) ?? null, team_id: teamOf.get(p.user_id) ?? null }));
  const inUse = new Set(shown.map((p) => p.department_id));
  const visible = departments.filter((d) => access.full || inUse.has(d.id));
  return {
    org_name: org.org_name,
    me: { user_id: access.user_id, full: access.full, can_assign: access.can_assign, can_edit: access.can_edit, can_delete: access.can_delete },
    departments: visible, teams: teams.filter((t) => visible.some((d) => d.id === t.department_id)), people: shown,
    tasks: tasks.map((t) => withActions(access, t)), recent_days: RECENT_DAYS,
  };
}

const toId = (value, label) => {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw fail(400, `${label} is not valid`);
  return n;
};
const isDay = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v)) && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString().startsWith(v);
function period({ from, to }) {
  if (!isDay(from) || !isDay(to)) throw fail(400, "Choose a start and an end date");
  if (from > to) throw fail(400, "The start date must be before the end date");
  return [`${from} 00:00:00`, `${to} 23:59:59`];
}

async function findTask(conn, access, orgId, id, lock = false) {
  const scope = taskScope(access);
  if (lock) await conn.query("SELECT id FROM employee_tasks WHERE id = ? AND org_id = ? FOR UPDATE", [toId(id, "Task"), orgId]);
  const [[task]] = await conn.query(`${TASK_SQL} WHERE et.id = ? AND et.org_id = ? AND ${scope.sql}`, [toId(id, "Task"), orgId, ...scope.params]);
  if (!task) throw fail(404, "This task no longer exists, or it belongs to another department");
  return withActions(access, task);
}

const EVENT_SQL = `
  SELECT ev.id, ev.task_id, ev.employee_id, ev.event, ev.task_title, ev.note, ev.created_at, ev.actor_id,
         e.user_name AS employee_name, e.user_image AS employee_image, a.user_name AS actor_name, t.id IS NOT NULL AS task_exists
  FROM employee_task_events ev JOIN apt_users e ON e.id = ev.employee_id LEFT JOIN apt_users a ON a.id = ev.actor_id
  LEFT JOIN employee_tasks t ON t.id = ev.task_id`;

export async function loadTask(orgId, userId, id) {
  const db = pool.promise();
  const task = await findTask(db, await getTaskAccess(orgId, userId), orgId, id);
  const [events] = await db.query(`${EVENT_SQL} WHERE ev.task_id = ? AND ev.org_id = ? ORDER BY ev.id DESC`, [task.task_id, orgId]);
  return { task, events };
}

/** Department and person filters shared by the history and the reports. */
function narrow(query, column) {
  let sql = "";
  const params = [];
  if (query.employee_id) { sql += ` AND ${column}.employee_id = ?`; params.push(toId(query.employee_id, "Person")); }
  if (query.department_id) {
    sql += ` AND ${column}.employee_id IN (SELECT user_id FROM org_department_members WHERE department_id = ?)`;
    params.push(toId(query.department_id, "Department"));
  }
  return { sql, params };
}

const HISTORY_PAGE = 60;
/** What happened between two days, newest first. */
export async function loadHistory(orgId, userId, query) {
  const access = await getTaskAccess(orgId, userId), [from, to] = period(query), extra = narrow(query, "ev");
  let where = "ev.org_id = ? AND ev.created_at BETWEEN ? AND ?" + extra.sql;
  const params = [orgId, from, to, ...extra.params];
  if (!access.full) {
    // deleted tasks have no row left, so those are matched by the person alone
    where += " AND (ev.employee_id IN (?) OR t.assigned_by = ? OR t.reporting_manager = ?)";
    params.push(access.people.length ? access.people : [0], access.user_id, access.user_id);
  }
  if (query.event) {
    if (!TASK_EVENTS.includes(query.event)) throw fail(400, "This kind of activity does not exist");
    where += " AND ev.event = ?";
    params.push(query.event);
  }
  if (query.before) { where += " AND ev.id < ?"; params.push(toId(query.before, "Page")); }
  const [rows] = await pool.promise().query(`${EVENT_SQL} WHERE ${where} ORDER BY ev.id DESC LIMIT ${HISTORY_PAGE + 1}`, params);
  return { items: rows.slice(0, HISTORY_PAGE), more: rows.length > HISTORY_PAGE };
}

/** Tasks due between two days and how everybody did with them. Also the data of the downloads. */
export async function loadPerformance(orgId, userId, query) {
  const db = pool.promise();
  const access = await getTaskAccess(orgId, userId), [from, to] = period(query), scope = taskScope(access), extra = narrow(query, "et");
  const [tasks] = await db.query(
    `${TASK_SQL} WHERE et.org_id = ? AND ${scope.sql} AND et.task_deadline BETWEEN ? AND ?${extra.sql} ORDER BY et.task_deadline, et.id`, [orgId, ...scope.params, from, to, ...extra.params]);
  const now = new Date(), byPerson = new Map();
  for (const t of tasks) byPerson.set(t.employee_id, [...(byPerson.get(t.employee_id) ?? []), t]);
  const people = [...byPerson.values()].map((list) => ({
    user_id: list[0].employee_id, user_name: list[0].employee_name, user_image: list[0].employee_image, department_name: list[0].department_name, ...measure(list, now),
  })).sort((a, b) => (b.score ?? -1) - (a.score ?? -1) || b.submitted - a.submitted || a.user_name.localeCompare(b.user_name));
  return { from: query.from, to: query.to, people, total: measure(tasks, now), tasks: tasks.map((t) => withActions(access, t)) };
}

// ---------------------------------------------------------------- changing

async function change(orgId, userId, fn) {
  const conn = await pool.promise().getConnection();
  let result;
  try {
    await conn.beginTransaction();
    result = await fn(conn, await getTaskAccess(orgId, userId, conn));
    await conn.commit();
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
  tellTasksChanged(orgId);
  return result;
}

const cleanText = (value, max, label, required) => {
  const v = String(value ?? "").trim();
  if (!v && required) throw fail(400, `${label} is required`);
  if (v.length > max) throw fail(400, `${label} can have at most ${max} characters`);
  return v || null;
};
const priorityOf = (v) => {
  if (!PRIORITIES.includes(v)) throw fail(400, "Priority must be high, medium or low");
  return v;
};
/** "2026-12-24" and "18:00" to one local date and time. */
function moment(day, time, label) {
  if (!isDay(day)) throw fail(400, `${label} is required`);
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(time))) throw fail(400, `The time of the ${label.toLowerCase()} is not valid`);
  return `${day} ${time}:00`;
}
const checkDates = (start, deadline, deadlineChanged) => {
  if (new Date(deadline) <= new Date(start)) throw fail(400, "The deadline must be after the start date");
  if (deadlineChanged && new Date(deadline) < new Date()) throw fail(400, "The deadline has already passed. Choose a later one.");
};

/** The people a task may be given to, each with the manager who reviews it. */
async function findAssignees(conn, access, orgId, list) {
  if (!Array.isArray(list) || !list.length) throw fail(400, "Choose at least one person");
  const ids = [...new Set(list.map((i) => toId(i, "Person")))];
  const [rows] = await conn.query(
    `SELECT u.id, u.user_name, (SELECT d.manager_id FROM org_department_members dm JOIN org_departments d ON d.id = dm.department_id
        JOIN apt_org_members x ON x.user_id = d.manager_id AND x.org_id = d.org_id AND x.is_active = 1
       WHERE dm.user_id = u.id AND dm.org_id = om.org_id AND d.manager_id <> u.id) AS manager_id
     FROM apt_org_members om JOIN apt_users u ON u.id = om.user_id WHERE om.org_id = ? AND om.is_active = 1 AND ${workingSql("om.user_id", "om.org_id")} AND om.user_id IN (?)`, [orgId, ids]);
  if (rows.length !== ids.length) throw fail(400, "One of these people is not active in your organization");
  const outside = access.full ? [] : rows.filter((p) => !access.people.includes(p.id));
  if (outside.length) throw fail(403, `${outside.map((p) => p.user_name).join(", ")} ${outside.length === 1 ? "is" : "are"} not in your department`);
  return rows;
}

const dueText = (deadline) => `Due ${new Date(deadline).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" })}.`;

/** Gives the same task to one or more people; each gets their own copy to work on. */
export const createTasks = (orgId, userId, input) => change(orgId, userId, async (conn, access) => {
  const title = cleanText(input.title, 255, "Task title", true), description = cleanText(input.description, 5000, "Description"), priority = priorityOf(input.priority ?? "medium");
  const start = moment(input.start_date, "00:00", "Start date"), deadline = moment(input.deadline, input.deadline_time ?? "18:00", "Deadline");
  checkDates(start, deadline, true);
  const people = await findAssignees(conn, access, orgId, input.employee_ids);
  const task_ids = [];
  for (const p of people) {
    const [{ insertId }] = await conn.query(
      `INSERT INTO employee_tasks (employee_id, org_id, assigned_by, reporting_manager, task_title, task_description, task_priority, task_start_date, task_deadline)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, [p.id, orgId, access.user_id, p.manager_id ?? access.user_id, title, description, priority, start, deadline]);
    task_ids.push(insertId);
    await recordTaskEvent(conn, {
      org_id: orgId, task_id: insertId, employee_id: p.id, actor_id: access.user_id, event: "assigned", title,
      tell: [{ user_id: p.id, title: `New task: ${title}`, body: `${access.name} assigned you a task. ${dueText(deadline)}` }],
    });
    await activity_tracker(conn, access.user_id, access.name, `Assigned the task "${title}" to ${p.user_name}`, orgId, "TASK_CREATED_AND_ASSIGNED");
  }
  return { task_ids };
});

const pad = (n) => String(n).padStart(2, "0");
const local = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:00`;

export const updateTask = (orgId, userId, id, input) => change(orgId, userId, async (conn, access) => {
  const task = await findTask(conn, access, orgId, id, true);
  if (!task.can_edit) throw fail(task.task_status === "completed" ? 409 : 403, task.task_status === "completed" ? "This task has been handed in, so it can no longer be edited" : "You cannot edit this task");
  const set = {}, changes = [];
  const put = (column, value, before, label) => { if (value !== before) { set[column] = value; changes.push(label); } };
  if (input.title !== undefined) put("task_title", cleanText(input.title, 255, "Task title", true), task.task_title, "title");
  if (input.description !== undefined) put("task_description", cleanText(input.description, 5000, "Description"), task.task_description || null, "description");
  if (input.priority !== undefined) put("task_priority", priorityOf(input.priority), task.task_priority, `priority to ${input.priority}`);
  const startBefore = local(task.task_start_date), dueBefore = local(task.task_deadline);
  // a start time set elsewhere stays when the day does not change
  const start = input.start_date === undefined || startBefore.startsWith(input.start_date) ? startBefore : moment(input.start_date, "00:00", "Start date");
  const deadline = input.deadline === undefined ? dueBefore : moment(input.deadline, input.deadline_time ?? "18:00", "Deadline");
  if (start !== startBefore || deadline !== dueBefore) checkDates(start, deadline, deadline !== dueBefore);
  put("task_start_date", start, startBefore, "start date");
  put("task_deadline", deadline, dueBefore, `deadline to ${new Date(deadline).toLocaleDateString("en-GB", { day: "numeric", month: "short" })}`);
  const title = set.task_title ?? task.task_title;

  let person = null;
  if (input.employee_id !== undefined && Number(input.employee_id) !== task.employee_id) {
    [person] = await findAssignees(conn, access, orgId, [input.employee_id]);
    // the new person starts from the beginning
    Object.assign(set, { employee_id: person.id, reporting_manager: person.manager_id ?? access.user_id, task_status: "pending", complete_status: "pending" });
  }
  if (!Object.keys(set).length) return { task_id: task.task_id };
  await conn.query("UPDATE employee_tasks SET ? WHERE id = ?", [set, task.task_id]);
  const step = { org_id: orgId, task_id: task.task_id, actor_id: access.user_id, title };
  if (changes.length) {
    await recordTaskEvent(conn, {
      ...step, employee_id: task.employee_id, event: "edited", note: `Changed ${changes.join(", ")}`,
      tell: person ? [] : [{ user_id: task.employee_id, title: `Task changed: ${title}`, body: `${access.name} changed the ${changes.join(", ")}.` }],
    });
  }
  if (person) {
    await recordTaskEvent(conn, {
      ...step, employee_id: person.id, event: "reassigned", note: `From ${task.employee_name} to ${person.user_name}`,
      tell: [
        { user_id: person.id, title: `New task: ${title}`, body: `${access.name} assigned you a task. ${dueText(deadline)}` },
        { user_id: task.employee_id, title: `Task moved: ${title}`, body: `${access.name} gave this task to ${person.user_name}.` },
      ],
    });
  }
  await activity_tracker(conn, access.user_id, access.name, `Updated the task "${title}" of ${task.employee_name}${person ? `, now assigned to ${person.user_name}` : ""}${changes.length ? `: ${changes.join(", ")}` : ""}`, orgId, "TASK_INFORMATION_UPDATED");
  return { task_id: task.task_id };
});

/** Approves finished work, or sends it back to be done again. */
export const reviewTask = (orgId, userId, id, input) => change(orgId, userId, async (conn, access) => {
  const task = await findTask(conn, access, orgId, id, true);
  const approve = input.decision === "approve";
  if (!approve && input.decision !== "send_back") throw fail(400, "Choose to approve the task or to send it back");
  if (task.task_status !== "completed" || task.complete_status !== "pending") throw fail(409, "This task is not waiting for a review");
  if (!task.can_review) throw fail(403, "You cannot review this task");
  const remarks = cleanText(input.remarks, 2000, "A note for the employee", !approve);
  await conn.query(
    approve ? "UPDATE employee_tasks SET complete_status = 'approved', manager_remarks = ? WHERE id = ?"
      : "UPDATE employee_tasks SET complete_status = 'rejected', task_status = 'pending', employee_completed_at = NULL, manager_remarks = ? WHERE id = ?", [remarks, task.task_id]);
  await recordTaskEvent(conn, {
    org_id: orgId, task_id: task.task_id, employee_id: task.employee_id, actor_id: access.user_id, event: approve ? "approved" : "sent_back", title: task.task_title, note: remarks,
    tell: [{ user_id: task.employee_id, title: `${approve ? "Task approved" : "Task sent back"}: ${task.task_title}`, body: [`${access.name} ${approve ? "approved your work." : "asked for changes."}`, remarks].filter(Boolean).join(" ") }],
  });
  await activity_tracker(conn, access.user_id, access.name, `${approve ? "Approved" : "Sent back"} the task "${task.task_title}" of ${task.employee_name}`, orgId, "TASK_COMPLETE_STATUS_UPDATED");
  return { task_id: task.task_id };
});

export const deleteTask = (orgId, userId, id) => change(orgId, userId, async (conn, access) => {
  const task = await findTask(conn, access, orgId, id, true);
  if (!task.can_delete) throw fail(task.complete_status === "approved" ? 409 : 403, task.complete_status === "approved" ? "Approved tasks stay for the reports and cannot be deleted" : "You cannot delete this task");
  await conn.query("DELETE FROM employee_tasks WHERE id = ?", [task.task_id]);
  await recordTaskEvent(conn, {
    org_id: orgId, task_id: task.task_id, employee_id: task.employee_id, actor_id: access.user_id, event: "deleted", title: task.task_title,
    tell: [{ user_id: task.employee_id, title: `Task cancelled: ${task.task_title}`, body: `${access.name} deleted this task. You no longer need to do it.` }],
  });
  await activity_tracker(conn, access.user_id, access.name, `Deleted the task "${task.task_title}" of ${task.employee_name}`, orgId, "TASK_DELETED");
  return null;
});
