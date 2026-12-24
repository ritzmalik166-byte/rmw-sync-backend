/**
 * One-time setup of the company attendance policy for an organization (MySQL only, never eSSL).
 *   node scripts/apply-company-policy.mjs --org=1 --from=2026-12-01 --apply
 * Backs up the affected tables to ../backups first. Without --apply it only shows what it would do.
 * Sets: the policy row, 6 casual leaves and 6 regularization tickets per person for 6 months, no short leave.
 */
import fs from "node:fs";
import mysql from "mysql2";
import { pool } from "../db/connect.js";
import { ensurePolicySchema } from "../db/ensurePolicySchema.js";

const arg = (k, d) => process.argv.find((a) => a.startsWith(`--${k}=`))?.split("=")[1] ?? d;
const ORG = Number(arg("org", 1));
const FROM = arg("from", "2026-12-01");
const APPLY = process.argv.includes("--apply");
const db = pool.promise();
const one = async (sql, p = []) => (await db.query(sql, p))[0][0];

try {
  if (!/^\d{4}-\d{2}-01$/.test(FROM)) throw new Error("--from must be the 1st of a month");
  const { until } = await one("SELECT DATE_FORMAT(DATE_SUB(DATE_ADD(?, INTERVAL 6 MONTH), INTERVAL 1 DAY), '%Y-%m-%d') AS until", [FROM]);
  const org = await one("SELECT id, owner_id FROM apt_organizations WHERE id = ?", [ORG]);
  const casual = await one("SELECT id FROM leave_types WHERE org_id = ? AND leave_type_name = 'Casual Leave'", [ORG]);
  const { n: members } = await one("SELECT COUNT(*) n FROM apt_org_members WHERE org_id = ? AND is_active = 1", [ORG]);
  const { n: shortUsed } = await one("SELECT (SELECT COUNT(*) FROM attendance WHERE attendance_status = 'short_leave') + (SELECT COUNT(*) FROM employee_leave WHERE leave_duration = 'short_leave') AS n");
  if (!org || !casual) throw new Error("Organization or its Casual Leave type not found");
  if (shortUsed) throw new Error(`${shortUsed} rows still use short leave; change them first`);
  console.log({ org: ORG, members, valid: `${FROM} to ${until}`, apply: APPLY });
  if (APPLY) {
    const dir = new URL("../../backups/", import.meta.url);
    fs.mkdirSync(dir, { recursive: true });
    const file = new URL(`before-attendance-policy-${new Date().toISOString().slice(0, 19).replace(/:/g, "-")}.sql`, dir);
    let sql = "SET FOREIGN_KEY_CHECKS=0;\n";
    for (const t of ["attendance", "employee_leave", "employee_leave_balance", "regularization_balance", "payroll_settings", "payroll_runs", "payroll_payslips"]) {
      const [[create]] = await db.query("SHOW CREATE TABLE ??", [t]);
      const [rows] = await db.query("SELECT * FROM ??", [t]);
      sql += `-- ${t}: ${rows.length} rows. Original structure:\n${create["Create Table"].replace(/^/gm, "-- ")}\n`;
      for (const r of rows) sql += mysql.format("REPLACE INTO ?? SET ?;\n", [t, r]);
      console.log("backed up", t, rows.length);
    }
    fs.writeFileSync(file, `${sql}SET FOREIGN_KEY_CHECKS=1;\n`);
    console.log("backup:", file.pathname);

    await ensurePolicySchema();
    await db.query("ALTER TABLE attendance MODIFY attendance_status ENUM('present','absent','half_day','late') DEFAULT 'absent'");
    await db.query("ALTER TABLE employee_leave MODIFY leave_duration ENUM('half_day','full_day') DEFAULT NULL");

    const conn = await db.getConnection();
    try {
      await conn.beginTransaction();
      await conn.query(
        `INSERT INTO org_attendance_policy (org_id, effective_from, leave_type_id) VALUES (?, ?, ?)
         ON DUPLICATE KEY UPDATE effective_from = VALUES(effective_from), leave_type_id = VALUES(leave_type_id)`, [ORG, FROM, casual.id]);
      const [leaves] = await conn.query(
        `UPDATE employee_leave_balance b JOIN apt_org_members m ON m.user_id = b.user_id AND m.org_id = b.org_id AND m.is_active = 1
         SET b.total_leaves = 6, b.remaining_leaves = GREATEST(0, 6 - b.used_leaves), b.valid_from = ?, b.valid_to = ?
         WHERE b.org_id = ? AND b.leave_type_id = ?`, [FROM, until, ORG, casual.id]);
      const [tickets] = await conn.query(
        `INSERT INTO regularization_balance (user_id, org_id, balance, used, assigned_by, valid_from, valid_to)
         SELECT m.user_id, m.org_id, 6, 0, ?, ?, ? FROM apt_org_members m WHERE m.org_id = ? AND m.is_active = 1
         ON DUPLICATE KEY UPDATE balance = 6, valid_from = VALUES(valid_from), valid_to = VALUES(valid_to)`, [org.owner_id, FROM, until, ORG]);
      if (leaves.affectedRows < members) throw new Error(`Only ${leaves.affectedRows} of ${members} leave balances found`);
      await conn.commit();
      console.log("committed", { leaves: leaves.affectedRows, tickets: tickets.affectedRows });
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
    const [check] = await db.query(
      `SELECT 'casual leave' AS what, COUNT(*) people, MIN(remaining_leaves) min_left, MAX(remaining_leaves) max_left, DATE_FORMAT(MIN(valid_from),'%Y-%m-%d') f, DATE_FORMAT(MAX(valid_to),'%Y-%m-%d') t FROM employee_leave_balance WHERE org_id = ?
       UNION ALL SELECT 'tickets', COUNT(*), MIN(balance - used), MAX(balance - used), DATE_FORMAT(MIN(valid_from),'%Y-%m-%d'), DATE_FORMAT(MAX(valid_to),'%Y-%m-%d') FROM regularization_balance WHERE org_id = ?`, [ORG, ORG]);
    console.table(check);
  }
} catch (err) {
  console.error("FAILED:", err.message);
  process.exitCode = 1;
} finally {
  process.exit(); // db/connect.js keeps a connection open
}
