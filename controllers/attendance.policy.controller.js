import { pool } from "../db/connect.js";
import { getSettlements, settle } from "../services/policy/lateSettlement.js";
import { getOrComputePayslip, isMonthComplete } from "../services/payroll/payrollService.js";

const db = () => pool.promise();
const handle = (name, fn) => async (req, res) => {
  try {
    return res.json({ success: true, data: await fn(req) });
  } catch (err) {
    if (!err.status) console.error(`${name}:`, err);
    return res.status(err.status || 500).json({ success: false, message: err.status ? err.message : "Something went wrong. Please try again." });
  }
};

/** GET /api/employee-portal/notifications: always the signed-in user's own */
export const getNotifications = handle("getNotifications", async (req) => {
  const [rows] = await db().query(
    `SELECT id, type, title, body, read_at IS NOT NULL AS is_read, DATE_FORMAT(created_at,'%Y-%m-%d %H:%i:%s') AS created_at
     FROM portal_notifications WHERE org_id = ? AND user_id = ? ORDER BY id DESC LIMIT 20`, [req.org_id, req.user.user_id]);
  return rows;
});

/** POST /api/attendance-policy/notifications/read */
export const readNotifications = handle("readNotifications", async (req) => {
  await db().query("UPDATE portal_notifications SET read_at = NOW() WHERE org_id = ? AND user_id = ? AND read_at IS NULL", [req.org_id, req.user.user_id]);
  return null;
});

/** GET /api/employee-portal/late-settlements: own, or a colleague's for HR / admin */
export const getLateSettlements = handle("getLateSettlements", (req) => getSettlements(req.org_id, req.subject_user_id));

/** POST /api/attendance-policy/late-settlements/:id/choice { choice: "leave" | "salary" }: only the employee concerned */
export const chooseLateSettlement = handle("chooseLateSettlement", async (req) => {
  const choice = req.body?.choice;
  if (choice !== "leave" && choice !== "salary") throw Object.assign(new Error("Choose casual leave or salary deduction"), { status: 400 });
  const s = await settle(req.org_id, Number(req.params.id), choice, req.user.user_id);
  if (isMonthComplete(s.period_year, s.period_month)) {
    await getOrComputePayslip(req.org_id, s.user_id, s.period_year, s.period_month).catch((e) => console.error("chooseLateSettlement payslip:", e.message));
  }
  return getSettlements(req.org_id, req.user.user_id);
});
