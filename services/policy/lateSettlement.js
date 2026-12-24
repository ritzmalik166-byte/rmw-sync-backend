/**
 * Month-end rule: every 3 lates in a month become 1 leave. On the last day of the month the employee is told
 * (bell + attendance page + email) and can use casual leave or have the day deducted from salary.
 * No answer by `decide_by`: casual leave is used automatically, and anything it cannot cover comes from salary.
 */
import { pool } from "../../db/connect.js";
import { getPolicy, latePenalty } from "./attendancePolicy.js";
import { loadPolicyDays, ymd } from "./policyDays.js";
import { isRealAddress, mailConfigured, sendMail } from "./mailer.js";

const db = () => pool.promise();
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const plural = (n, w = "day") => `${n} ${w}${n === 1 ? "" : "s"}`;
const fail = (status, message) => Object.assign(new Error(message), { status });
const prettyDate = (s) => new Date(`${s}T00:00:00`).toLocaleDateString("en-IN", { day: "numeric", month: "long", year: "numeric" });
const COLS = `s.id, s.org_id, s.user_id, s.period_year, s.period_month, s.late_count, s.penalty_days, s.status, s.choice, s.leave_type_id,
  s.leave_days_used, s.salary_days, DATE_FORMAT(s.decide_by,'%Y-%m-%d') AS decide_by, DATE_FORMAT(s.decided_at,'%Y-%m-%d %H:%i:%s') AS decided_at, s.emailed_at`;

async function exemptCodes(orgId) {
  const [[row]] = await db().query("SELECT late_exempt_emp_codes c FROM payroll_settings WHERE org_id = ?", [orgId]);
  try { return JSON.parse(row?.c || "[]").map((c) => String(c).trim().toUpperCase()); } catch { return []; }
}

/** user id -> number of late marks in a month (people exempt from the late rule are left out). */
async function monthLates(orgId, policy, year, month, onlyUser = null) {
  const first = ymd(new Date(year, month - 1, 1));
  const last = ymd(new Date(year, month, 0));
  const today = ymd(new Date());
  if (last < policy.effective_from) return new Map();
  const [members] = await db().query(
    `SELECT m.user_id, m.emp_code, e.employee_code, e.device_code FROM apt_org_members m LEFT JOIN essl_employees e ON e.portal_user_id = m.user_id
     WHERE m.org_id = ? AND m.is_active = 1 ${onlyUser ? "AND m.user_id = ?" : ""}`, onlyUser ? [orgId, onlyUser] : [orgId]);
  const exempt = new Set(await exemptCodes(orgId));
  const ids = members.filter((m) => !exempt.has(String(m.emp_code || m.employee_code || m.device_code || "").toUpperCase())).map((m) => m.user_id);
  const days = await loadPolicyDays(orgId, ids, first < policy.effective_from ? policy.effective_from : first, last > today ? today : last, policy);
  return new Map([...days].map(([u, map]) => [u, [...map.values()].filter((d) => d.is_late).length]));
}

const monthFinalized = async (conn, orgId, year, month) => {
  const [[run]] = await conn.query("SELECT status FROM payroll_runs WHERE org_id = ? AND period_year = ? AND period_month = ?", [orgId, year, month]);
  return run?.status === "finalized";
};

async function leaveLeft(conn, orgId, userId, leaveTypeId, lock = false) {
  const [[row]] = await conn.query(
    `SELECT id, remaining_leaves r FROM employee_leave_balance WHERE org_id = ? AND user_id = ? AND leave_type_id = ? ORDER BY id LIMIT 1 ${lock ? "FOR UPDATE" : ""}`, [orgId, userId, leaveTypeId]);
  return { id: row?.id ?? null, left: Math.max(0, Number(row?.r ?? 0)) };
}

async function notify(conn, orgId, userId, { type, key, title, body }) {
  await conn.query(
    `INSERT INTO portal_notifications (org_id, user_id, type, title, body, dedupe_key) VALUES (?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE read_at = IF(body = VALUES(body), read_at, NULL), title = VALUES(title), body = VALUES(body), type = VALUES(type)`,
    [orgId, userId, type, title, body, key]);
}

