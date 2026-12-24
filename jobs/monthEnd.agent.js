import nodeCron from "node-cron";
import { pool } from "../db/connect.js";
import { getOrComputePayslip, isMonthComplete } from "../services/payroll/payrollService.js";
import { getPolicy } from "../services/policy/attendancePolicy.js";
import { autoSettle, createSettlements, emailPendingSettlements, renewCycles } from "../services/policy/lateSettlement.js";

/**
 * Every evening at 20:30 and shortly after start (so a server that was off catches up):
 *   last day of the month  -> alert everyone whose lates became leave (bell, attendance page, email)
 *   first days after       -> follow corrections; once the time to choose is over, settle automatically
 *   any day                -> renew 6-month leave and ticket cycles that ended
 */
const CRON_EXPRESSION = "30 20 * * *";
let task = null;
let running = false;

export async function runMonthEnd(now = new Date(), { evening = true } = {}) {
  if (running) return;
  running = true;
  try {
    const [orgs] = await pool.promise().query("SELECT org_id FROM org_attendance_policy");
    for (const { org_id: orgId } of orgs) {
      const policy = await getPolicy(orgId);
      const lastDay = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
      let period = null;
      if (now.getDate() === lastDay && evening) period = { year: now.getFullYear(), month: now.getMonth() + 1 };
      else if (now.getDate() <= policy.decision_days + 1) {
        const prev = new Date(now.getFullYear(), now.getMonth() - 1, 1);
        period = { year: prev.getFullYear(), month: prev.getMonth() + 1 };
      }
      if (period) {
        const stats = await createSettlements(orgId, period.year, period.month);
        console.log(`[month-end] org ${orgId} ${period.year}-${period.month}:`, JSON.stringify(stats), JSON.stringify(await emailPendingSettlements(orgId)));
      }
      for (const s of await autoSettle(orgId)) {
        if (isMonthComplete(s.period_year, s.period_month)) await getOrComputePayslip(orgId, s.user_id, s.period_year, s.period_month).catch((e) => console.error("[month-end] payslip:", e.message));
      }
      await renewCycles(orgId);
    }
  } catch (err) {
    console.error("[month-end] failed:", err.message);
  } finally {
    running = false;
  }
}

export function startMonthEndAgent() {
  if (task) return;
  task = nodeCron.schedule(CRON_EXPRESSION, () => runMonthEnd());
  // after a restart on the last day, wait for the evening run: the working day is not over yet
  setTimeout(() => runMonthEnd(new Date(), { evening: new Date().getHours() >= 20 }), 30_000);
}
