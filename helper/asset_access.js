/**
 * Who may manage an employee's assets: HR, admins, the owner and anyone given "employee-assets-management" for everyone in the organization,
 * a department manager for their department, and a team lead for the current members of their own teams. Nobody else, and a lead never for themselves.
 * Roles are read from the database, not from the login token, so a removed role stops working at once.
 */
import { pool } from "../db/connect.js";
import { hasFeatureGrant } from "./feature_grant.js";

export const ASSET_ACCESS_DENIED = "Only HR, an admin or the employee's own manager can do this";

export async function canManageAssetsOf(orgId, actorId, employeeIds, conn = pool.promise()) {
  const org = Number(orgId), actor = Number(actorId);
  const ids = [...new Set(employeeIds.map(Number))];
  if (!ids.length || [org, actor, ...ids].some((n) => !Number.isInteger(n) || n < 1)) return false;

  const [[who]] = await conn.query(
    `SELECT (SELECT COUNT(*) FROM apt_org_members WHERE user_id = ? AND org_id = ? AND is_active = 1) AS active,
            (SELECT COUNT(*) FROM apt_organizations WHERE id = ? AND owner_id = ?)
          + (SELECT COUNT(*) FROM apt_user_roles ur JOIN apt_roles r ON r.id = ur.role_id AND r.org_id = ur.org_id
              WHERE ur.user_id = ? AND ur.org_id = ? AND LOWER(r.role_name) IN ('admin','hr')) AS management`,
    [actor, org, org, actor, actor, org]);
  if (!who.active) return false;
  if (who.management || await hasFeatureGrant(org, actor, "employee-assets-management", "update", conn) || await hasFeatureGrant(org, actor, "manage-assets", "update", conn)) return true;
  if (ids.includes(actor)) return false;

  const [team] = await conn.query(
    "SELECT DISTINCT user_id FROM org_reporting_lines WHERE manager_id = ? AND org_id = ? AND user_id IN (?)",
    [actor, org, ids]);
  return team.length === ids.length;
}

/** The Asset Management page: the owner, admins and everyone given "Asset Management" in Feature Access. */
export async function isAssetManager(orgId, userId, conn = pool.promise()) {
  const [[who]] = await conn.query(
    `SELECT (SELECT COUNT(*) FROM apt_organizations WHERE id = ? AND owner_id = ?)
          + (SELECT COUNT(*) FROM apt_user_roles ur JOIN apt_roles r ON r.id = ur.role_id AND r.org_id = ur.org_id
              WHERE ur.user_id = ? AND ur.org_id = ? AND LOWER(r.role_name) = 'admin') AS admin`, [orgId, userId, userId, orgId]);
  return who.admin > 0 || hasFeatureGrant(orgId, userId, "manage-assets", "update", conn);
}

/** People given Asset Management by name; they receive every ticket. */
export async function listAssetManagers(conn, orgId) {
  const [rows] = await conn.query(
    `SELECT DISTINCT a.employee_id AS id FROM org_employee_sub_features_access a
       JOIN apt_sub_features s ON s.id = a.sub_feature_id AND s.sub_feature_path = 'manage-assets'
       JOIN org_employee_feature_access f ON f.employee_id = a.employee_id AND f.org_id = a.org_id AND f.feature_id = a.feature_id AND f.access_permission = 1
       JOIN apt_org_members m ON m.user_id = a.employee_id AND m.org_id = a.org_id AND m.is_active = 1
       JOIN apt_organizations o ON o.id = a.org_id AND o.owner_id <> a.employee_id
      WHERE a.org_id = ? AND a.access_permission = 1 AND CONCAT('-', a.feature_access, '-') LIKE '%-update-%'`, [orgId]);
  return rows.map((r) => r.id);
}

export async function must_be_asset_manager(req, res, next) {
  try {
    if (!(await isAssetManager(req.org_id, Number(req.user?.user_id)))) return res.status(403).json({ success: false, message: "You do not have access to Asset Management" });
    return next();
  } catch (error) {
    console.error("must_be_asset_manager:", error);
    return res.status(500).json({ success: false, message: "Internal server error" });
  }
}

const refuse = (res) => res.status(403).json({ success: false, message: ASSET_ACCESS_DENIED });

/** Route guard for the exit links that name the employee in the JSON body. */
export async function must_manage_body_employee(req, res, next) {
  try {
    if (!(await canManageAssetsOf(req.org_id, req.user?.user_id, [req.body?.employee_id]))) return refuse(res);
    return next();
  } catch (error) {
    console.error("must_manage_body_employee:", error);
    return res.status(500).json({ success: false, message: "Internal server error" });
  }
}

/** Route guard for changing an exit handover: HR, admins, the employee's manager, or the person it was assigned to. */
export async function must_manage_handover_query(req, res, next) {
  try {
    const me = Number(req.user?.user_id);
    const [[row]] = await pool.promise().query(
      "SELECT employee_id, manager_id FROM handover_query WHERE id = ? AND org_id = ?", [req.params.id, req.org_id]);
    if (!row) return res.status(404).json({ success: false, message: "Handover query not found" });
    const assigned = Number(row.manager_id) === me && Number(row.employee_id) !== me;
    if (!assigned && !(await canManageAssetsOf(req.org_id, me, [row.employee_id]))) return refuse(res);
    return next();
  } catch (error) {
    console.error("must_manage_handover_query:", error);
    return res.status(500).json({ success: false, message: "Internal server error" });
  }
}

/** Route guard for `asset-handover-status`: the controller checks the receiver, this stops the holder doing it alone. */
export async function must_not_be_asset_holder(req, res, next) {
  try {
    const [[row]] = await pool.promise().query(
      "SELECT employee_id FROM employee_assets WHERE id = ? AND org_id = ?", [req.params.asset_id, req.org_id]);
    if (row && Number(row.employee_id) === Number(req.user?.user_id)
      && !(await canManageAssetsOf(req.org_id, req.user.user_id, [row.employee_id]))) return refuse(res);
    return next();
  } catch (error) {
    console.error("must_not_be_asset_holder:", error);
    return res.status(500).json({ success: false, message: "Internal server error" });
  }
}
