/**
 * Put the salary rules of RMW_Salary_Calculator.xlsx into the database (December 2026):
 *   settings        basic 50.558% of gross, HRA half of the rest, no conveyance / medical, PF limit 25,000, no TDS / professional tax
 *   salaries        every salary is split again; the monthly gross stays the same
 *   open payslips   recalculated. Finalized months never change.
 *
 *   node scripts/apply-salary-rules.mjs            # only shows what would change
 *   node scripts/apply-salary-rules.mjs --apply    # saves a backup file, then writes
 *   --org=1  --backup-dir=../backups
 */
import fs from "node:fs";
import path from "node:path";
import { pool } from "../db/connect.js";
import { ensurePayrollSchema } from "../db/ensurePayrollSchema.js";
import { DEFAULT_SETTINGS } from "../services/payroll/payrollCalculator.js";
import { buildStructure, generateRun, getOrComputePayslip, getSettings } from "../services/payroll/payrollService.js";

const args = Object.fromEntries(process.argv.slice(2).map((a) => { const [k, v] = a.replace(/^--/, "").split("="); return [k, v ?? true]; }));
const orgId = Number(args.org || 1);
const apply = Boolean(args.apply);
const RULES = Object.fromEntries(["basic_pct", "hra_pct_of_rest", "conveyance_fixed", "medical_fixed", "pf_wage_ceiling", "tds_enabled", "pt_enabled", "pt_monthly_amount"].map((k) => [k, DEFAULT_SETTINGS[k]]));
const PARTS = ["basic", "hra", "conveyance", "medical", "special_allowance"];

const db = pool.promise();
const [[{ name }]] = await db.query("SELECT DATABASE() AS name");
console.log(`Database ${name}, organization ${orgId}, ${apply ? "WRITING" : "dry run"}`);
if (apply) await ensurePayrollSchema();
const settings = { ...(await getSettings(orgId)), ...RULES };

const [salaries] = await db.query("SELECT * FROM payroll_salary_structures WHERE org_id = ? ORDER BY user_id, effective_from", [orgId]);
const [slips] = await db.query("SELECT * FROM payroll_payslips WHERE org_id = ? AND status = 'draft'", [orgId]);
const changes = salaries.map((row) => {
  const gross = Number(row.monthly_gross);
  // a salary set part by part keeps its basic and HRA; conveyance and medical move into the special allowance
  const input = row.split_mode === "custom"
    ? { ...row, conveyance: 0, medical: 0, special_allowance: Number(row.special_allowance) + Number(row.conveyance) + Number(row.medical) }
    : { ...row, monthly_gross: gross };
  const { structure } = buildStructure(input, settings);
  if (structure.monthly_gross !== Math.round(gross)) throw new Error(`Salary ${row.id}: the gross would change from ${gross} to ${structure.monthly_gross}`);
  return { row, structure };
});
const sum = (get) => changes.reduce((a, c) => a + Number(get(c)), 0);
console.table(PARTS.map((k) => ({ part: k, before: sum((c) => c.row[k]), after: sum((c) => c.structure[k]) })));
console.log(`${changes.length} salaries, total gross ${sum((c) => c.row.monthly_gross)} (unchanged); ${slips.length} open payslips`);

if (apply) {
  const [oldSettings] = await db.query("SELECT * FROM payroll_settings WHERE org_id = ?", [orgId]);
  const [legacy] = await db.query("SELECT * FROM employee_salary WHERE org_id = ?", [orgId]);
  const [runs] = await db.query("SELECT * FROM payroll_runs WHERE org_id = ?", [orgId]);
  const dir = path.resolve(String(args["backup-dir"] || "../backups"));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `salary-rules-before-${name}-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  fs.writeFileSync(file, JSON.stringify({ payroll_settings: oldSettings, payroll_salary_structures: salaries, employee_salary: legacy, payroll_runs: runs, payroll_payslips: slips }), { mode: 0o600, flag: "wx" });
  console.log(`Backup: ${file}`);

  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    await conn.query("UPDATE payroll_settings SET ? WHERE org_id = ?", [RULES, orgId]);
    for (const { row, structure: s } of changes) {
      await conn.query("UPDATE payroll_salary_structures SET ? WHERE id = ?", [{ ...Object.fromEntries(PARTS.map((k) => [k, s[k]])), monthly_ctc: s.monthly_ctc }, row.id]);
    }
    // the older table holds the salary in force today
    await conn.query(
      `UPDATE employee_salary e JOIN payroll_salary_structures s ON s.org_id = e.org_id AND s.user_id = e.employee_id
         AND s.effective_from = (SELECT MAX(x.effective_from) FROM payroll_salary_structures x WHERE x.org_id = s.org_id AND x.user_id = s.user_id AND x.effective_from <= CURDATE())
       SET e.basic_salary = s.basic, e.house_rent_allowance = s.hra, e.special_allowance = s.special_allowance, e.convey = 0
       WHERE e.org_id = ?`, [orgId]);
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }

  const done = new Set();
  for (const run of runs.filter((r) => r.status !== "finalized")) {
    const { generated, failed } = await generateRun(orgId, run.period_year, run.period_month, run.generated_by);
    done.add(`${run.period_year}-${run.period_month}`);
    console.log(`${run.period_year}-${run.period_month}: ${generated} payslips recalculated, ${failed.length} failed`);
  }
  for (const s of slips.filter((x) => !done.has(`${x.period_year}-${x.period_month}`))) await getOrComputePayslip(orgId, s.user_id, s.period_year, s.period_month);
}
await pool.end?.();
process.exit(0);
