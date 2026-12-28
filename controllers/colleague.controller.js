/**
 * Colleague directory (read-only), used by the profile popup, the tasks page and the team map.
 * Any active member may read these basics about other active members of the same organization.
 * Private details (phone, employee code, salary, attendance) are deliberately not returned.
 */
import { pool } from "../db/connect.js";
import { workingSql } from "../services/org/activity.js";
import { PERSON_COLUMNS, PERSON_FROM, toPerson } from "../services/org/people.js";
import { loadStructure } from "../services/org/structure.js";

const db = () => pool.promise();

// The person's reporting manager (department manager, else team lead), or the owner for anyone without one.
const REPORTS_TO = `
  SELECT u.id AS user_id, u.user_name, u.user_image
  FROM apt_organizations o
  JOIN apt_users u ON u.id = COALESCE(
    (SELECT l.manager_id FROM org_reporting_lines l WHERE l.user_id = ? AND l.org_id = o.id AND l.is_reporting = 1 ORDER BY l.team_id LIMIT 1), o.owner_id)
  WHERE o.id = ? AND u.id <> ?`;

/** GET /api/employee-portal/colleague?org_id=&colleague_id= */
export const getColleague = async (req, res) => {
  try {
    const colleagueId = Number(req.query.colleague_id);
    if (!Number.isInteger(colleagueId) || colleagueId <= 0) {
      return res.status(400).json({ success: false, message: "colleague_id is required" });
    }
    const [[[person]], [teams], [[reportsTo]]] = await Promise.all([
      db().query(`SELECT ${PERSON_COLUMNS} ${PERSON_FROM} AND u.id = ? LIMIT 1`, [req.org_id, colleagueId]),
      db().query(
        `SELECT DISTINCT t.team_name FROM team_members tm JOIN org_teams t ON t.id = tm.team_id AND t.org_id = tm.org_id
         WHERE tm.user_id = ? AND tm.org_id = ? AND tm.leave_date IS NULL ORDER BY t.team_name`,
        [colleagueId, req.org_id],
      ),
      db().query(REPORTS_TO, [colleagueId, req.org_id, colleagueId]),
    ]);
    if (!person) return res.status(404).json({ success: false, message: "This person is not an active member of your organization." });
    return res.json({ success: true, data: { ...toPerson(person), teams: teams.map((t) => t.team_name), reports_to: reportsTo ?? null } });
  } catch (err) {
    console.error("getColleague:", err);
    return res.status(500).json({ success: false, message: "Failed to load this profile" });
  }
};

/**
 * GET /api/employee-portal/task-assigners?org_id= — everyone who may assign tasks, except the caller.
 * Mirrors employee_feature_checker("task-management", "assign-task-to-employees", "create"):
 * the owner, admin and hr roles, and employees granted that permission.
 */
export const getTaskAssigners = async (req, res) => {
  try {
    const [rows] = await db().query(
      `SELECT ${PERSON_COLUMNS} ${PERSON_FROM} AND ${workingSql("u.id", "om.org_id")} AND u.id <> ? AND (
         o.owner_id = u.id
         OR EXISTS (SELECT 1 FROM apt_user_roles ur JOIN apt_roles r ON r.id = ur.role_id AND r.org_id = ur.org_id
                     WHERE ur.user_id = u.id AND ur.org_id = om.org_id AND LOWER(r.role_name) IN ('admin', 'hr'))
         OR EXISTS (SELECT 1 FROM org_employee_feature_access f
                     JOIN apt_features af ON af.id = f.feature_id AND af.feature_val = 'task-management'
                     JOIN org_employee_sub_features_access s
                       ON s.employee_id = f.employee_id AND s.feature_id = f.feature_id AND s.org_id = f.org_id
                     JOIN apt_sub_features sf ON sf.id = s.sub_feature_id AND sf.sub_feature_path = 'assign-task-to-employees'
                    WHERE f.employee_id = u.id AND f.org_id = om.org_id AND f.access_permission = 1 AND s.access_permission = 1
                      AND FIND_IN_SET('create', REPLACE(REPLACE(LOWER(s.feature_access), ' ', ''), '-', ',')) > 0)
       ) ORDER BY u.user_name`,
      [req.org_id, req.user.user_id],
    );
    return res.json({ success: true, data: rows.map(toPerson) });
  } catch (err) {
    console.error("getTaskAssigners:", err);
    return res.status(500).json({ success: false, message: "Failed to load who can assign tasks" });
  }
};

/** GET /api/employee-portal/team-map?org_id= — every active member, the departments, the teams and who is in them, for the map. */
export const getTeamMap = async (req, res) => {
  try {
    return res.json({ success: true, data: await loadStructure(req.org_id) });
  } catch (err) {
    console.error("getTeamMap:", err);
    return res.status(500).json({ success: false, message: "Failed to load the team map" });
  }
};
