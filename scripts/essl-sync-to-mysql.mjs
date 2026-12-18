/**
 * eSSL (SQL Server, READ-ONLY) -> local MySQL (rmw_sync_db) sync.
 *
 *   node scripts/essl-sync-to-mysql.mjs                 # default: from 2026-11-01
 *   node scripts/essl-sync-to-mysql.mjs --from=2026-11-01 --no-portal
 *
 * - NEVER writes to eSSL: every eSSL query must be a plain SELECT (enforced below).
 * - Creates essl_* mirror tables in MySQL if missing, then upserts (safe to re-run).
 * - Auto-maps portal users (apt_users) to eSSL employees by exact unique name.
 * - Replays punches of mapped employees into portal attendance through the
 *   server's own processBiometricPunch(), marking them in biometric_processed_punches
 *   so the live poller never processes them twice.
 */
import dotenv from "dotenv";
import path from "path";
import { fileURLToPath } from "url";
import sql from "mssql";
import mysql from "mysql2/promise";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
dotenv.config({ path: path.join(root, ".env") });

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, v] = a.replace(/^--/, "").split("=");
    return [k, v ?? true];
  }),
);
const FROM = String(args.from || "2026-11-01");
const ORG_ID = Number(process.env.BIOMETRIC_DEFAULT_ORG_ID || 1);
const env = (k) => String(process.env[k] ?? "").trim();
if (!/^\d{4}-\d{2}-\d{2}$/.test(FROM)) throw new Error(`Bad --from date: ${FROM}`);

// ---------------------------------------------------------------- eSSL (read-only)
const essl = await sql.connect({
  server: env("BIOMETRIC_DB_HOST"),
  port: Number(env("BIOMETRIC_DB_PORT") || 1433),
  database: env("BIOMETRIC_DB_NAME"),
  user: env("BIOMETRIC_DB_USER"),
  password: env("BIOMETRIC_DB_PASSWORD"),
  options: { encrypt: false, trustServerCertificate: true },
  requestTimeout: 120_000,
});

async function esslSelect(query) {
  const q = query.trim();
  if (!/^SELECT\s/i.test(q) || /\b(INSERT|UPDATE|DELETE|MERGE|DROP|ALTER|CREATE|TRUNCATE|EXEC|EXECUTE|GRANT|INTO)\b/i.test(q)) {
    throw new Error("Blocked: only read-only SELECT queries are allowed on eSSL");
  }
  return (await essl.request().query(q)).recordset;
}

// Datetimes are converted to text in SQL so wall-clock time is kept exactly.
const DT = (col) => `CONVERT(varchar(19), ${col}, 120)`;
const nz = (v) => (v == null || String(v).trim() === "" ? null : String(v).trim());
const realDate = (v) => (v && !/^1900-01-01|^3000-01-01/.test(v) ? v : null);

// ---------------------------------------------------------------- MySQL
const db = await mysql.createConnection({
  host: env("DB_HOST"),
  port: Number(env("DB_PORT") || 3306),
  user: env("DB_USER"),
  password: env("DB_PASSWORD"),
  database: env("DB_NAME"),
  multipleStatements: true,
  dateStrings: true,
});

