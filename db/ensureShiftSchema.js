import { pool } from "./connect.js";

/**
 * Shift based attendance (services/shift). Safe to run on every start (only adds what is missing).
 *   attendance_shifts             a shift: its timing, working days (the other days are weekly offs) and late rules
 *   attendance_shift_assignments  who is on which shift FROM which date. A row is for a department or for one employee.
 *                                 The newest row on or before a day decides that day, so history is never rewritten.
 *                                 An employee row with shift_id NULL means "follow the department again".
 *
 * The older `shifts` / `user_shifts` tables are separate: live punch processing reads those.
 */
const TABLES = [
  `CREATE TABLE IF NOT EXISTS attendance_shifts (
    id INT AUTO_INCREMENT PRIMARY KEY,
    org_id INT NOT NULL,
    shift_name VARCHAR(80) NOT NULL,
    start_time TIME NOT NULL,
    end_time TIME NOT NULL,
    working_days SET('MON','TUE','WED','THU','FRI','SAT','SUN') NOT NULL,
    late_after_min SMALLINT NOT NULL DEFAULT 15,
    half_day_after_min SMALLINT NOT NULL DEFAULT 60,
    early_out_min SMALLINT NOT NULL DEFAULT 10,
    is_active TINYINT(1) NOT NULL DEFAULT 1,
    created_by INT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    KEY idx_shift_org (org_id, is_active),
    CONSTRAINT fk_att_shift_org FOREIGN KEY (org_id) REFERENCES apt_organizations(id) ON DELETE CASCADE,
    CONSTRAINT fk_att_shift_creator FOREIGN KEY (created_by) REFERENCES apt_users(id) ON DELETE SET NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS attendance_shift_assignments (
    id INT AUTO_INCREMENT PRIMARY KEY,
    org_id INT NOT NULL,
    department_id INT NULL,
    user_id INT NULL,
    shift_id INT NULL,
    effective_from DATE NOT NULL,
    assigned_by INT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uk_department_from (org_id, department_id, effective_from),
    UNIQUE KEY uk_employee_from (org_id, user_id, effective_from),
    KEY idx_assignment_shift (shift_id),
    CONSTRAINT fk_shift_assign_org FOREIGN KEY (org_id) REFERENCES apt_organizations(id) ON DELETE CASCADE,
    CONSTRAINT fk_shift_assign_department FOREIGN KEY (department_id) REFERENCES org_departments(id) ON DELETE CASCADE,
    CONSTRAINT fk_shift_assign_user FOREIGN KEY (user_id) REFERENCES apt_users(id) ON DELETE CASCADE,
    CONSTRAINT fk_shift_assign_shift FOREIGN KEY (shift_id) REFERENCES attendance_shifts(id),
    CONSTRAINT fk_shift_assign_by FOREIGN KEY (assigned_by) REFERENCES apt_users(id) ON DELETE SET NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
];

export async function ensureShiftSchema() {
  for (const sql of TABLES) await pool.promise().query(sql);
}
