import { pool } from "../../db/connect.js";
import { POLICY_DEFAULTS, TIME_KEYS } from "./dayRule.js";

export * from "./dayRule.js";

/** The organization's attendance policy row, or null when it has none (older built-in rules apply). */
const cache = new Map();
export async function getPolicy(orgId) {
  const hit = cache.get(Number(orgId));
  if (hit && Date.now() - hit.at < 60_000) return hit.policy;
  let policy = null;
  try {
    const [[row]] = await pool.promise().query(
      `SELECT p.*, DATE_FORMAT(p.effective_from, '%Y-%m-%d') AS effective_from, s.lates_per_deduction, s.late_deduction_days
       FROM org_attendance_policy p LEFT JOIN payroll_settings s ON s.org_id = p.org_id WHERE p.org_id = ?`, [orgId]);
    if (row) {
      policy = { ...row };
      for (const k of TIME_KEYS) policy[k] = String(row[k] ?? POLICY_DEFAULTS[k]).slice(0, 5);
      policy.lates_per_absent = Number(row.lates_per_deduction ?? 3);
      policy.late_absent_days = Number(row.late_deduction_days ?? 1);
      delete policy.lates_per_deduction;
      delete policy.late_deduction_days;
    }
  } catch (err) {
    if (err.code !== "ER_NO_SUCH_TABLE") throw err; // before the policy tables exist
  }
  cache.set(Number(orgId), { at: Date.now(), policy });
  return policy;
}
