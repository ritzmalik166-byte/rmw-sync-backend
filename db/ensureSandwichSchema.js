import { pool } from "./connect.js";

/**
 * Sandwich policy. Safe to run on every start (only adds what is missing).
 *   org_sandwich_policy              one row per change of the rules: the newest row on or before a day is in force on it
 *   payroll_payslips.sandwich_days   loss of pay from sandwiches, already part of lop_days
 */
export async function ensureSandwichSchema() {
  const db = pool.promise();
  await db.query(
    `CREATE TABLE IF NOT EXISTS org_sandwich_policy (
      id INT AUTO_INCREMENT PRIMARY KEY,
      org_id INT NOT NULL,
      effective_from DATE NOT NULL,
      policy_name VARCHAR(80) NOT NULL,
      enabled TINYINT(1) NOT NULL DEFAULT 1,
      applies_when ENUM('after','before','either','both') NOT NULL DEFAULT 'after',
      count_weekly_offs TINYINT(1) NOT NULL DEFAULT 1,
      count_holidays TINYINT(1) NOT NULL DEFAULT 1,
      leave_rule ENUM('approved_before','applied_before','approved','none') NOT NULL DEFAULT 'approved_before',
      notice_days INT NOT NULL DEFAULT 1,
      half_day_counts TINYINT(1) NOT NULL DEFAULT 0,
      min_off_days INT NOT NULL DEFAULT 1,
      max_days INT NOT NULL DEFAULT 0,
      day_value DECIMAL(4,2) NOT NULL DEFAULT 1.00,
      free_per_month INT NOT NULL DEFAULT 0,
      exempt_user_ids TEXT NULL,
      updated_by INT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uk_sandwich_from (org_id, effective_from),
      CONSTRAINT fk_sandwich_org FOREIGN KEY (org_id) REFERENCES apt_organizations(id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  const [cols] = await db.query("SELECT COLUMN_NAME AS name FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'payroll_payslips'");
  if (cols.length && !cols.some((c) => c.name === "sandwich_days")) {
    await db.query("ALTER TABLE payroll_payslips ADD COLUMN sandwich_days DECIMAL(5,2) NOT NULL DEFAULT 0 AFTER late_deduction_days");
  }
}
