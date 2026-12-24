/**
 * eSSL leave setup -> MySQL (eSSL is READ-ONLY, SELECT only).
 *
 *  1. LeaveTypes      -> essl_leave_types (all rules) + portal leave_types (exact eSSL names)
 *  2. EmployeeLeaves  -> essl_employee_leave_allotments (per-employee allowed leaves per leave year)
 *  3. LeaveEntries    -> essl_leave_entries (leave applications)
 *  4. employee_leave_balance for every mapped employee and leave type, current eSSL leave year:
 *       total = LEAVE_POLICY below (company rule: 6 casual leaves, no paid or sick leave)
 *       used  = approved LeaveEntries days inside the leave year
 *     Gender rule of the leave type is respected.
 *
 *   node scripts/essl-sync-leaves.mjs          (safe to re-run)
 */
import dotenv from "dotenv";
import path from "path";
import { fileURLToPath } from "url";
import sql from "mssql";
import mysql from "mysql2/promise";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
dotenv.config({ path: path.join(root, ".env") });
const env = (k) => String(process.env[k] ?? "").trim();
const ORG_ID = Number(env("BIOMETRIC_DEFAULT_ORG_ID") || 1);

const essl = await sql.connect({
  server: env("BIOMETRIC_DB_HOST"), port: Number(env("BIOMETRIC_DB_PORT") || 1433), database: env("BIOMETRIC_DB_NAME"),
  user: env("BIOMETRIC_DB_USER"), password: env("BIOMETRIC_DB_PASSWORD"),
  options: { encrypt: false, trustServerCertificate: true },
});
async function esslSelect(query) {
  const q = query.trim();
  if (!/^SELECT\s/i.test(q) || /\b(INSERT|UPDATE|DELETE|MERGE|DROP|ALTER|CREATE|TRUNCATE|EXEC|EXECUTE|GRANT|INTO)\b/i.test(q)) {
    throw new Error("Blocked: only read-only SELECT queries are allowed on eSSL");
  }
  return (await essl.request().query(q)).recordset;
}
const db = await mysql.createConnection({
  host: env("DB_HOST"), port: Number(env("DB_PORT") || 3306), user: env("DB_USER"),
  password: env("DB_PASSWORD"), database: env("DB_NAME"), multipleStatements: true, dateStrings: true,
});
// Company policy: only these eSSL leave types are used in the portal, with these yearly days (overrides eSSL limits).
const LEAVE_POLICY = { "Casual Leave": 6 };
const nz = (v) => (v == null || String(v).trim() === "" ? null : String(v).trim());

await db.query(`
CREATE TABLE IF NOT EXISTS essl_leave_types (
  essl_leave_type_id INT PRIMARY KEY,
  leave_type_id INT NULL COMMENT 'portal leave_types.id',
  leave_type_name VARCHAR(100) NOT NULL, short_name VARCHAR(20),
  yearly_limit DECIMAL(6,2), carry_forward_limit DECIMAL(6,2), gender VARCHAR(20),
  consider_weekly_off TINYINT, consider_holiday TINYINT, marked_as VARCHAR(50),
  allow_negative_balance TINYINT, description VARCHAR(255), record_status INT,
  synced_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS essl_employee_leave_allotments (
  essl_employee_leaves_id INT PRIMARY KEY, essl_employee_id INT NOT NULL, essl_leave_type_id INT NOT NULL,
  leave_year INT, allowed_leaves DECIMAL(6,2),
  synced_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS essl_leave_entries (
  essl_leave_entry_id INT PRIMARY KEY, essl_employee_id INT NOT NULL, essl_leave_type_id INT,
  from_date DATE, to_date DATE, leave_status VARCHAR(50), is_approved INT, approved_by VARCHAR(100),
  remarks VARCHAR(1000), created_date DATETIME NULL, last_modified_date DATETIME NULL,
  synced_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS essl_leave_settings (
  id TINYINT PRIMARY KEY, leave_year_start_month INT, leave_year_start_day INT,
  current_leave_year INT, current_year_from DATE, current_year_to DATE,
  synced_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);`);

