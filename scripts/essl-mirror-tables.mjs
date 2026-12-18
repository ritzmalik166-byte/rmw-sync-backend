/**
 * Full mirror of eSSL tables into MySQL, every column as-is (eSSL is READ-ONLY, SELECT only),
 * plus mapping columns that link each row to the portal employee:
 *   essl_employee_id, device_code, portal_user_id  (via essl_employees, filled by essl-sync-to-mysql.mjs)
 *
 *   node scripts/essl-mirror-tables.mjs                       # all configured tables
 *   node scripts/essl-mirror-tables.mjs EmployeesBio          # just one
 * Safe to re-run (upsert by eSSL primary key).
 */
import dotenv from "dotenv";
import path from "path";
import { fileURLToPath } from "url";
import sql from "mssql";
import mysql from "mysql2/promise";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
dotenv.config({ path: path.join(root, ".env") });
const env = (k) => String(process.env[k] ?? "").trim();

// source table -> mysql table, primary key, and how rows link to an employee
const TABLES = {
  EmployeesBio: { target: "essl_employees_bio", pk: "EmployeeBioId", link: { by: "id", col: "EmployeeId" } },
  AttendanceLogs: { target: "essl_attendance_logs", pk: "AttendanceLogId", link: { by: "id", col: "EmployeeId" } },
  AttendanceAll: { target: "essl_attendance_all", pk: "ID", link: { by: "code", col: "EMP_CODE" } },
};
const only = process.argv.slice(2);
const selected = Object.entries(TABLES).filter(([name]) => !only.length || only.includes(name));
if (!selected.length) throw new Error(`Unknown table. Choose from: ${Object.keys(TABLES).join(", ")}`);

const essl = await sql.connect({
  server: env("BIOMETRIC_DB_HOST"), port: Number(env("BIOMETRIC_DB_PORT") || 1433), database: env("BIOMETRIC_DB_NAME"),
  user: env("BIOMETRIC_DB_USER"), password: env("BIOMETRIC_DB_PASSWORD"),
  options: { encrypt: false, trustServerCertificate: true }, requestTimeout: 300_000,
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
  password: env("DB_PASSWORD"), database: env("DB_NAME"), dateStrings: true,
});

/** SQL Server column -> { mysql type, select expression } (datetimes as text to keep wall-clock exactly). */
function mapColumn(c) {
  const n = `[${c.name}]`;
  const chars = c.type.startsWith("n") ? c.max_length / 2 : c.max_length;
  switch (c.type) {
    case "int": return { type: "INT", expr: n };
    case "bigint": return { type: "BIGINT", expr: n };
    case "smallint": case "tinyint": return { type: "SMALLINT", expr: n };
    case "bit": return { type: "TINYINT(1)", expr: n };
    case "float": case "real": return { type: "DOUBLE", expr: n };
    case "decimal": case "numeric": case "money": return { type: "DECIMAL(19,4)", expr: n };
    case "datetime": case "datetime2": case "smalldatetime":
      return { type: "DATETIME", expr: `CONVERT(varchar(19), ${n}, 120) AS ${n}` };
    case "date": return { type: "DATE", expr: `CONVERT(varchar(10), ${n}, 120) AS ${n}` };
    case "ntext": case "text": return { type: "MEDIUMTEXT", expr: `CAST(${n} AS nvarchar(max)) AS ${n}` };
    case "image": case "varbinary": case "binary": return { type: "LONGBLOB", expr: n };
    case "nvarchar": case "varchar": case "nchar": case "char":
      if (c.max_length === -1 || chars > 2000) return { type: "MEDIUMTEXT", expr: n };
      return { type: `VARCHAR(${Math.max(chars, 1)})`, expr: n };
    default: return { type: "MEDIUMTEXT", expr: `CAST(${n} AS nvarchar(max)) AS ${n}` };
  }
}

const summary = {};
for (const [source, cfg] of selected) {
  const cols = await esslSelect(`SELECT c.name, ty.name AS type, c.max_length FROM sys.columns c
    JOIN sys.types ty ON ty.user_type_id = c.user_type_id WHERE c.object_id = OBJECT_ID('${source}') ORDER BY c.column_id`);
  const mapped = cols.map((c) => ({ name: c.name, ...mapColumn(c) }));
  const q = (name) => `\`${name}\``;

  await db.query(`CREATE TABLE IF NOT EXISTS ${q(cfg.target)} (
    ${mapped.map((c) => `${q(c.name)} ${c.type} NULL`).join(",\n    ")},
    essl_employee_id INT NULL, device_code VARCHAR(100) NULL, portal_user_id INT NULL,
    synced_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (${q(cfg.pk)}),
    KEY idx_${cfg.target}_emp (essl_employee_id), KEY idx_${cfg.target}_user (portal_user_id)
  ) COMMENT='Mirror of eSSL ${source} (read-only source)'`);

  // page through by primary key
  let last = -1, total = 0;
  const names = mapped.map((c) => c.name);
  for (;;) {
    const rows = await esslSelect(`SELECT TOP (2000) ${mapped.map((c) => c.expr).join(", ")}
      FROM [${source}] WHERE [${cfg.pk}] > ${last} ORDER BY [${cfg.pk}]`);
    if (!rows.length) break;
    // small chunks: bio templates are large and XAMPP's max_allowed_packet is 1 MB
    for (let i = 0; i < rows.length; i += 100) {
      await db.query(
        `INSERT INTO ${q(cfg.target)} (${names.map(q).join(", ")}) VALUES ?
         ON DUPLICATE KEY UPDATE ${names.filter((n) => n !== cfg.pk).map((n) => `${q(n)}=VALUES(${q(n)})`).join(", ")}`,
        [rows.slice(i, i + 100).map((r) => names.map((n) => r[n] ?? null))]);
    }
    total += rows.length;
    last = rows[rows.length - 1][cfg.pk];
    if (rows.length < 2000) break;
  }

  // map to employees
  const join = cfg.link.by === "id"
    ? `e.essl_employee_id = t.${q(cfg.link.col)}`
    : `UPPER(e.device_code) = UPPER(t.${q(cfg.link.col)})`;
  await db.query(`UPDATE ${q(cfg.target)} t LEFT JOIN essl_employees e ON ${join}
    SET t.essl_employee_id = e.essl_employee_id, t.device_code = e.device_code, t.portal_user_id = e.portal_user_id`);
  const [[m]] = await db.query(`SELECT COUNT(*) n, SUM(portal_user_id IS NOT NULL) mapped, COUNT(DISTINCT portal_user_id) users FROM ${q(cfg.target)}`);
  summary[source] = { mysql_table: cfg.target, columns: mapped.length, fetched: total, rows: m.n, mapped_to_portal_user: Number(m.mapped), employees: m.users };
}

console.log(JSON.stringify(summary, null, 2));
await essl.close();
await db.end();
