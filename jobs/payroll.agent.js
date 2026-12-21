import nodeCron from "node-cron";
import { pool } from "../db/connect.js";
import { generateRun, getRun, lastCompletedMonth } from "../services/payroll/payrollService.js";

/**
 * On the 1st of every month (02:00) calculate draft payslips for the month that just ended,
 * for every organization that has salary structures. HR then reviews and finalizes.
 * Also runs once at startup to catch a month missed while the server was off.
 */
const CRON_EXPRESSION = "0 2 1 * *";
let task = null;
let running = false;

export async function runPayrollForLastMonth({ onlyIfMissing = false } = {}) {
  if (running) return;
  running = true;
  try {
    const { year, month } = lastCompletedMonth();
    const [orgs] = await pool.promise().query("SELECT DISTINCT org_id FROM payroll_salary_structures");
    for (const { org_id: orgId } of orgs) {
      const run = await getRun(orgId, year, month);
      if (run?.status === "finalized" || (onlyIfMissing && run)) continue;
      const result = await generateRun(orgId, year, month, null);
      console.log(`[payroll] org ${orgId} ${year}-${month}: ${result.generated} payslips${result.failed.length ? `, ${result.failed.length} failed` : ""}`);
    }
  } catch (err) {
    console.error("[payroll] monthly run failed:", err.message);
  } finally {
    running = false;
  }
}

export function startPayrollAgent() {
  if (task) return;
  task = nodeCron.schedule(CRON_EXPRESSION, () => runPayrollForLastMonth());
  setTimeout(() => runPayrollForLastMonth({ onlyIfMissing: true }), 60_000);
}
