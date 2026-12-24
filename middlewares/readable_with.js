import { pool } from "../db/connect.js";

/**
 * A list that another feature's page needs too, e.g. the people list on Assign task. Whoever has that feature may read
 * this one list; everybody else goes through the usual check. Only for routes that read.
 * @param feature "feature_val/sub_feature_path"
 */
export default function readable_with(feature, check) {
  const [parent, sub] = feature.split("/");
  return async (req, res, next) => {
    try {
      const [rows] = await pool.promise().query(
        `SELECT 1 FROM org_employee_feature_access ef
         JOIN apt_features f ON f.id = ef.feature_id AND f.feature_val = ?
         JOIN org_employee_sub_features_access es ON es.employee_id = ef.employee_id AND es.org_id = ef.org_id AND es.feature_id = ef.feature_id AND es.access_permission = 1
         JOIN apt_sub_features sf ON sf.id = es.sub_feature_id AND sf.sub_feature_path = ?
         WHERE ef.employee_id = ? AND ef.org_id = ? AND ef.access_permission = 1 LIMIT 1`,
        [parent, sub, req.user.user_id, req.org_id],
      );
      if (rows.length) return next();
    } catch (err) {
      console.error("[readable_with]", err.message); // the usual check decides
    }
    return check(req, res, next);
  };
}
