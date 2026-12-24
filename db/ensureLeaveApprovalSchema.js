import { pool } from "./connect.js";

/**
 * Leave approval columns. Safe to run on every start (only adds what is missing).
 *   leave_reviewer.query_status    gains 'forwarded' (passed up to HR / admin with a remark)
 *   leave_reviewer.reviewed_at     when this reviewer acted
 *   employee_leave.balance_days    days taken from the balance on approval, given back if a higher level rejects
 *   employee_leave.balance_period  'YYYY-MM' of the monthly cap that was charged, when there is one
 */
export async function ensureLeaveApprovalSchema() {
  const db = pool.promise();
  const [cols] = await db.query(
    `SELECT TABLE_NAME t, COLUMN_NAME c, COLUMN_TYPE type FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name IN ('leave_reviewer', 'employee_leave')`);
  const type = Object.fromEntries(cols.map((c) => [`${c.t}.${c.c}`, String(c.type).toLowerCase()]));
  const reviewer = [], leave = [];
  if (!type["leave_reviewer.query_status"]?.includes("'forwarded'")) reviewer.push("MODIFY query_status ENUM('pending','approved','rejected','forwarded') DEFAULT 'pending'");
  if (!type["leave_reviewer.reviewed_at"]) reviewer.push("ADD COLUMN reviewed_at DATETIME NULL AFTER review_comment");
  if (!type["employee_leave.balance_days"]) leave.push("ADD COLUMN balance_days DECIMAL(4,1) NULL AFTER leave_status");
  if (!type["employee_leave.balance_period"]) leave.push("ADD COLUMN balance_period CHAR(7) NULL AFTER balance_days");
  if (reviewer.length) await db.query(`ALTER TABLE leave_reviewer ${reviewer.join(", ")}`);
  if (leave.length) await db.query(`ALTER TABLE employee_leave ${leave.join(", ")}`);
}