await db.query(`
CREATE TABLE IF NOT EXISTS essl_companies (
  essl_company_id INT PRIMARY KEY, company_name VARCHAR(200), short_name VARCHAR(100),
  address VARCHAR(500), email VARCHAR(200), website VARCHAR(200),
  synced_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS essl_departments (
  essl_department_id INT PRIMARY KEY, department_name VARCHAR(200), short_name VARCHAR(100),
  synced_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS essl_shifts (
  essl_shift_id INT PRIMARY KEY, shift_name VARCHAR(100), short_name VARCHAR(50),
  begin_time VARCHAR(10), end_time VARCHAR(10), duration_min INT,
  synced_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS essl_devices (
  essl_device_id INT PRIMARY KEY, device_name VARCHAR(200), serial_number VARCHAR(100),
  ip_address VARCHAR(50), direction VARCHAR(20), device_type VARCHAR(50), location VARCHAR(100),
  last_ping DATETIME NULL, last_log_download DATETIME NULL,
  synced_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS essl_employees (
  essl_employee_id INT PRIMARY KEY,
  employee_name VARCHAR(250) NOT NULL,
  employee_code VARCHAR(100) NOT NULL,
  device_code VARCHAR(100) NOT NULL,
  gender VARCHAR(20), designation VARCHAR(200),
  essl_company_id INT, essl_department_id INT,
  date_of_joining DATE NULL, date_of_relieving DATE NULL,
  status VARCHAR(50), contact_no VARCHAR(50), email VARCHAR(250),
  portal_user_id INT NULL,
  synced_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_essl_emp_device_code (device_code),
  KEY idx_essl_emp_portal_user (portal_user_id)
);
CREATE TABLE IF NOT EXISTS essl_device_users (
  essl_device_user_id INT PRIMARY KEY, essl_device_id INT, essl_employee_id INT,
  group_id INT NULL, authentication_mode VARCHAR(50) NULL, access_level VARCHAR(50) NULL,
  expiry_date DATETIME NULL, created_date DATETIME NULL,
  synced_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY idx_essl_du_emp (essl_employee_id)
);
CREATE TABLE IF NOT EXISTS essl_punches (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  source_table VARCHAR(50) NOT NULL,
  device_log_id BIGINT NOT NULL,
  device_code VARCHAR(100) NOT NULL,
  essl_employee_id INT NULL,
  punch_at DATETIME NOT NULL,
  punch_date DATE NOT NULL,
  essl_device_id INT NULL,
  direction VARCHAR(20),
  download_at DATETIME NULL,
  synced_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_essl_punch (source_table, device_log_id),
  KEY idx_essl_punch_emp_date (device_code, punch_date),
  KEY idx_essl_punch_date (punch_date)
);
CREATE TABLE IF NOT EXISTS essl_daily_attendance (
  essl_attendance_log_id INT PRIMARY KEY,
  attendance_date DATE NOT NULL,
  essl_employee_id INT NOT NULL,
  device_code VARCHAR(100),
  in_time DATETIME NULL, out_time DATETIME NULL,
  duration_min INT, late_by_min INT, early_by_min INT,
  status VARCHAR(50), status_code VARCHAR(20),
  essl_shift_id INT, weekly_off TINYINT, holiday TINYINT, on_leave TINYINT,
  present DECIMAL(4,2), absent DECIMAL(4,2),
  punch_records VARCHAR(2000),
  synced_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_essl_att_emp_date (essl_employee_id, attendance_date),
  KEY idx_essl_att_date (attendance_date)
);
CREATE TABLE IF NOT EXISTS essl_sync_runs (
  id INT AUTO_INCREMENT PRIMARY KEY,
  started_at DATETIME NOT NULL, finished_at DATETIME NULL,
  from_date DATE, summary JSON NULL, error TEXT NULL
);`);

// columns added after the first release
for (const [col, def] of [
  ["employment_type", "VARCHAR(50) NULL"], ["enrolled_date", "DATETIME NULL"], ["enrolled_device_id", "INT NULL"],
  ["blood_group", "VARCHAR(20) NULL"], ["location", "VARCHAR(150) NULL"],
]) {
  const [[has]] = await db.query(
    "SELECT COUNT(*) n FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'essl_employees' AND column_name = ?", [col]);
  if (!has.n) await db.query(`ALTER TABLE essl_employees ADD COLUMN ${col} ${def}`);
}

async function upsert(table, rows, cols) {
  if (!rows.length) return 0;
  const updates = cols.map((c) => `${c}=VALUES(${c})`).join(", ");
  let n = 0;
  for (let i = 0; i < rows.length; i += 500) {
    const chunk = rows.slice(i, i + 500);
    await db.query(
      `INSERT INTO ${table} (${cols.join(", ")}) VALUES ? ON DUPLICATE KEY UPDATE ${updates}`,
      [chunk.map((r) => cols.map((c) => r[c] ?? null))],
    );
    n += chunk.length;
  }
  return n;
}

const startedAt = new Date().toISOString().slice(0, 19).replace("T", " ");
const [run] = await db.query(
  "INSERT INTO essl_sync_runs (started_at, from_date) VALUES (?, ?)",
  [startedAt, FROM],
);
const summary = {};

