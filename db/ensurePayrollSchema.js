import { pool } from "./connect.js";

/**
 * Payroll tables (MySQL rmw_sync_db). Safe to run on every start: CREATE TABLE IF NOT EXISTS only.
 *
 *   payroll_settings           one row per org: salary split %, EPF / ESI / PT / TDS rules, late rule
 *   payroll_salary_structures  salary structure per employee, with revisions (effective_from)
 *   payroll_runs               one row per org + month: draft / finalized, totals
 *   payroll_payslips           one row per employee + month: attendance, earnings, deductions, net pay
 */
const STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS payroll_settings (
    org_id INT NOT NULL PRIMARY KEY,
    -- salary split (of monthly gross)
    basic_pct DECIMAL(13,10) NOT NULL DEFAULT 50.5581395349,
    hra_pct_of_rest DECIMAL(5,2) NOT NULL DEFAULT 50.00,
    conveyance_fixed DECIMAL(10,2) NOT NULL DEFAULT 0.00,
    medical_fixed DECIMAL(10,2) NOT NULL DEFAULT 0.00,
    -- EPF (Employees' Provident Funds Act, 1952)
    pf_employee_rate DECIMAL(5,2) NOT NULL DEFAULT 12.00,
    pf_employer_rate DECIMAL(5,2) NOT NULL DEFAULT 12.00,
    eps_rate DECIMAL(5,2) NOT NULL DEFAULT 8.33,
    pf_wage_ceiling DECIMAL(10,2) NOT NULL DEFAULT 25000.00,
    edli_rate DECIMAL(5,2) NOT NULL DEFAULT 0.50,
    pf_admin_rate DECIMAL(5,2) NOT NULL DEFAULT 0.50,
    default_pf_wage_mode ENUM('ceiling','actual') NOT NULL DEFAULT 'ceiling',
    -- ESI (ESI Act, 1948)
    esi_enabled TINYINT(1) NOT NULL DEFAULT 1,
    esi_employee_rate DECIMAL(5,2) NOT NULL DEFAULT 0.75,
    esi_employer_rate DECIMAL(5,2) NOT NULL DEFAULT 3.25,
    esi_wage_limit DECIMAL(10,2) NOT NULL DEFAULT 21000.00,
    -- Professional tax (state law; Uttar Pradesh has none)
    pt_enabled TINYINT(1) NOT NULL DEFAULT 0,
    pt_state VARCHAR(100) NULL DEFAULT 'Uttar Pradesh',
    pt_monthly_amount DECIMAL(10,2) NOT NULL DEFAULT 0.00,
    -- Income tax (TDS on salary, section 192) — monthly estimate under the new regime
    tds_enabled TINYINT(1) NOT NULL DEFAULT 0,
    tds_standard_deduction DECIMAL(10,2) NOT NULL DEFAULT 75000.00,
    -- Attendance -> pay
    pay_days_basis ENUM('calendar','fixed_30') NOT NULL DEFAULT 'calendar',
    lates_per_deduction INT NOT NULL DEFAULT 3,
    late_deduction_days DECIMAL(4,2) NOT NULL DEFAULT 1.00,
    half_day_lop DECIMAL(4,2) NOT NULL DEFAULT 0.50,
    short_leave_lop DECIMAL(4,2) NOT NULL DEFAULT 0.25,
    late_exempt_emp_codes TEXT NULL,
    updated_by INT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    CONSTRAINT fk_payroll_settings_org FOREIGN KEY (org_id) REFERENCES apt_organizations(id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS payroll_salary_structures (
    id INT AUTO_INCREMENT PRIMARY KEY,
    org_id INT NOT NULL,
    user_id INT NOT NULL,
    effective_from DATE NOT NULL,
    monthly_gross DECIMAL(12,2) NOT NULL,
    basic DECIMAL(12,2) NOT NULL,
    hra DECIMAL(12,2) NOT NULL DEFAULT 0,
    conveyance DECIMAL(12,2) NOT NULL DEFAULT 0,
    medical DECIMAL(12,2) NOT NULL DEFAULT 0,
    special_allowance DECIMAL(12,2) NOT NULL DEFAULT 0,
    pf_enabled TINYINT(1) NOT NULL DEFAULT 1,
    pf_wage_mode ENUM('ceiling','actual') NOT NULL DEFAULT 'ceiling',
    esi_enabled TINYINT(1) NOT NULL DEFAULT 1,
    pt_enabled TINYINT(1) NOT NULL DEFAULT 1,
    tds_enabled TINYINT(1) NOT NULL DEFAULT 1,
    split_mode ENUM('auto','custom') NOT NULL DEFAULT 'auto',
    monthly_ctc DECIMAL(12,2) NOT NULL DEFAULT 0,
    remarks VARCHAR(255) NULL,
    created_by INT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uq_structure_effective (org_id, user_id, effective_from),
    KEY idx_structure_user (user_id, org_id, effective_from),
    CONSTRAINT fk_structure_org FOREIGN KEY (org_id) REFERENCES apt_organizations(id),
    CONSTRAINT fk_structure_user FOREIGN KEY (user_id) REFERENCES apt_users(id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS payroll_runs (
    id INT AUTO_INCREMENT PRIMARY KEY,
    org_id INT NOT NULL,
    period_year SMALLINT NOT NULL,
    period_month TINYINT NOT NULL,
    status ENUM('draft','finalized') NOT NULL DEFAULT 'draft',
    employees_count INT NOT NULL DEFAULT 0,
    total_gross DECIMAL(14,2) NOT NULL DEFAULT 0,
    total_deductions DECIMAL(14,2) NOT NULL DEFAULT 0,
    total_net DECIMAL(14,2) NOT NULL DEFAULT 0,
    total_employee_pf DECIMAL(14,2) NOT NULL DEFAULT 0,
    total_employer_pf DECIMAL(14,2) NOT NULL DEFAULT 0,
    total_esi DECIMAL(14,2) NOT NULL DEFAULT 0,
    total_tds DECIMAL(14,2) NOT NULL DEFAULT 0,
    total_ctc DECIMAL(14,2) NOT NULL DEFAULT 0,
    generated_by INT NULL,
    generated_at DATETIME NULL,
    finalized_by INT NULL,
    finalized_at DATETIME NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uq_run_period (org_id, period_year, period_month),
    CONSTRAINT fk_run_org FOREIGN KEY (org_id) REFERENCES apt_organizations(id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS payroll_payslips (
    id INT AUTO_INCREMENT PRIMARY KEY,
    org_id INT NOT NULL,
    user_id INT NOT NULL,
    run_id INT NULL,
    structure_id INT NULL,
    period_year SMALLINT NOT NULL,
    period_month TINYINT NOT NULL,
    payslip_no VARCHAR(40) NOT NULL,
    status ENUM('draft','finalized') NOT NULL DEFAULT 'draft',
    -- attendance
    days_in_month TINYINT NOT NULL,
    pay_basis_days TINYINT NOT NULL,
    present_days DECIMAL(5,2) NOT NULL DEFAULT 0,
    half_days DECIMAL(5,2) NOT NULL DEFAULT 0,
    absent_days DECIMAL(5,2) NOT NULL DEFAULT 0,
    paid_leave_days DECIMAL(5,2) NOT NULL DEFAULT 0,
    unpaid_leave_days DECIMAL(5,2) NOT NULL DEFAULT 0,
    weekly_off_days DECIMAL(5,2) NOT NULL DEFAULT 0,
    holiday_days DECIMAL(5,2) NOT NULL DEFAULT 0,
    regularized_days DECIMAL(5,2) NOT NULL DEFAULT 0,
    late_count INT NOT NULL DEFAULT 0,
    late_deduction_days DECIMAL(5,2) NOT NULL DEFAULT 0,
    not_joined_days DECIMAL(5,2) NOT NULL DEFAULT 0,
    lop_days DECIMAL(5,2) NOT NULL DEFAULT 0,
    payable_days DECIMAL(5,2) NOT NULL DEFAULT 0,
    -- fixed (monthly rate) and earned
    fixed_gross DECIMAL(12,2) NOT NULL DEFAULT 0,
    earned_basic DECIMAL(12,2) NOT NULL DEFAULT 0,
    earned_hra DECIMAL(12,2) NOT NULL DEFAULT 0,
    earned_conveyance DECIMAL(12,2) NOT NULL DEFAULT 0,
    earned_medical DECIMAL(12,2) NOT NULL DEFAULT 0,
    earned_special DECIMAL(12,2) NOT NULL DEFAULT 0,
    gross_earned DECIMAL(12,2) NOT NULL DEFAULT 0,
    lop_amount DECIMAL(12,2) NOT NULL DEFAULT 0,
    -- employee deductions
    pf_wages DECIMAL(12,2) NOT NULL DEFAULT 0,
    employee_pf DECIMAL(12,2) NOT NULL DEFAULT 0,
    esi_employee DECIMAL(12,2) NOT NULL DEFAULT 0,
    professional_tax DECIMAL(12,2) NOT NULL DEFAULT 0,
    tds DECIMAL(12,2) NOT NULL DEFAULT 0,
    total_deductions DECIMAL(12,2) NOT NULL DEFAULT 0,
    net_pay DECIMAL(12,2) NOT NULL DEFAULT 0,
    -- employer contributions
    eps_wages DECIMAL(12,2) NOT NULL DEFAULT 0,
    employer_eps DECIMAL(12,2) NOT NULL DEFAULT 0,
    employer_epf DECIMAL(12,2) NOT NULL DEFAULT 0,
    employer_edli DECIMAL(12,2) NOT NULL DEFAULT 0,
    employer_pf_admin DECIMAL(12,2) NOT NULL DEFAULT 0,
    employer_esi DECIMAL(12,2) NOT NULL DEFAULT 0,
    ctc_month DECIMAL(12,2) NOT NULL DEFAULT 0,
    -- snapshots
    employee_json TEXT NULL,
    attendance_json MEDIUMTEXT NULL,
    calc_json TEXT NULL,
    generated_at DATETIME NOT NULL,
    finalized_at DATETIME NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uq_payslip_period (org_id, user_id, period_year, period_month),
    KEY idx_payslip_run (run_id),
    KEY idx_payslip_period (org_id, period_year, period_month),
    CONSTRAINT fk_payslip_org FOREIGN KEY (org_id) REFERENCES apt_organizations(id),
    CONSTRAINT fk_payslip_user FOREIGN KEY (user_id) REFERENCES apt_users(id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
];

export async function ensurePayrollSchema() {
  const db = pool.promise();
  for (const sql of STATEMENTS) await db.query(sql);
  // Tables made before the December 2026 salary rules: HRA was a share of basic, and basic had two decimals.
  // The values themselves are changed by scripts/apply-salary-rules.mjs.
  const [cols] = await db.query("SELECT COLUMN_NAME AS name, NUMERIC_SCALE AS digits FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'payroll_settings'");
  const digits = Object.fromEntries(cols.map((c) => [c.name, Number(c.digits)]));
  if (digits.basic_pct < 10) await db.query("ALTER TABLE payroll_settings MODIFY basic_pct DECIMAL(13,10) NOT NULL DEFAULT 50.5581395349");
  if (!("hra_pct_of_rest" in digits)) await db.query("ALTER TABLE payroll_settings ADD COLUMN hra_pct_of_rest DECIMAL(5,2) NOT NULL DEFAULT 50.00 AFTER basic_pct");
}