const alertText = (s, left) => {
  const cover = Math.min(left, s.penalty_days);
  const month = `${MONTHS[s.period_month - 1]} ${s.period_year}`;
  const head = `You have ${plural(s.late_count, "late")} in ${month}, which count as ${plural(s.penalty_days)} of leave.`;
  return left > 0
    ? `${head} Choose by ${prettyDate(s.decide_by)}: use your casual leave (${plural(left)} left), or have ${plural(s.penalty_days)} deducted from your salary. If you do not choose, ${plural(cover)} of casual leave will be used automatically.`
    : `${head} You have no casual leave left, so ${plural(s.penalty_days)} will be deducted from your salary.`;
};

/** Create or refresh the pending settlements of a month. Safe to run again: it only follows corrections. */
export async function createSettlements(orgId, year, month) {
  const policy = await getPolicy(orgId);
  const stats = { created: 0, updated: 0, cancelled: 0, refunded: 0 };
  if (!policy || (await monthFinalized(db(), orgId, year, month))) return stats;
  const lates = await monthLates(orgId, policy, year, month);
  const decideBy = ymd(new Date(year, month, policy.decision_days));
  const [rows] = await db().query(`SELECT ${COLS} FROM late_settlements s WHERE s.org_id = ? AND s.period_year = ? AND s.period_month = ?`, [orgId, year, month]);
  const existing = new Map(rows.map((r) => [r.user_id, r]));
  const key = `late:${year}-${month}`;

  for (const [userId, count] of lates) {
    const penalty = latePenalty(policy, count);
    const old = existing.get(userId);
    if (!old && penalty <= 0) continue;
    const conn = await db().getConnection();
    try {
      await conn.beginTransaction();
      if (old?.status === "settled") {
        // a correction approved after the decision can lower the count: give back leave that is no longer owed
        const back = Math.max(0, old.leave_days_used - penalty);
        if (back > 0) {
          await conn.query("UPDATE employee_leave_balance SET used_leaves = GREATEST(0, used_leaves - ?), remaining_leaves = remaining_leaves + ? WHERE org_id = ? AND user_id = ? AND leave_type_id = ?", [back, back, orgId, userId, old.leave_type_id]);
          await conn.query("UPDATE late_settlements SET leave_days_used = leave_days_used - ?, salary_days = 0, late_count = ?, penalty_days = ? WHERE id = ?", [back, count, penalty, old.id]);
          stats.refunded += 1;
        }
      } else if (penalty <= 0) {
        if (old.status !== "cancelled") {
          await conn.query("UPDATE late_settlements SET status = 'cancelled', late_count = ?, penalty_days = 0 WHERE id = ?", [count, old.id]);
          await conn.query("DELETE FROM portal_notifications WHERE org_id = ? AND user_id = ? AND dedupe_key = ?", [orgId, userId, key]);
          stats.cancelled += 1;
        }
      } else if (!old || old.status === "cancelled" || old.late_count !== count || old.penalty_days !== penalty) {
        await conn.query(
          `INSERT INTO late_settlements (org_id, user_id, period_year, period_month, late_count, penalty_days, leave_type_id, decide_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE late_count = VALUES(late_count), penalty_days = VALUES(penalty_days), status = 'pending'`,
          [orgId, userId, year, month, count, penalty, policy.leave_type_id, decideBy]);
        const { left } = await leaveLeft(conn, orgId, userId, policy.leave_type_id);
        await notify(conn, orgId, userId, {
          type: "late_settlement", key, title: `${plural(penalty)} of leave from late marks`,
          body: alertText({ late_count: count, penalty_days: penalty, period_year: year, period_month: month, decide_by: old?.decide_by ?? decideBy }, left),
        });
        stats[old ? "updated" : "created"] += 1;
      }
      await conn.commit();
    } catch (err) {
      await conn.rollback();
      console.error(`[month-end] user ${userId}:`, err.message);
    } finally {
      conn.release();
    }
  }
  return stats;
}

