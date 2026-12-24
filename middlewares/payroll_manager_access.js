import { pool } from "../db/connect.js";
import employee_feature_checker from "./employee_feature_checker.js";

/**
 * Payroll management access: the org owner, or an admin / hr role in the org. Being a manager is not enough.
 * Anyone else needs the "payroll-management → manage-salary" feature with the given permission.
 */
const PAYROLL_ROLES = ["admin", "hr"];

const payroll_manager_access = (permission = "read") => {
  const fallback = employee_feature_checker("payroll-management", "manage-salary", permission);
  return async (req, res, next) => {
    try {
      const userId = Number(req.user?.user_id);
      const orgId = req.org_id;
      const db = pool.promise();
      const [[owner], [role]] = await Promise.all([
        db.query("SELECT id FROM apt_organizations WHERE id = ? AND owner_id = ? LIMIT 1", [orgId, userId]),
        db.query(
          `SELECT LOWER(r.role_name) AS role_name FROM apt_user_roles ur
           JOIN apt_roles r ON r.id = ur.role_id AND r.org_id = ur.org_id
           WHERE ur.user_id = ? AND ur.org_id = ? AND LOWER(r.role_name) IN (${PAYROLL_ROLES.map(() => "?").join(",")}) LIMIT 1`,
          [userId, orgId, ...PAYROLL_ROLES],
        ),
      ]);
      if (owner.length || role.length) {
        req.payroll_role = owner.length ? "owner" : role[0].role_name;
        return next();
      }
      return fallback(req, res, next);
    } catch (err) {
      console.error("payroll_manager_access:", err);
      return res.status(500).json({ success: false, message: "Could not check payroll access" });
    }
  };
};

export default payroll_manager_access;