try {
  // ------------------------------------------------------------ masters
  summary.companies = await upsert(
    "essl_companies",
    (await esslSelect("SELECT CompanyId, CompanyFName, CompanySName, CompanyAddress, CompanyeMail, CompanyWebsite FROM Companies")).map((r) => ({
      essl_company_id: r.CompanyId, company_name: nz(r.CompanyFName), short_name: nz(r.CompanySName),
      address: nz(r.CompanyAddress), email: nz(r.CompanyeMail), website: nz(r.CompanyWebsite),
    })),
    ["essl_company_id", "company_name", "short_name", "address", "email", "website"],
  );

  summary.departments = await upsert(
    "essl_departments",
    (await esslSelect("SELECT DepartmentId, DepartmentFName, DepartmentSName FROM Departments")).map((r) => ({
      essl_department_id: r.DepartmentId, department_name: nz(r.DepartmentFName), short_name: nz(r.DepartmentSName),
    })),
    ["essl_department_id", "department_name", "short_name"],
  );

  summary.shifts = await upsert(
    "essl_shifts",
    (await esslSelect("SELECT ShiftId, ShiftFName, ShiftSName, BeginTime, EndTime, ShiftDuration FROM Shifts")).map((r) => ({
      essl_shift_id: r.ShiftId, shift_name: nz(r.ShiftFName), short_name: nz(r.ShiftSName),
      begin_time: nz(r.BeginTime), end_time: nz(r.EndTime), duration_min: r.ShiftDuration,
    })),
    ["essl_shift_id", "shift_name", "short_name", "begin_time", "end_time", "duration_min"],
  );

  summary.devices = await upsert(
    "essl_devices",
    (await esslSelect(`SELECT DeviceId, DeviceFName, SerialNumber, IpAddress, DeviceDirection, DeviceType, DeviceLocation,
        ${DT("LastPing")} AS LastPing, ${DT("LastLogDownloadDate")} AS LastDl FROM Devices`)).map((r) => ({
      essl_device_id: r.DeviceId, device_name: nz(r.DeviceFName), serial_number: nz(r.SerialNumber),
      ip_address: nz(r.IpAddress), direction: nz(r.DeviceDirection), device_type: nz(r.DeviceType),
      location: nz(r.DeviceLocation), last_ping: realDate(r.LastPing), last_log_download: realDate(r.LastDl),
    })),
    ["essl_device_id", "device_name", "serial_number", "ip_address", "direction", "device_type", "location", "last_ping", "last_log_download"],
  );

  const employees = await esslSelect(`SELECT EmployeeId, EmployeeName, EmployeeCode, EmployeeCodeInDevice, Gender, Designation,
      CompanyId, DepartmentId, ${DT("DOJ")} AS DOJ, ${DT("DOR")} AS DOR, Status, ContactNo, Email,
      EmployementType, ${DT("EnrolledDate")} AS EnrolledDate, DeviceId, BLOODGROUP, Location FROM Employees`);
  summary.employees = await upsert(
    "essl_employees",
    employees.map((r) => ({
      essl_employee_id: r.EmployeeId, employee_name: nz(r.EmployeeName) ?? "",
      employee_code: nz(r.EmployeeCode) ?? "", device_code: nz(r.EmployeeCodeInDevice) ?? nz(r.EmployeeCode) ?? String(r.EmployeeId),
      gender: nz(r.Gender), designation: nz(r.Designation), essl_company_id: r.CompanyId, essl_department_id: r.DepartmentId,
      date_of_joining: realDate(r.DOJ)?.slice(0, 10), date_of_relieving: realDate(r.DOR)?.slice(0, 10),
      status: nz(r.Status), contact_no: nz(r.ContactNo), email: nz(r.Email),
      employment_type: nz(r.EmployementType), enrolled_date: realDate(r.EnrolledDate), enrolled_device_id: r.DeviceId ?? null,
      blood_group: nz(r.BLOODGROUP), location: nz(r.Location),
    })),
    ["essl_employee_id", "employee_name", "employee_code", "device_code", "gender", "designation", "essl_company_id",
      "essl_department_id", "date_of_joining", "date_of_relieving", "status", "contact_no", "email",
      "employment_type", "enrolled_date", "enrolled_device_id", "blood_group", "location"],
  );

  summary.device_users = await upsert(
    "essl_device_users",
    (await esslSelect(`SELECT DeviceUserId, DeviceId, EmployeeId, GroupId, AuthenticationMode, AccessLevel,
        ${DT("ExpiryDate")} AS ExpiryDate, ${DT("CreatedDate")} AS CreatedDate FROM DeviceUsers`)).map((r) => ({
      essl_device_user_id: r.DeviceUserId, essl_device_id: r.DeviceId, essl_employee_id: r.EmployeeId,
      group_id: r.GroupId ?? null, authentication_mode: nz(r.AuthenticationMode), access_level: nz(r.AccessLevel),
      expiry_date: realDate(r.ExpiryDate), created_date: realDate(r.CreatedDate),
    })),
    ["essl_device_user_id", "essl_device_id", "essl_employee_id", "group_id", "authentication_mode", "access_level", "expiry_date", "created_date"],
  );

  // ------------------------------------------------------------ raw punches (monthly tables from FROM month)
  const fromKey = Number(FROM.slice(0, 4)) * 100 + Number(FROM.slice(5, 7));
  const tables = (await esslSelect("SELECT name FROM sys.tables WHERE name LIKE 'DeviceLogs[_]%[_]%'"))
    .map((r) => r.name)
    .map((name) => {
      const m = name.match(/^DeviceLogs_(\d{1,2})_(\d{4})$/);
      return m ? { name, key: Number(m[2]) * 100 + Number(m[1]) } : null;
    })
    .filter((t) => t && t.key >= fromKey)
    .sort((a, b) => a.key - b.key);

  summary.punches = {};
  for (const { name } of tables) {
    const rows = await esslSelect(`SELECT d.DeviceLogId, d.UserId, ${DT("d.LogDate")} AS LogDate, d.DeviceId, d.Direction,
        ${DT("d.DownloadDate")} AS DownloadDate, e.EmployeeId
      FROM [${name}] d LEFT JOIN Employees e ON e.EmployeeCodeInDevice = d.UserId
      WHERE d.LogDate >= '${FROM}'`);
    summary.punches[name] = await upsert(
      "essl_punches",
      rows.filter((r) => nz(r.UserId) && r.LogDate).map((r) => ({
        source_table: name, device_log_id: r.DeviceLogId, device_code: nz(r.UserId), essl_employee_id: r.EmployeeId,
        punch_at: r.LogDate, punch_date: r.LogDate.slice(0, 10), essl_device_id: r.DeviceId,
        direction: nz(r.Direction), download_at: realDate(r.DownloadDate),
      })),
      ["source_table", "device_log_id", "device_code", "essl_employee_id", "punch_at", "punch_date", "essl_device_id", "direction", "download_at"],
    );
  }

  // ------------------------------------------------------------ eSSL calculated daily attendance
  const att = await esslSelect(`SELECT a.AttendanceLogId, CONVERT(varchar(10), a.AttendanceDate, 120) AS AttDate, a.EmployeeId,
      e.EmployeeCodeInDevice, a.InTime, a.OutTime, a.Duration, a.LateBy, a.EarlyBy, a.Status, a.StatusCode, a.ShiftId,
      a.WeeklyOff, a.Holiday, a.IsOnLeave, a.Present, a.Absent, CAST(a.PunchRecords AS nvarchar(2000)) AS PunchRecords
    FROM AttendanceLogs a LEFT JOIN Employees e ON e.EmployeeId = a.EmployeeId
    WHERE a.AttendanceDate >= '${FROM}'`);
  summary.daily_attendance = await upsert(
    "essl_daily_attendance",
    att.map((r) => ({
      essl_attendance_log_id: r.AttendanceLogId, attendance_date: r.AttDate, essl_employee_id: r.EmployeeId,
      device_code: nz(r.EmployeeCodeInDevice), in_time: realDate(nz(r.InTime)?.slice(0, 19)), out_time: realDate(nz(r.OutTime)?.slice(0, 19)),
      duration_min: Math.round(r.Duration || 0), late_by_min: r.LateBy, early_by_min: r.EarlyBy,
      status: nz(r.Status), status_code: nz(r.StatusCode), essl_shift_id: r.ShiftId, weekly_off: r.WeeklyOff,
      holiday: r.Holiday, on_leave: r.IsOnLeave, present: r.Present, absent: r.Absent, punch_records: nz(r.PunchRecords),
    })),
    ["essl_attendance_log_id", "attendance_date", "essl_employee_id", "device_code", "in_time", "out_time", "duration_min",
      "late_by_min", "early_by_min", "status", "status_code", "essl_shift_id", "weekly_off", "holiday", "on_leave",
      "present", "absent", "punch_records"],
  );

  // ------------------------------------------------------------ portal mapping (exact, unique name match only)
  const [auto] = await db.query(`
    INSERT INTO biometric_employee_mappings (org_id, biometric_employee_code, user_id, employee_name)
    SELECT ?, e.device_code, u.id, e.employee_name
    FROM apt_users u
    JOIN essl_employees e ON LOWER(TRIM(e.employee_name)) = LOWER(TRIM(u.user_name))
    WHERE (SELECT COUNT(*) FROM essl_employees e2 WHERE LOWER(TRIM(e2.employee_name)) = LOWER(TRIM(u.user_name))) = 1
      AND NOT EXISTS (SELECT 1 FROM biometric_employee_mappings m
                      WHERE m.org_id = ? AND (m.user_id = u.id OR UPPER(m.biometric_employee_code) = UPPER(e.device_code)))`,
    [ORG_ID, ORG_ID]);
  summary.new_mappings = auto.affectedRows;

  await db.query(`UPDATE essl_employees e
    LEFT JOIN biometric_employee_mappings m ON m.org_id = ? AND UPPER(m.biometric_employee_code) = UPPER(e.device_code)
    SET e.portal_user_id = m.user_id`, [ORG_ID]);
  await db.query(`UPDATE apt_org_members om
    JOIN biometric_employee_mappings m ON m.user_id = om.user_id AND m.org_id = om.org_id
    SET om.emp_code = m.biometric_employee_code
    WHERE om.emp_code IS NULL OR om.emp_code = ''`);

  // ------------------------------------------------------------ replay punches of mapped employees into portal attendance
  if (!args["no-portal"]) {
    const { processBiometricPunch } = await import("../services/biometric/processBiometricPunch.js");
    const [pending] = await db.query(`
      SELECT p.source_table, p.device_log_id, p.device_code, DATE_FORMAT(p.punch_at, '%Y-%m-%d %H:%i:%s') AS punch_at, p.essl_device_id
      FROM essl_punches p
      JOIN biometric_employee_mappings m ON m.org_id = ? AND UPPER(m.biometric_employee_code) = UPPER(p.device_code)
      WHERE p.punch_date >= ?
        AND NOT EXISTS (SELECT 1 FROM biometric_processed_punches b
                        WHERE b.org_id = ? AND b.source_table = p.source_table AND b.source_row_id = p.device_log_id)
      ORDER BY p.punch_at, p.device_log_id`, [ORG_ID, FROM, ORG_ID]);

    let imported = 0, skipped = 0, failed = 0;
    for (const p of pending) {
      await db.beginTransaction();
      try {
        const out = await processBiometricPunch(db, ORG_ID, {
          source_table: p.source_table, source_row_id: Number(p.device_log_id), employee_code: p.device_code,
          punch_at: p.punch_at, direction: "unknown", device_id: p.essl_device_id,
        });
        await db.query(
          `INSERT IGNORE INTO biometric_processed_punches (org_id, source_table, source_row_id, punch_fingerprint)
           VALUES (?, ?, ?, ?)`,
          [ORG_ID, p.source_table, p.device_log_id, `${p.source_table}|${p.device_log_id}|${p.device_code}`]);
        await db.commit();
        out?.skipped ? skipped++ : imported++;
      } catch (err) {
        await db.rollback();
        failed++;
        if (failed <= 5) console.error("punch failed", p.source_table, p.device_log_id, err.message);
      }
    }
    summary.portal_replay = { pending: pending.length, imported, skipped, failed };
  }

  await db.query("UPDATE essl_sync_runs SET finished_at = NOW(), summary = ? WHERE id = ?", [JSON.stringify(summary), run.insertId]);
  console.log(JSON.stringify(summary, null, 2));
} catch (err) {
  await db.query("UPDATE essl_sync_runs SET finished_at = NOW(), error = ? WHERE id = ?", [err.message, run.insertId]);
  console.error("SYNC FAILED:", err.message);
  process.exitCode = 1;
} finally {
  await essl.close();
  await db.end();
  process.exit(process.exitCode ?? 0);
}