/** Email every pending settlement that has not been emailed yet. Does nothing until SMTP is configured. */
export async function emailPendingSettlements(orgId) {
  if (!mailConfigured()) return { sent: 0, skipped: "SMTP not configured" };
  const [rows] = await db().query(
    `SELECT ${COLS}, u.user_name, u.user_email, o.org_name FROM late_settlements s JOIN apt_users u ON u.id = s.user_id JOIN apt_organizations o ON o.id = s.org_id
     WHERE s.org_id = ? AND s.status = 'pending' AND s.emailed_at IS NULL`, [orgId]);
  let sent = 0, noAddress = 0;
  for (const s of rows) {
    if (!isRealAddress(s.user_email)) { noAddress += 1; continue; }
    try {
      const { left } = await leaveLeft(db(), orgId, s.user_id, s.leave_type_id);
      const link = process.env.PORTAL_URL ? `\n\nChoose here: ${process.env.PORTAL_URL.replace(/\/$/, "")}/user-dashboard/${orgId}/attendance-history` : "\n\nOpen Attendance History in the portal to choose.";
      await sendMail({ to: s.user_email, subject: `Late marks in ${MONTHS[s.period_month - 1]} ${s.period_year}: ${plural(s.penalty_days)} of leave`, text: `Hello ${s.user_name},\n\n${alertText(s, left)}${left > 0 ? link : ""}\n\n${s.org_name}` });
      await db().query("UPDATE late_settlements SET emailed_at = NOW() WHERE id = ?", [s.id]);
      sent += 1;
    } catch (err) {
      console.error(`[month-end] email for settlement ${s.id} failed:`, err.message);
    }
  }
  return { sent, noAddress };
}

