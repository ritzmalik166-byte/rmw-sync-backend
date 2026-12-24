import { pool } from "./connect.js";

/**
 * Attendance policy tables. Safe to run on every start (only adds what is missing).
 *   org_attendance_policy  one row per organization: its own timings, leave / ticket cycle, month-end rule
 *   late_settlements       one row per employee + month whose lates turned into leave: what they chose
 *   portal_notifications   messages shown in the employee's bell
 * Half days need fractions, so employee_leave_balance moves from INT to DOUBLE (exact for .5 steps, still a JS number).
 */
const TABLES = [
  `CREATE TABLE IF NOT EXISTS org_attendance_policy (
    org_id INT NOT NULL PRIMARY KEY,
    effective_from DATE NOT NULL,
    shift_start TIME NOT NULL DEFAULT '09:30:00',
    shift_end TIME NOT NULL DEFAULT '18:30:00',
    on_time_until TIME NOT NULL DEFAULT '09:45:00',
    late_until TIME NOT NULL DEFAULT '10:30:00',
    noon TIME NOT NULL DEFAULT '12:00:00',
    second_half_in_by TIME NOT NULL DEFAULT '14:00:00',
    second_half_grace TIME NOT NULL DEFAULT '14:15:00',
    early_out_from TIME NOT NULL DEFAULT '13:45:00',
    half_day_out_from TIME NOT NULL DEFAULT '14:00:00',
    full_day_out TIME NOT NULL DEFAULT '18:20:00',
    leave_type_id INT NULL,
    leaves_per_cycle DOUBLE NOT NULL DEFAULT 6,
    tickets_per_cycle INT NOT NULL DEFAULT 6,
    cycle_months INT NOT NULL DEFAULT 6,
    decision_days INT NOT NULL DEFAULT 3,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    CONSTRAINT fk_attendance_policy_org FOREIGN KEY (org_id) REFERENCES apt_organizations(id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS late_settlements (
    id INT AUTO_INCREMENT PRIMARY KEY,
    org_id INT NOT NULL,
    user_id INT NOT NULL,
    period_year SMALLINT NOT NULL,
    period_month TINYINT NOT NULL,
    late_count INT NOT NULL,
    penalty_days DOUBLE NOT NULL,
    status ENUM('pending','settled','cancelled') NOT NULL DEFAULT 'pending',
    choice ENUM('leave','salary','auto') NULL,
    leave_type_id INT NULL,
    leave_days_used DOUBLE NOT NULL DEFAULT 0,
    salary_days DOUBLE NOT NULL DEFAULT 0,
    decide_by DATE NOT NULL,
    decided_at DATETIME NULL,
    emailed_at DATETIME NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uk_settlement (org_id, user_id, period_year, period_month),
    KEY idx_settlement_due (status, decide_by)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS portal_notifications (
    id INT AUTO_INCREMENT PRIMARY KEY,
    org_id INT NOT NULL,
    user_id INT NOT NULL,
    type VARCHAR(40) NOT NULL,
    title VARCHAR(200) NOT NULL,
    body VARCHAR(600) NOT NULL,
    dedupe_key VARCHAR(80) NOT NULL,
    read_at DATETIME NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uk_notification (org_id, user_id, dedupe_key)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
];

export async function ensurePolicySchema() {
  const db = pool.promise();
  for (const sql of TABLES) await db.query(sql);
  const [cols] = await db.query(
    `SELECT COLUMN_NAME AS name, DATA_TYPE AS type FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = 'employee_leave_balance'`);
  const type = Object.fromEntries(cols.map((c) => [c.name, String(c.type).toLowerCase()]));
  const changes = [];
  for (const c of ["total_leaves", "used_leaves", "remaining_leaves"]) if (type[c] && type[c] !== "double") changes.push(`MODIFY ${c} DOUBLE NOT NULL DEFAULT 0`);
  for (const c of ["valid_from", "valid_to"]) if (!type[c]) changes.push(`ADD COLUMN ${c} DATE NULL`);
  if (changes.length) await db.query(`ALTER TABLE employee_leave_balance ${changes.join(", ")}`);
}
