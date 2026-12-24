import { pool } from "../db/connect.js";

/** Whether this person was given a sub-feature in Feature Access (e.g. "manage-attendances"), whatever their role is called. */
export async function hasFeatureGrant(orgId, userId, subFeaturePath, permission = "read", conn = pool.promise()) {
  const [[row]] = await conn.query(
    `SELECT COUNT(*) AS n FROM org_employee_sub_features_access a
       JOIN apt_sub_features s ON s.id = a.sub_feature_id
       JOIN org_employee_feature_access f ON f.employee_id = a.employee_id AND f.org_id = a.org_id AND f.feature_id = a.feature_id
       JOIN apt_org_members om ON om.user_id = a.employee_id AND om.org_id = a.org_id AND om.is_active = 1
      WHERE a.employee_id = ? AND a.org_id = ? AND a.access_permission = 1 AND f.access_permission = 1
        AND s.sub_feature_path = ? AND CONCAT('-', a.feature_access, '-') LIKE CONCAT('%-', ?, '-%')`,
    [userId, orgId, subFeaturePath, permission]);
  return row.n > 0;
}