// ---- leave year (eSSL MasterSettings)
const [ms] = await esslSelect("SELECT AttendanceYearStartMonth, AttendanceYearStartDate FROM MasterSettings");
const sm = Number(ms?.AttendanceYearStartMonth) || 1, sd = Number(ms?.AttendanceYearStartDate) || 1;
const now = new Date();
const startThisYear = new Date(now.getFullYear(), sm - 1, sd);
const leaveYear = now >= startThisYear ? now.getFullYear() : now.getFullYear() - 1;
const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const yFrom = ymd(new Date(leaveYear, sm - 1, sd));
const yTo = ymd(new Date(leaveYear + 1, sm - 1, sd - 1));
await db.query(
  `REPLACE INTO essl_leave_settings (id, leave_year_start_month, leave_year_start_day, current_leave_year, current_year_from, current_year_to)
   VALUES (1, ?, ?, ?, ?, ?)`, [sm, sd, leaveYear, yFrom, yTo]);

// ---- leave types
const allTypes = await esslSelect(`SELECT LeaveTypeId, LeaveTypeFName, LeaveTypeSName, YearlyLimit, CarryForwardLimit, Gender,
  ConsiderWeeklyOff, ConsiderHoliday, MarkedAs, IsAllowNegativeBalance, Description, RecordStatus FROM LeaveTypes`);
const types = allTypes.filter((t) => (nz(t.LeaveTypeFName) ?? "") in LEAVE_POLICY);
for (const t of types) {
  const name = nz(t.LeaveTypeFName) ?? nz(t.LeaveTypeSName) ?? `Leave ${t.LeaveTypeId}`;
  const [[existing]] = await db.query(
    `SELECT lt.id FROM essl_leave_types e JOIN leave_types lt ON lt.id = e.leave_type_id WHERE e.essl_leave_type_id = ?`, [t.LeaveTypeId]);
  let portalId = existing?.id;
  if (portalId) {
    await db.query("UPDATE leave_types SET leave_type_name = ? WHERE id = ?", [name, portalId]);
  } else {
    await db.query("INSERT IGNORE INTO leave_types (org_id, leave_type_name) VALUES (?, ?)", [ORG_ID, name]);
    [[{ id: portalId }]] = await db.query("SELECT id FROM leave_types WHERE org_id = ? AND leave_type_name = ?", [ORG_ID, name]);
  }
  await db.query(
    `INSERT INTO essl_leave_types (essl_leave_type_id, leave_type_id, leave_type_name, short_name, yearly_limit, carry_forward_limit,
       gender, consider_weekly_off, consider_holiday, marked_as, allow_negative_balance, description, record_status)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
     ON DUPLICATE KEY UPDATE leave_type_id=VALUES(leave_type_id), leave_type_name=VALUES(leave_type_name), short_name=VALUES(short_name),
       yearly_limit=VALUES(yearly_limit), carry_forward_limit=VALUES(carry_forward_limit), gender=VALUES(gender),
       consider_weekly_off=VALUES(consider_weekly_off), consider_holiday=VALUES(consider_holiday), marked_as=VALUES(marked_as),
       allow_negative_balance=VALUES(allow_negative_balance), description=VALUES(description), record_status=VALUES(record_status)`,
    [t.LeaveTypeId, portalId, name, nz(t.LeaveTypeSName), LEAVE_POLICY[name], Number(t.CarryForwardLimit) || 0,
      nz(t.Gender), t.ConsiderWeeklyOff ? 1 : 0, t.ConsiderHoliday ? 1 : 0, nz(t.MarkedAs),
      Number(t.IsAllowNegativeBalance) !== 0 ? 1 : 0, nz(t.Description), t.RecordStatus]);
}

