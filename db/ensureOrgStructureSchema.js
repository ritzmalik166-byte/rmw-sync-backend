import { pool } from "./connect.js";

/**
 * Departments, their managers and the teams inside them. Safe to run on every start (only adds what is missing).
 *   org_departments         one row per department; manager_id is the reporting manager of everyone in it
 *   org_department_members  who is in which department; a person is in one department at most
 *   org_teams               gains department_id and archived_at. admin_id is the team lead and may be empty
 *   org_reporting_lines     view: who leads whom. is_reporting = 1 marks the reporting manager
 *                           (the department manager, or the team lead for people without one)
 */
const TABLES = [
  `CREATE TABLE IF NOT EXISTS org_departments (
    id INT AUTO_INCREMENT PRIMARY KEY,
    org_id INT NOT NULL,
    department_name VARCHAR(100) NOT NULL,
    department_info VARCHAR(300) NULL,
    manager_id INT NULL,
    created_by INT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uk_department_name (org_id, department_name),
    KEY idx_department_manager (manager_id),
    CONSTRAINT fk_department_org FOREIGN KEY (org_id) REFERENCES apt_organizations(id) ON DELETE CASCADE,
    CONSTRAINT fk_department_manager FOREIGN KEY (manager_id) REFERENCES apt_users(id) ON DELETE SET NULL,
    CONSTRAINT fk_department_creator FOREIGN KEY (created_by) REFERENCES apt_users(id) ON DELETE SET NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS org_department_members (
    id INT AUTO_INCREMENT PRIMARY KEY,
    org_id INT NOT NULL,
    department_id INT NOT NULL,
    user_id INT NOT NULL,
    added_by INT NULL,
    joined_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uk_department_member (org_id, user_id),
    KEY idx_department_members (department_id),
    CONSTRAINT fk_department_member_org FOREIGN KEY (org_id) REFERENCES apt_organizations(id) ON DELETE CASCADE,
    CONSTRAINT fk_department_member_department FOREIGN KEY (department_id) REFERENCES org_departments(id) ON DELETE CASCADE,
    CONSTRAINT fk_department_member_user FOREIGN KEY (user_id) REFERENCES apt_users(id) ON DELETE CASCADE,
    CONSTRAINT fk_department_member_added_by FOREIGN KEY (added_by) REFERENCES apt_users(id) ON DELETE SET NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
];

const VIEW = `CREATE OR REPLACE SQL SECURITY INVOKER VIEW org_reporting_lines AS
  SELECT dm.org_id, dm.user_id, d.manager_id, d.id AS department_id, NULL AS team_id, d.department_name AS unit_name,
         'department_manager' AS kind, 1 AS is_reporting
  FROM org_department_members dm
  JOIN org_departments d ON d.id = dm.department_id
  JOIN apt_org_members m ON m.user_id = d.manager_id AND m.org_id = d.org_id AND m.is_active = 1
  WHERE d.manager_id <> dm.user_id
  UNION ALL
  SELECT tm.org_id, tm.user_id, t.admin_id, t.department_id, t.id, t.team_name, 'team_lead', m2.user_id IS NULL
  FROM team_members tm
  JOIN org_teams t ON t.id = tm.team_id AND t.org_id = tm.org_id
  JOIN apt_org_members m ON m.user_id = t.admin_id AND m.org_id = t.org_id AND m.is_active = 1
  LEFT JOIN org_department_members dm ON dm.user_id = tm.user_id AND dm.org_id = tm.org_id
  LEFT JOIN org_departments d ON d.id = dm.department_id AND d.manager_id <> tm.user_id
  LEFT JOIN apt_org_members m2 ON m2.user_id = d.manager_id AND m2.org_id = d.org_id AND m2.is_active = 1
  WHERE tm.leave_date IS NULL AND t.admin_id <> tm.user_id`;

export async function ensureOrgStructureSchema() {
  const db = pool.promise();
  for (const sql of TABLES) await db.query(sql);
  const [cols] = await db.query(
    `SELECT COLUMN_NAME AS name, IS_NULLABLE AS nullable FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = 'org_teams'`);
  const [keys] = await db.query(
    `SELECT DISTINCT INDEX_NAME AS name FROM information_schema.statistics
     WHERE table_schema = DATABASE() AND table_name = 'org_teams'`);
  const [rules] = await db.query(
    `SELECT CONSTRAINT_NAME AS name, DELETE_RULE AS rule FROM information_schema.referential_constraints
     WHERE constraint_schema = DATABASE() AND table_name = 'org_teams'`);
  const col = Object.fromEntries(cols.map((c) => [c.name, c.nullable]));
  const key = new Set(keys.map((k) => k.name));
  const rule = Object.fromEntries(rules.map((r) => [r.name, r.rule]));

  // Removing a person used to delete the teams they led; now the team just has no lead.
  if (rule.fk_team_admin === "CASCADE") await db.query("ALTER TABLE org_teams DROP FOREIGN KEY fk_team_admin");
  const changes = [];
  if (col.admin_id === "NO") changes.push("MODIFY admin_id INT NULL");
  if (!col.department_id) changes.push("ADD COLUMN department_id INT NULL AFTER org_id");
  if (!col.archived_at) changes.push("ADD COLUMN archived_at DATETIME NULL");
  if (changes.length) await db.query(`ALTER TABLE org_teams ${changes.join(", ")}`);

  // Two departments may both have, say, a "Design" team.
  const more = [];
  if (!key.has("uk_team_name")) more.push("ADD UNIQUE KEY uk_team_name (org_id, department_id, team_name)");
  if (key.has("unique_team_name_per_org")) more.push("DROP INDEX unique_team_name_per_org");
  if (rule.fk_team_admin !== "SET NULL") more.push("ADD CONSTRAINT fk_team_admin FOREIGN KEY (admin_id) REFERENCES apt_users(id) ON DELETE SET NULL");
  if (!rule.fk_team_department) more.push("ADD CONSTRAINT fk_team_department FOREIGN KEY (department_id) REFERENCES org_departments(id)");
  if (more.length) await db.query(`ALTER TABLE org_teams ${more.join(", ")}`);
  await db.query(VIEW);
}
