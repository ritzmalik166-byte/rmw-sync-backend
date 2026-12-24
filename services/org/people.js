/** Basics about active members. Private details (phone, employee code, salary, attendance) are deliberately left out. */

// One row per person, even when they hold several roles, teams or eSSL records.
export const PERSON_COLUMNS = `
  u.id AS user_id, u.user_name, u.user_email, u.user_image, (o.owner_id = u.id) AS is_owner,
  (SELECT GROUP_CONCAT(DISTINCT r.role_name ORDER BY r.role_name SEPARATOR ', ')
     FROM apt_user_roles ur JOIN apt_roles r ON r.id = ur.role_id AND r.org_id = ur.org_id
    WHERE ur.user_id = u.id AND ur.org_id = om.org_id) AS role_name,
  COALESCE(
    (SELECT d.designation_name FROM apt_user_designations ud JOIN apt_designations d ON d.id = ud.designation_id
      WHERE ud.user_id = u.id AND ud.org_id = om.org_id),
    (SELECT e.designation FROM essl_employees e
      WHERE e.portal_user_id = u.id AND e.designation <> '' ORDER BY e.essl_employee_id DESC LIMIT 1)) AS designation,
  COALESCE(
    (SELECT d.department_name FROM org_department_members dm JOIN org_departments d ON d.id = dm.department_id
      WHERE dm.user_id = u.id AND dm.org_id = om.org_id),
    (SELECT NULLIF(d.department_name, 'Default') FROM essl_employees e JOIN essl_departments d ON d.essl_department_id = e.essl_department_id
      WHERE e.portal_user_id = u.id ORDER BY e.essl_employee_id DESC LIMIT 1)) AS department_name`;

export const PERSON_FROM = `
  FROM apt_org_members om
  JOIN apt_users u ON u.id = om.user_id
  JOIN apt_organizations o ON o.id = om.org_id
  WHERE om.org_id = ? AND om.is_active = 1`;

export const toPerson = (row) => ({ ...row, is_owner: Boolean(row.is_owner) });