// ---- per-employee allotments & leave entries (mirrors)
const allot = await esslSelect("SELECT EmployeeLeavesId, EmployeeId, LeaveTypeId, LeaveYear, AllowedLeaves FROM EmployeeLeaves");
for (const a of allot) {
  await db.query(`REPLACE INTO essl_employee_leave_allotments (essl_employee_leaves_id, essl_employee_id, essl_leave_type_id, leave_year, allowed_leaves)
    VALUES (?,?,?,?,?)`, [a.EmployeeLeavesId, a.EmployeeId, a.LeaveTypeId, Number(a.LeaveYear) || null, Number(a.AllowedLeaves) || 0]);
}
const entries = await esslSelect(`SELECT LeaveEntryId, EmployeeId, LeaveTypeId, CONVERT(varchar(10), FromDate, 120) f, CONVERT(varchar(10), ToDate, 120) t,
  LeaveStatus, IsApproved, ApprovedBy, Remarks, CONVERT(varchar(19), CreatedDate, 120) c, CONVERT(varchar(19), LastModifiedDate, 120) m FROM LeaveEntries`);
for (const e of entries) {
  await db.query(`REPLACE INTO essl_leave_entries (essl_leave_entry_id, essl_employee_id, essl_leave_type_id, from_date, to_date, leave_status,
    is_approved, approved_by, remarks, created_date, last_modified_date) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    [e.LeaveEntryId, e.EmployeeId, e.LeaveTypeId, e.f, e.t, nz(e.LeaveStatus), e.IsApproved, nz(e.ApprovedBy), nz(e.Remarks), e.c, e.m]);
}

// ---- balances for every mapped employee x leave type (current leave year)
const [rows] = await db.query(`
  SELECT e.essl_employee_id, e.portal_user_id AS user_id, e.gender, lt.essl_leave_type_id, lt.leave_type_id, lt.yearly_limit, lt.gender AS lt_gender,
    a.allowed_leaves,
    COALESCE((SELECT SUM(DATEDIFF(LEAST(le.to_date, ?), GREATEST(le.from_date, ?)) + 1)
              FROM essl_leave_entries le
              WHERE le.essl_employee_id = e.essl_employee_id AND le.essl_leave_type_id = lt.essl_leave_type_id
                AND le.is_approved = 1 AND le.to_date >= ? AND le.from_date <= ?), 0) AS used
  FROM essl_employees e
  CROSS JOIN essl_leave_types lt
  LEFT JOIN essl_employee_leave_allotments a
    ON a.essl_employee_id = e.essl_employee_id AND a.essl_leave_type_id = lt.essl_leave_type_id AND a.leave_year = ?
  WHERE e.portal_user_id IS NOT NULL AND lt.record_status = 1`, [yTo, yFrom, yFrom, yTo, leaveYear]);

let inserted = 0, updated = 0, skippedGender = 0;
for (const r of rows) {
  const g = String(r.lt_gender || "All").toLowerCase();
  if (!["all", "both", ""].includes(g) && g !== String(r.gender || "").toLowerCase()) { skippedGender++; continue; }
  const total = Math.round(Number(r.yearly_limit) || 0);
  const used = Math.round(Number(r.used) || 0);
  const remaining = total - used;
  const [[bal]] = await db.query(
    "SELECT id FROM employee_leave_balance WHERE user_id = ? AND org_id = ? AND leave_type_id = ? LIMIT 1",
    [r.user_id, ORG_ID, r.leave_type_id]);
  if (bal) {
    await db.query("UPDATE employee_leave_balance SET total_leaves = ?, used_leaves = ?, remaining_leaves = ? WHERE id = ?",
      [total, used, remaining, bal.id]);
    updated++;
  } else {
    await db.query(`INSERT INTO employee_leave_balance (user_id, org_id, leave_type_id, total_leaves, used_leaves, remaining_leaves)
      VALUES (?,?,?,?,?,?)`, [r.user_id, ORG_ID, r.leave_type_id, total, used, remaining]);
    inserted++;
  }
}

console.log(JSON.stringify({
  leave_year: `${yFrom} to ${yTo}`, leave_types: types.length, employee_allotments_in_essl: allot.length,
  leave_entries_in_essl: entries.length, balances_inserted: inserted, balances_updated: updated, skipped_by_gender_rule: skippedGender,
}, null, 2));
await essl.close();
await db.end();