/** Close one settlement. choice: "leave" | "salary" (the employee) or "auto" (nobody answered). */
export async function settle(orgId, id, choice, userId = null) {
  if (!["leave", "salary", "auto"].includes(choice)) throw fail(400, "Choose casual leave or salary deduction");
  const policy = await getPolicy(orgId);
  const conn = await db().getConnection();
  let s;
  try {
    const [[found]] = await conn.query(`SELECT ${COLS} FROM late_settlements s WHERE s.id = ? AND s.org_id = ? ${userId ? "AND s.user_id = ?" : ""}`, userId ? [id, orgId, userId] : [id, orgId]);
    if (!found || !policy) throw fail(404, "Request not found");
    const count = (await monthLates(orgId, policy, found.period_year, found.period_month, found.user_id)).get(found.user_id) ?? 0;
    await conn.beginTransaction();
    [[s]] = await conn.query(`SELECT ${COLS} FROM late_settlements s WHERE s.id = ? FOR UPDATE`, [id]);
    if (s.status !== "pending") throw fail(409, "This has already been settled");
    if (await monthFinalized(conn, orgId, s.period_year, s.period_month)) throw fail(409, "This month's payroll is already final");
    const penalty = latePenalty(policy, count);
    const { id: balanceId, left } = await leaveLeft(conn, orgId, s.user_id, s.leave_type_id, true);
    if (choice === "leave" && left <= 0 && penalty > 0) throw fail(400, "You have no casual leave left");
    const leaveDays = choice === "salary" ? 0 : Math.min(left, penalty);
    if (leaveDays > 0) await conn.query("UPDATE employee_leave_balance SET used_leaves = used_leaves + ?, remaining_leaves = remaining_leaves - ? WHERE id = ?", [leaveDays, leaveDays, balanceId]);
    s = { ...s, late_count: count, penalty_days: penalty, leave_days_used: leaveDays, salary_days: penalty - leaveDays, choice, status: penalty > 0 ? "settled" : "cancelled" };
    await conn.query("UPDATE late_settlements SET status = ?, choice = ?, late_count = ?, penalty_days = ?, leave_days_used = ?, salary_days = ?, decided_at = NOW() WHERE id = ?",
      [s.status, choice, count, penalty, leaveDays, s.salary_days, id]);
    const parts = [leaveDays ? `${plural(leaveDays)} of casual leave used` : "", s.salary_days ? `${plural(s.salary_days)} deducted from salary` : ""].filter(Boolean).join(" and ");
    await notify(conn, orgId, s.user_id, {
      type: "late_settled", key: `late:${s.period_year}-${s.period_month}`, title: "Late marks settled",
      body: penalty > 0 ? `${MONTHS[s.period_month - 1]} ${s.period_year}: ${parts}${choice === "auto" ? " automatically, because no choice was made in time" : ""}.` : "Your late marks were corrected, so nothing is deducted.",
    });
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
  return s;
}

/** Settle everything whose time is over (or, with a month, everything still open in it, before payroll is finalized). */
export async function autoSettle(orgId, month = null) {
  const [rows] = month
    ? await db().query("SELECT id FROM late_settlements WHERE org_id = ? AND status = 'pending' AND period_year = ? AND period_month = ?", [orgId, month.year, month.month])
    : await db().query("SELECT id FROM late_settlements WHERE org_id = ? AND status = 'pending' AND decide_by < CURDATE()", [orgId]);
  const settled = [];
  for (const { id } of rows) {
    try { settled.push(await settle(orgId, id, "auto")); } catch (err) { console.error(`[month-end] settlement ${id}:`, err.message); if (month) throw err; }
  }
  return settled;
}

/** What the attendance page shows: the open decision, if any, and the latest result. */
export async function getSettlements(orgId, userId) {
  const [rows] = await db().query(`SELECT ${COLS} FROM late_settlements s WHERE s.org_id = ? AND s.user_id = ? AND s.status <> 'cancelled' ORDER BY s.period_year DESC, s.period_month DESC LIMIT 12`, [orgId, userId]);
  const policy = await getPolicy(orgId);
  const { left } = policy ? await leaveLeft(db(), orgId, userId, policy.leave_type_id) : { left: 0 };
  return { leave_left: left, settlements: rows.map(({ emailed_at: _e, ...r }) => r) };
}

/** Leave days that cover a month's late penalty on the payslip. An open decision counts as its default (use leave). */
export async function lateDaysCoveredByLeave(orgId, userId, year, month, penalty) {
  const [[s]] = await db().query(`SELECT ${COLS} FROM late_settlements s WHERE s.org_id = ? AND s.user_id = ? AND s.period_year = ? AND s.period_month = ?`, [orgId, userId, year, month]);
  if (!s || penalty <= 0 || s.status === "cancelled") return 0;
  return Math.min(penalty, s.status === "settled" ? s.leave_days_used : (await leaveLeft(db(), orgId, userId, s.leave_type_id)).left);
}

/** Start the next 6-month cycle for balances and tickets that have run out (nothing is carried forward).
 *  A balance waits while a month-end choice is open, so last month's lates never eat into the new cycle. */
export async function renewCycles(orgId) {
  const policy = await getPolicy(orgId);
  if (!policy) return;
  for (let i = 0; i < 12; i++) {
    const [a] = await db().query(
      `UPDATE employee_leave_balance b SET total_leaves = ?, used_leaves = 0, remaining_leaves = ?, valid_from = DATE_ADD(valid_to, INTERVAL 1 DAY),
         valid_to = LAST_DAY(DATE_ADD(valid_from, INTERVAL ? MONTH)) WHERE org_id = ? AND leave_type_id = ? AND valid_to < CURDATE()
         AND NOT EXISTS (SELECT 1 FROM late_settlements s WHERE s.org_id = b.org_id AND s.user_id = b.user_id AND s.status = 'pending')`,
      [policy.leaves_per_cycle, policy.leaves_per_cycle, policy.cycle_months - 1, orgId, policy.leave_type_id]);
    const [b] = await db().query(
      `UPDATE regularization_balance SET balance = ?, used = 0, valid_from = DATE_ADD(valid_to, INTERVAL 1 DAY),
         valid_to = LAST_DAY(DATE_ADD(valid_from, INTERVAL ? MONTH)) WHERE org_id = ? AND valid_to < CURDATE()`, [policy.tickets_per_cycle, policy.cycle_months - 1, orgId]);
    if (!a.affectedRows && !b.affectedRows) break;
  }
  // people who joined after the cycle started get their tickets for the rest of it
  await db().query(
    `INSERT IGNORE INTO regularization_balance (user_id, org_id, balance, used, assigned_by, valid_from, valid_to)
     SELECT m.user_id, m.org_id, ?, 0, o.owner_id, c.f, c.t FROM apt_org_members m JOIN apt_organizations o ON o.id = m.org_id
     JOIN (SELECT MAX(valid_from) f, MAX(valid_to) t FROM regularization_balance WHERE org_id = ?) c
     WHERE m.org_id = ? AND m.is_active = 1 AND c.t IS NOT NULL`, [policy.tickets_per_cycle, orgId, orgId]);
}
