import { pool } from "../db/connect.js";
import { hasFeatureGrant } from "../helper/feature_grant.js";

/**
 * Decides whose data an /api/employee-portal request reads (sets req.subject_user_id).
 *
 * - Default: the signed-in user (self-service, unchanged behaviour).
 * - `?user_id=<id>` for someone else: allowed only for the org owner or an
 *   admin / hr role in that org or someone given "manage-attendances", and only for a member of the same org.
 *   Used by the management "single employee attendance" page.
 */
const portal_subject_resolver = async (req, res, next) => {
  try {
    const self = Number(req.user?.user_id);
    const requested = Number(req.query.user_id);
    if (!requested || requested === self) {
      req.subject_user_id = self;
      return next();
    }

    const orgId = req.org_id;
    const db = pool.promise();
    const [[owner], [role], [member]] = await Promise.all([
      db.query(`SELECT id FROM apt_organizations WHERE id = ? AND owner_id = ? LIMIT 1`, [orgId, self]),
      db.query(
        `SELECT r.id FROM apt_user_roles ur
         INNER JOIN apt_roles r ON r.id = ur.role_id AND r.org_id = ur.org_id
         WHERE ur.user_id = ? AND ur.org_id = ? AND LOWER(r.role_name) IN ('admin', 'hr') LIMIT 1`,
        [self, orgId],
      ),
      db.query(`SELECT user_id FROM apt_org_members WHERE user_id = ? AND org_id = ? LIMIT 1`, [requested, orgId]),
    ]);

    if (!owner.length && !role.length && !(await hasFeatureGrant(orgId, self, "manage-attendances"))) {
      return res.status(403).json({ success: false, message: "Only HR or admins can view another employee's attendance." });
    }
    if (!member.length) {
      return res.status(404).json({ success: false, message: "Employee is not a member of this organization." });
    }
    req.subject_user_id = requested;
    return next();
  } catch (err) {
    console.error("portal_subject_resolver:", err);
    return res.status(500).json({ success: false, message: "Could not resolve employee." });
  }
};

export default portal_subject_resolver;
