import { REVIEWERS_FOR, applicantKind } from "./approvalRules.js";

export async function getRoleNames(conn, userId, orgId) {
  const [rows] = await conn.query("SELECT LOWER(r.role_name) AS name FROM apt_user_roles ur JOIN apt_roles r ON r.id = ur.role_id WHERE ur.user_id = ? AND ur.org_id = ?", [userId, orgId]);
  return rows.map((r) => r.name);
}

/** Is this person a manager when they apply? A team lead inside a department reports to its manager like everyone else there. */
export const managesSql = (user, org) => `(EXISTS (SELECT 1 FROM org_departments d WHERE d.org_id = ${org} AND d.manager_id = ${user})
  OR (EXISTS (SELECT 1 FROM org_teams t WHERE t.org_id = ${org} AND t.admin_id = ${user})
      AND NOT EXISTS (SELECT 1 FROM org_reporting_lines l WHERE l.org_id = ${org} AND l.user_id = ${user} AND l.kind = 'department_manager')))`;

const isHrDepartment = "LOWER(d.department_name) REGEXP '(^|[^a-z])hr([^a-z]|$)|human resource'";
/** This person's place in the HR department: 'manager', 'member', or null when they are not in it. */
export const hrPlaceSql = (user, org) => `(CASE
  WHEN EXISTS (SELECT 1 FROM org_departments d WHERE d.org_id = ${org} AND d.manager_id = ${user} AND ${isHrDepartment}) THEN 'manager'
  WHEN EXISTS (SELECT 1 FROM org_department_members dm JOIN org_departments d ON d.id = dm.department_id WHERE dm.org_id = ${org} AND dm.user_id = ${user} AND ${isHrDepartment}) THEN 'member' END)`;

export async function getApplicantKind(conn, userId, orgId) {
  const [[{ manages, hr_place }]] = await conn.query(`SELECT ${managesSql("m.user_id", "m.org_id")} AS manages, ${hrPlaceSql("m.user_id", "m.org_id")} AS hr_place FROM (SELECT ? AS user_id, ? AS org_id) m`, [userId, orgId]);
  return applicantKind(await getRoleNames(conn, userId, orgId), Boolean(manages), hr_place);
}

/** Active members holding a role ('hr' or 'admin'), shaped as approver options. */
export async function getRoleHolders(conn, orgId, role) {
  const [rows] = await conn.query(
    `SELECT u.id AS reviewer_id, u.user_name AS reviewer_name, u.user_email AS reviewer_email, MAX(m.emp_code) AS reviewer_emp_code, MIN(r.id) AS approval_role_id
     FROM apt_user_roles ur JOIN apt_roles r ON r.id = ur.role_id AND LOWER(r.role_name) = ? JOIN apt_users u ON u.id = ur.user_id
     JOIN apt_org_members m ON m.user_id = u.id AND m.org_id = ur.org_id AND m.is_active = 1
     WHERE ur.org_id = ? GROUP BY u.id, u.user_name, u.user_email ORDER BY u.user_name`, [role, orgId]);
  return rows.map((r) => ({ ...r, approval_role: role, team_id: null, team_name: null }));
}

async function getReportingManagers(conn, userId, orgId, teamId) {
  const [rows] = await conn.query(
    `SELECT u.id AS reviewer_id, u.user_name AS reviewer_name, u.user_email AS reviewer_email, MAX(m.emp_code) AS reviewer_emp_code, MIN(ur.role_id) AS approval_role_id,
            MIN(l.team_id) AS team_id, MIN(l.unit_name) AS team_name
     FROM org_reporting_lines l JOIN apt_users u ON u.id = l.manager_id
     JOIN apt_org_members m ON m.user_id = u.id AND m.org_id = l.org_id AND m.is_active = 1
     JOIN apt_user_roles ur ON ur.user_id = u.id AND ur.org_id = l.org_id
     WHERE l.user_id = ? AND l.org_id = ? AND l.is_reporting = 1 ${teamId ? "AND (l.team_id = ? OR l.team_id IS NULL)" : ""}
     GROUP BY u.id, u.user_name, u.user_email`, teamId ? [userId, orgId, teamId] : [userId, orgId]);
  return rows.map((r) => ({ ...r, approval_role: "reporting_manager" }));
}

/** The active manager(s) of the HR department, who decide for HR staff. */
async function getHrManagers(conn, orgId) {
  const [rows] = await conn.query(
    `SELECT u.id AS reviewer_id, u.user_name AS reviewer_name, u.user_email AS reviewer_email, MAX(m.emp_code) AS reviewer_emp_code, MIN(ur.role_id) AS approval_role_id, MIN(d.department_name) AS team_name
     FROM org_departments d JOIN apt_users u ON u.id = d.manager_id
     JOIN apt_org_members m ON m.user_id = u.id AND m.org_id = d.org_id AND m.is_active = 1
     JOIN apt_user_roles ur ON ur.user_id = u.id AND ur.org_id = d.org_id
     WHERE d.org_id = ? AND ${isHrDepartment} GROUP BY u.id, u.user_name, u.user_email`, [orgId]);
  return rows.map((r) => ({ ...r, approval_role: "reporting_manager", team_id: null }));
}

/** Everyone this person may send a leave or regularization request to. */
export async function getReviewerOptions(conn, userId, orgId, teamId = null) {
  const kind = await getApplicantKind(conn, userId, orgId);
  if (kind === "hr") {
    const managers = await getHrManagers(conn, orgId);
    return managers.length ? managers : getRoleHolders(conn, orgId, "admin"); // no HR manager yet, so the admin decides
  }
  const lists = [];
  for (const role of REVIEWERS_FOR[kind]) lists.push(role === "reporting_manager" ? await getReportingManagers(conn, userId, orgId, teamId) : await getRoleHolders(conn, orgId, role));
  return lists.flat().filter((p) => Number(p.reviewer_id) !== Number(userId));
}

/** Matches the approvers a request names against the ones allowed, so nobody can name a friend as their manager. */
export async function pickReviewers(conn, userId, orgId, wanted) {
  const options = await getReviewerOptions(conn, userId, orgId);
  return wanted.map((w) => options.find((o) => Number(o.reviewer_id) === Number(w?.reviewer_id) && o.approval_role === w?.approval_role) ?? null);
}
