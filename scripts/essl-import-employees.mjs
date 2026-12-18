/**
 * Create portal users for every eSSL employee (from the MySQL mirror essl_employees,
 * filled by essl-sync-to-mysql.mjs). Follows the app's registration flow:
 *   apt_users -> apt_user_roles (role "employee") -> apt_org_members (emp_code)
 * plus biometric_employee_mappings so punches become attendance.
 *
 * eSSL has no email/phone, so dummy values are generated:
 *   email = <machine code>@rmw.local, phone = 90000<eSSL id>, password = random (bcrypt-hashed).
 * Plain credentials are written ONLY to the output txt file.
 *
 *   node scripts/essl-import-employees.mjs [--out=../employee_login_credentials.txt]
 * Safe to re-run: employees already mapped are skipped.
 */
import dotenv from "dotenv";
import path from "path";
import fs from "fs";
import crypto from "crypto";
import { fileURLToPath } from "url";
import bcrypt from "bcryptjs";
import mysql from "mysql2/promise";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
dotenv.config({ path: path.join(root, ".env") });
const env = (k) => String(process.env[k] ?? "").trim();
const outArg = process.argv.find((a) => a.startsWith("--out="));
const OUT = path.resolve(root, outArg ? outArg.slice(6) : "../employee_login_credentials.txt");
const ORG_ID = Number(env("BIOMETRIC_DEFAULT_ORG_ID") || 1);

const db = await mysql.createConnection({
  host: env("DB_HOST"), port: Number(env("DB_PORT") || 3306), user: env("DB_USER"),
  password: env("DB_PASSWORD"), database: env("DB_NAME"), dateStrings: true,
});

function randomPassword() {
  const sets = ["ABCDEFGHJKLMNPQRSTUVWXYZ", "abcdefghijkmnpqrstuvwxyz", "23456789", "@#$!"];
  const all = sets.join("");
  const chars = sets.map((s) => s[crypto.randomInt(s.length)]);
  while (chars.length < 10) chars.push(all[crypto.randomInt(all.length)]);
  for (let i = chars.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join("");
}

// 1. "employee" role for the org
let [[role]] = await db.query("SELECT id FROM apt_roles WHERE org_id = ? AND role_name = 'employee' LIMIT 1", [ORG_ID]);
if (!role) {
  const [r] = await db.query("INSERT INTO apt_roles (role_name, org_id) VALUES ('employee', ?)", [ORG_ID]);
  role = { id: r.insertId };
  console.log(`Created role "employee" (id ${role.id})`);
}

// 2. eSSL employees that are not yet linked to a portal user
const [pending] = await db.query(`
  SELECT e.essl_employee_id, e.employee_name, e.employee_code, e.device_code, e.designation
  FROM essl_employees e
  WHERE NOT EXISTS (SELECT 1 FROM biometric_employee_mappings m
                    WHERE m.org_id = ? AND UPPER(m.biometric_employee_code) = UPPER(e.device_code))
    AND NOT EXISTS (SELECT 1 FROM apt_org_members om
                    WHERE om.org_id = ? AND UPPER(om.emp_code) = UPPER(e.device_code))
  ORDER BY e.essl_employee_id`, [ORG_ID, ORG_ID]);

const created = [];
const errors = [];
for (const e of pending) {
  const code = e.device_code.trim().toUpperCase();
  let local = code.toLowerCase().replace(/[^a-z0-9._-]/g, "") || `emp${e.essl_employee_id}`;
  let email = `${local}@rmw.local`;
  const [[taken]] = await db.query("SELECT id FROM apt_users WHERE user_email = ?", [email]);
  if (taken) email = `${local}.${e.essl_employee_id}@rmw.local`;
  const phone = `90000${String(e.essl_employee_id).padStart(5, "0")}`.slice(0, 15);
  const password = randomPassword();
  const name = e.employee_name.trim() || code;

  await db.beginTransaction();
  try {
    const hash = await bcrypt.hash(password, 10);
    const [u] = await db.query(
      "INSERT INTO apt_users (user_name, user_email, user_password, user_phone) VALUES (?, ?, ?, ?)",
      [name, email, hash, phone]);
    const userId = u.insertId;
    await db.query("INSERT INTO apt_user_roles (user_id, role_id, org_id) VALUES (?, ?, ?)", [userId, role.id, ORG_ID]);
    await db.query("INSERT INTO apt_org_members (user_id, org_id, emp_code, is_active) VALUES (?, ?, ?, 1)", [userId, ORG_ID, code]);
    await db.query(
      "INSERT INTO biometric_employee_mappings (org_id, biometric_employee_code, user_id, employee_name) VALUES (?, ?, ?, ?)",
      [ORG_ID, code, userId, name]);
    await db.query("UPDATE essl_employees SET portal_user_id = ? WHERE essl_employee_id = ?", [userId, e.essl_employee_id]);
    await db.commit();
    created.push({ userId, esslId: e.essl_employee_id, name, code, email, phone, password });
  } catch (err) {
    await db.rollback();
    errors.push(`${code} (${name}): ${err.message}`);
  }
}

// 3. credentials file (appends a new section on every run so earlier passwords are never lost)
const [existing] = await db.query(`
  SELECT u.id, u.user_name, u.user_email, u.user_phone, m.biometric_employee_code code
  FROM biometric_employee_mappings m JOIN apt_users u ON u.id = m.user_id
  WHERE m.org_id = ? ORDER BY u.id`, [ORG_ID]);
const newIds = new Set(created.map((c) => c.userId));
const pad = (s, n) => String(s ?? "").padEnd(n);
const line = "=".repeat(118);
let txt = `${line}\n EMPLOYEE LOGIN CREDENTIALS - imported from eSSL biometric (${new Date().toLocaleString("en-IN")})\n${line}\n`;
txt += ` Organization id : ${ORG_ID}   Role: employee   Portal login: email + password below\n`;
txt += ` Emails (@rmw.local) and phone numbers (90000xxxxx) are DUMMY placeholders - replace with real ones in the portal.\n`;
txt += ` CONFIDENTIAL: plain-text passwords. Hand out, ask employees to change them, then delete this file.\n${line}\n`;
txt += ` ${pad("#", 4)}${pad("Name", 26)}${pad("Emp/Machine code", 18)}${pad("Email (login)", 30)}${pad("Phone", 13)}Password\n`;
txt += ` ${"-".repeat(116)}\n`;
created.forEach((c, i) => {
  txt += ` ${pad(i + 1, 4)}${pad(c.name, 26)}${pad(c.code, 18)}${pad(c.email, 30)}${pad(c.phone, 13)}${c.password}\n`;
});
const others = existing.filter((x) => !newIds.has(x.id));
if (others.length) {
  txt += `\n Already existed before this run (password unchanged, not shown):\n`;
  for (const x of others) txt += `   - ${pad(x.user_name, 24)}${pad(x.code, 18)}${pad(x.user_email, 30)}${x.user_phone}\n`;
}
if (errors.length) txt += `\n Errors:\n${errors.map((e) => `   - ${e}`).join("\n")}\n`;
txt += `\n Created this run: ${created.length}   Errors: ${errors.length}   Total mapped employees: ${existing.length}\n${line}\n\n`;
if (created.length || errors.length) fs.appendFileSync(OUT, txt, "utf8");

console.log(JSON.stringify({ pending: pending.length, created: created.length, errors: errors.length, totalMapped: existing.length, file: OUT }));
if (errors.length) console.log(errors.slice(0, 5).join("\n"));
await db.end();
