import { workingSql } from "../org/activity.js";
import { isUnpaidLeaveType } from "./leaveBalance.js";

const fail = (status, message) => Object.assign(new Error(message), { status });
const MAX_DAYS = 365;

/** Active people who can get leave, with their balance of this type (null when they have none). The owner takes no leave. */
export async function peopleWithBalance(conn, orgId, leaveTypeId) {
  const [rows] = await conn.query(
    `SELECT u.id, u.user_name AS name, u.user_image AS image, m.emp_code AS code,
            (SELECT GROUP_CONCAT(DISTINCT r.role_name ORDER BY r.role_name SEPARATOR ', ') FROM apt_user_roles ur
              JOIN apt_roles r ON r.id = ur.role_id WHERE ur.user_id = u.id AND ur.org_id = m.org_id) AS role,
            b.total_leaves AS total, b.remaining_leaves AS remaining
     FROM apt_org_members m
     JOIN apt_users u ON u.id = m.user_id
     JOIN apt_organizations o ON o.id = m.org_id
     LEFT JOIN employee_leave_balance b ON b.id = (
       SELECT MIN(x.id) FROM employee_leave_balance x WHERE x.user_id = m.user_id AND x.org_id = m.org_id AND x.leave_type_id = ?)
     WHERE m.org_id = ? AND m.is_active = 1 AND ${workingSql("m.user_id", "m.org_id")} AND m.user_id <> COALESCE(o.owner_id, 0)
     ORDER BY u.user_name, u.id`,
    [leaveTypeId, orgId],
  );
  return rows;
}

/** Checks what the browser sent. Returns clean values or throws with a message the user can act on. */
export function readBulkRequest(body) {
  const leaveTypeId = Number(body?.leave_type_id), days = Number(body?.days);
  const existing = body?.existing ?? "skip";
  if (!Number.isInteger(leaveTypeId) || leaveTypeId < 1) throw fail(400, "Choose a leave type.");
  if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) throw fail(400, `Days must be a whole number from 1 to ${MAX_DAYS}.`);
  if (!["skip", "add"].includes(existing)) throw fail(400, "Choose what to do with people who already have this leave.");
  if (!Array.isArray(body?.employee_ids) || !body.employee_ids.length) throw fail(400, "Choose at least one person.");
  const ids = [...new Set(body.employee_ids.map(Number))];
  if (ids.some((id) => !Number.isInteger(id) || id < 1)) throw fail(400, "One of the chosen people is not valid.");
  return { leaveTypeId, days, existing, ids };
}

/**
 * Gives `days` of one leave type to many people. Runs inside the caller's transaction, so it is all or nothing.
 * People who already have the type are left alone ("skip") or get the days on top ("add").
 */
export async function assignLeaveInBulk(conn, orgId, actorId, { leaveTypeId, days, existing, ids }) {
  // the lock makes a double click wait, so nobody gets the same balance twice
  const [[type]] = await conn.query("SELECT leave_type_name AS name FROM leave_types WHERE id = ? AND org_id = ? FOR UPDATE", [leaveTypeId, orgId]);
  if (!type) throw fail(404, "This leave type was not found.");
  if (await isUnpaidLeaveType(conn, leaveTypeId, orgId)) throw fail(400, "Unpaid leave does not need a balance.");

  const people = new Map((await peopleWithBalance(conn, orgId, leaveTypeId)).map((p) => [p.id, p]));
  if (ids.some((id) => !people.has(id))) throw fail(400, "Some of the chosen people are no longer active. Refresh the page and try again.");
  const fresh = ids.filter((id) => people.get(id).total === null);
  const had = ids.filter((id) => people.get(id).total !== null);
  const topUp = existing === "add" ? had : [];

  if (fresh.length) {
    // join the cycle colleagues are in for this type, if there is one
    const [[cycle]] = await conn.query(
      `SELECT DATE_FORMAT(valid_from, '%Y-%m-%d') AS f, DATE_FORMAT(valid_to, '%Y-%m-%d') AS t FROM employee_leave_balance
       WHERE org_id = ? AND leave_type_id = ? AND valid_from <= CURDATE() AND valid_to >= CURDATE() ORDER BY valid_to DESC LIMIT 1`, [orgId, leaveTypeId]);
    await conn.query(
      "INSERT INTO employee_leave_balance (user_id, org_id, leave_type_id, total_leaves, used_leaves, remaining_leaves, valid_from, valid_to) VALUES ?",
      [fresh.map((id) => [id, orgId, leaveTypeId, days, 0, days, cycle?.f ?? null, cycle?.t ?? null])]);
  }
  if (topUp.length) {
    await conn.query(
      `UPDATE employee_leave_balance b JOIN (SELECT MIN(id) AS id FROM employee_leave_balance WHERE org_id = ? AND leave_type_id = ? AND user_id IN (?) GROUP BY user_id) f ON f.id = b.id
       SET b.total_leaves = b.total_leaves + ?, b.remaining_leaves = b.remaining_leaves + ?`, [orgId, leaveTypeId, topUp, days, days]);
  }

  const changed = [...fresh, ...topUp];
  if (changed.length) {
    // the monthly summary, kept the same way as when one person is given leave
    const now = new Date();
    await conn.query(
      `INSERT INTO leave_balance (user_id, org_id, year, month, total_leaves, used_leaves, remaining_leaves, last_leave_update) VALUES ?
       ON DUPLICATE KEY UPDATE remaining_leaves = total_leaves + VALUES(total_leaves) - used_leaves, total_leaves = total_leaves + VALUES(total_leaves)`,
      [changed.map((id) => [id, orgId, now.getFullYear(), now.getMonth() + 1, days, 0, days, now])]);
    const [[actor]] = await conn.query("SELECT user_name FROM apt_users WHERE id = ?", [actorId]);
    await conn.query(
      "INSERT INTO management_activity_log (org_id, activity_type, activity_overview, performed_by, performed_by_name) VALUES (?, 'BULK_ASSIGN_LEAVE', ?, ?, ?)",
      [orgId, `Gave ${days} day(s) of '${type.name}' to ${changed.length} people (${fresh.length} new, ${topUp.length} added to). User ids: ${changed.join(", ")}`, actorId, actor?.user_name ?? null]);
  }
  return { assigned: fresh.length, added: topUp.length, skipped: had.length - topUp.length };
}
