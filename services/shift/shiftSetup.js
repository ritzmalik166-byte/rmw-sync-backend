/** Creating shifts and deciding who is on which one. The page behind it: Organization settings > Shifts. */
import { pool } from "../../db/connect.js";
import { workingSql } from "../org/activity.js";
import { getPolicy } from "../policy/attendancePolicy.js";
import { ymd } from "../policy/policyDays.js";
import { activeRow, cleanShift, companyDefault, parseDays, resolveShift, rulesForShift } from "./shiftRules.js";

const db = () => pool.promise();
const fail = (status, message) => Object.assign(new Error(message), { status });
const idList = (v) => [...new Set((Array.isArray(v) ? v : [v]).map(Number))].filter((n) => Number.isInteger(n) && n > 0);
const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v ?? "")) && ymd(new Date(`${v}T00:00:00`)) === v;

async function log(conn, orgId, actorId, type, text) {
  await conn.query(
    `INSERT INTO management_activity_log (org_id, activity_type, activity_overview, performed_by, performed_by_name)
     SELECT ?, ?, ?, id, user_name FROM apt_users WHERE id = ?`, [orgId, type, text.slice(0, 1000), actorId]);
}

async function transaction(work) {
  const conn = await db().getConnection();
  try {
    await conn.beginTransaction();
    const result = await work(conn);
    await conn.commit();
    return result;
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

/** Every shift (also archived ones, which past days may still use), keyed by id, with its limits worked out. */
export async function loadShifts(orgId) {
  const [policy, [rows]] = await Promise.all([
    getPolicy(orgId),
    db().query(`SELECT id, shift_name, TIME_FORMAT(start_time,'%H:%i') start_time, TIME_FORMAT(end_time,'%H:%i') end_time, working_days,
                late_after_min, half_day_after_min, early_out_min, is_active FROM attendance_shifts WHERE org_id = ? ORDER BY start_time, id`, [orgId]),
  ]);
  const withRules = (s) => ({ ...s, rules: rulesForShift(s, policy ?? undefined) });
  return {
    policy,
    fallback: withRules(companyDefault(policy ?? undefined, process.env.WEEKLY_OFF_DAYS || "SAT,SUN")),
    shifts: new Map(rows.map((r) => [r.id, withRules({ ...r, is_active: Boolean(r.is_active), working_days: parseDays(r.working_days) })])),
  };
}

/** Assignment rows grouped by department and by employee, oldest first. */
export async function loadAssignments(orgId) {
  const [rows] = await db().query(
    `SELECT a.id, a.department_id, a.user_id, a.shift_id, DATE_FORMAT(a.effective_from,'%Y-%m-%d') effective_from,
            DATE_FORMAT(a.updated_at,'%Y-%m-%d %H:%i:%s') changed_at, u.user_name assigned_by
     FROM attendance_shift_assignments a LEFT JOIN apt_users u ON u.id = a.assigned_by WHERE a.org_id = ? ORDER BY a.effective_from`, [orgId]);
  const group = (key) => rows.reduce((map, r) => (r[key] ? map.set(r[key], [...(map.get(r[key]) ?? []), r]) : map), new Map());
  return { rows, byDepartment: group("department_id"), byUser: group("user_id") };
}

/** Members with their department; `working` tells active from inactive people (org/activity.js). The owner runs the company and is not on a shift. */
export async function loadPeople(orgId, userId = null) {
  const [rows] = await db().query(
    `SELECT u.id user_id, u.user_name, u.user_image, d.id department_id, d.department_name, ${workingSql("m.user_id", "m.org_id")} working,
            COALESCE(NULLIF(m.emp_code,''), (SELECT COALESCE(NULLIF(e.employee_code,''), e.device_code) FROM essl_employees e WHERE e.portal_user_id = u.id LIMIT 1)) emp_code
     FROM apt_org_members m JOIN apt_users u ON u.id = m.user_id JOIN apt_organizations o ON o.id = m.org_id
     LEFT JOIN org_department_members dm ON dm.user_id = u.id AND dm.org_id = m.org_id
     LEFT JOIN org_departments d ON d.id = dm.department_id
     WHERE m.org_id = ? AND m.is_active = 1 AND o.owner_id <> u.id ${userId ? "AND u.id = ?" : ""} ORDER BY u.user_name, u.id`, userId ? [orgId, userId] : [orgId]);
  return rows.map((r) => ({ ...r, working: Boolean(r.working) }));
}

const nextRow = (rows, today) => {
  const r = (rows ?? []).find((x) => x.effective_from > today);
  return r ? { id: r.id, shift_id: r.shift_id, from: r.effective_from } : null;
};

/** Everything the setup page shows. */
export async function getSetup(orgId) {
  const today = ymd(new Date());
  const [{ shifts, fallback }, { rows, byDepartment, byUser }, people, [departments]] = await Promise.all([
    loadShifts(orgId), loadAssignments(orgId), loadPeople(orgId),
    db().query("SELECT id, department_name FROM org_departments WHERE org_id = ? ORDER BY department_name", [orgId]),
  ]);
  const members = people.filter((p) => p.working).map((p) => {
    const own = byUser.get(p.user_id);
    return { ...p, ...resolveShift(today, { own, department: byDepartment.get(p.department_id) }), next: nextRow(own, today) };
  });
  const units = departments.map((d) => {
    const now = activeRow(byDepartment.get(d.id), today);
    return { ...d, people: members.filter((m) => m.department_id === d.id).length, shift_id: now?.shift_id ?? null, since: now?.effective_from ?? null, next: nextRow(byDepartment.get(d.id), today) };
  });
  const nameOf = new Map(people.map((p) => [p.user_id, p.user_name]));
  const unitName = new Map(departments.map((d) => [d.id, d.department_name]));
  return {
    today, company_default: fallback,
    shifts: [...shifts.values()].filter((s) => s.is_active).map((s) => ({ ...s, people: members.filter((m) => m.shift_id === s.id).length })),
    departments: units, people: members,
    history: rows.map((r) => ({
      id: r.id, target: r.department_id ? "department" : "employee", target_name: r.department_id ? unitName.get(r.department_id) : nameOf.get(r.user_id) ?? "Former employee",
      shift_id: r.shift_id, shift_name: r.shift_id ? shifts.get(r.shift_id)?.shift_name ?? null : null, effective_from: r.effective_from, assigned_by: r.assigned_by, changed_at: r.changed_at,
    })).sort((a, b) => b.changed_at.localeCompare(a.changed_at) || b.id - a.id),
  };
}

async function requireShift(conn, orgId, id) {
  const [[row]] = await conn.query("SELECT id, shift_name FROM attendance_shifts WHERE id = ? AND org_id = ? AND is_active = 1 FOR UPDATE", [Number(id) || 0, orgId]);
  if (!row) throw fail(404, "This shift no longer exists. Refresh the page.");
  return row;
}

async function requireFreeName(conn, orgId, name, exceptId = 0) {
  const [[same]] = await conn.query("SELECT id FROM attendance_shifts WHERE org_id = ? AND shift_name = ? AND is_active = 1 AND id <> ?", [orgId, name, exceptId]);
  if (same) throw fail(409, `There is already a shift called “${name}”.`);
}

const COLUMNS = ["shift_name", "start_time", "end_time", "working_days", "late_after_min", "half_day_after_min", "early_out_min"];
const valuesOf = (s) => COLUMNS.map((c) => (c === "working_days" ? s[c].join(",") : s[c]));
const describe = (s) => `${s.start_time} to ${s.end_time}, ${s.working_days.join(" ")}`;

export async function createShift(orgId, actorId, input) {
  const s = cleanShift(input);
  return transaction(async (conn) => {
    await requireFreeName(conn, orgId, s.shift_name);
    const [r] = await conn.query(`INSERT INTO attendance_shifts (org_id, created_by, ${COLUMNS.join(", ")}) VALUES (?, ?, ${COLUMNS.map(() => "?").join(", ")})`, [orgId, actorId, ...valuesOf(s)]);
    await log(conn, orgId, actorId, "ADD_SHIFT", `Shift '${s.shift_name}' added (${describe(s)})`);
    return { id: r.insertId };
  });
}

/** Changes every day calculated with this shift, also past ones. For a change from a date, assign another shift instead. */
export async function updateShift(orgId, actorId, id, input) {
  const s = cleanShift(input);
  return transaction(async (conn) => {
    const old = await requireShift(conn, orgId, id);
    await requireFreeName(conn, orgId, s.shift_name, old.id);
    await conn.query(`UPDATE attendance_shifts SET ${COLUMNS.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`, [...valuesOf(s), old.id]);
    await log(conn, orgId, actorId, "UPDATE_SHIFT", `Shift '${old.shift_name}' changed to '${s.shift_name}' (${describe(s)})`);
    return { id: old.id };
  });
}

/** A shift nobody uses can go. If past days were calculated with it, it is only hidden so those days keep their result. */
export async function deleteShift(orgId, actorId, id) {
  const today = ymd(new Date());
  return transaction(async (conn) => {
    const shift = await requireShift(conn, orgId, id);
    const [rows] = await conn.query(
      `SELECT shift_id, department_id, user_id, DATE_FORMAT(effective_from,'%Y-%m-%d') effective_from FROM attendance_shift_assignments WHERE org_id = ? ORDER BY effective_from FOR UPDATE`, [orgId]);
    const groups = Object.values(Object.groupBy(rows, (r) => (r.department_id ? `d${r.department_id}` : `u${r.user_id}`)));
    const inUse = groups.some((g) => activeRow(g, today)?.shift_id === shift.id || g.some((r) => r.effective_from > today && r.shift_id === shift.id));
    if (inUse) throw fail(409, `“${shift.shift_name}” is still in use. Move its departments and employees to another shift first.`);
    const past = rows.some((r) => r.shift_id === shift.id);
    await conn.query(past ? "UPDATE attendance_shifts SET is_active = 0 WHERE id = ?" : "DELETE FROM attendance_shifts WHERE id = ?", [shift.id]);
    await log(conn, orgId, actorId, "DELETE_SHIFT", `Shift '${shift.shift_name}' ${past ? "archived" : "deleted"}`);
    return null;
  });
}

/** Put departments or employees on a shift from a date. shift_id null (employees only): follow the department again. */
export async function assignShift(orgId, actorId, { target, ids, shift_id: shiftId, effective_from: from }) {
  if (!["department", "employee"].includes(target)) throw fail(400, "Choose departments or employees.");
  const targets = idList(ids);
  if (!targets.length) throw fail(400, target === "department" ? "Choose at least one department." : "Choose at least one employee.");
  if (!isDate(from)) throw fail(400, "Choose the date the shift starts from.");
  const follow = shiftId === null;
  if (follow && target === "department") throw fail(400, "Choose a shift for the department.");
  return transaction(async (conn) => {
    const shift = follow ? null : await requireShift(conn, orgId, shiftId);
    const [found] = target === "department"
      ? await conn.query("SELECT id, department_name name FROM org_departments WHERE org_id = ? AND id IN (?)", [orgId, targets])
      : await conn.query("SELECT u.id, u.user_name name FROM apt_org_members m JOIN apt_users u ON u.id = m.user_id WHERE m.org_id = ? AND m.is_active = 1 AND u.id IN (?)", [orgId, targets]);
    if (found.length !== targets.length) throw fail(404, `Some of the chosen ${target}s no longer exist. Refresh the page.`);
    const column = target === "department" ? "department_id" : "user_id";
    await conn.query(
      `INSERT INTO attendance_shift_assignments (org_id, ${column}, shift_id, effective_from, assigned_by) VALUES ?
       ON DUPLICATE KEY UPDATE shift_id = VALUES(shift_id), assigned_by = VALUES(assigned_by)`, [targets.map((t) => [orgId, t, shift?.id ?? null, from, actorId])]);
    await log(conn, orgId, actorId, "ASSIGN_SHIFT", `${found.map((f) => f.name).join(", ")}: ${shift ? `shift '${shift.shift_name}'` : "department shift"} from ${from}`);
    return null;
  });
}

/** Undo one assignment. The one before it applies again. */
export async function removeAssignment(orgId, actorId, id) {
  return transaction(async (conn) => {
    const [[row]] = await conn.query(
      `SELECT a.id, DATE_FORMAT(a.effective_from,'%Y-%m-%d') effective_from, COALESCE(d.department_name, u.user_name) name, s.shift_name FROM attendance_shift_assignments a
       LEFT JOIN org_departments d ON d.id = a.department_id LEFT JOIN apt_users u ON u.id = a.user_id LEFT JOIN attendance_shifts s ON s.id = a.shift_id
       WHERE a.id = ? AND a.org_id = ? FOR UPDATE`, [Number(id) || 0, orgId]);
    if (!row) throw fail(404, "This change was already removed.");
    await conn.query("DELETE FROM attendance_shift_assignments WHERE id = ?", [row.id]);
    await log(conn, orgId, actorId, "UNASSIGN_SHIFT", `${row.name}: '${row.shift_name ?? "department shift"}' from ${row.effective_from} removed`);
    return null;
  });
}
