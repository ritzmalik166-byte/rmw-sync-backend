/**
 * Give every active employee a DUMMY monthly gross salary between ₹20,000 and ₹1,50,000 (rounded to ₹500),
 * split the Indian way (Basic 50%, HRA 40% of basic, conveyance, medical, special allowance), with EPF on.
 *
 *   node scripts/payroll-seed-dummy-salaries.mjs                 # only employees without a structure
 *   node scripts/payroll-seed-dummy-salaries.mjs --force         # re-assign everyone
 *   node scripts/payroll-seed-dummy-salaries.mjs --from=2026-05-01 --org=1
 *
 * Amounts are deterministic per user id, so re-running gives the same salaries.
 * Writes only to the local MySQL portal database.
 */
import { pool } from "../db/connect.js";
import { ensurePayrollSchema } from "../db/ensurePayrollSchema.js";
import { saveStructure, getSettings } from "../services/payroll/payrollService.js";

const args = Object.fromEntries(process.argv.slice(2).map((a) => {
  const [k, v] = a.replace(/^--/, "").split("=");
  return [k, v ?? true];
}));
const orgId = Number(args.org || process.env.BIOMETRIC_DEFAULT_ORG_ID || 1);
const effectiveFrom = /^\d{4}-\d{2}-\d{2}$/.test(String(args.from)) ? String(args.from) : "2026-05-01";
const force = Boolean(args.force);
const MIN = 20000;
const MAX = 150000;

// mulberry32 — small deterministic PRNG seeded by user id
function rand(seed) {
  let t = (seed + 0x6d2b79f5) >>> 0;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

const db = pool.promise();
await ensurePayrollSchema();
await getSettings(orgId);
const [[owner]] = await db.query("SELECT owner_id FROM apt_organizations WHERE id = ?", [orgId]);
const [members] = await db.query(
  `SELECT m.user_id, u.user_name, (SELECT COUNT(*) FROM payroll_salary_structures s WHERE s.org_id = m.org_id AND s.user_id = m.user_id) has_structure
   FROM apt_org_members m JOIN apt_users u ON u.id = m.user_id WHERE m.org_id = ? AND m.is_active = 1 ORDER BY m.user_id`,
  [orgId],
);

let created = 0;
let skipped = 0;
const buckets = { "20k-50k": 0, "50k-100k": 0, "100k-150k": 0 };
for (const m of members) {
  if (m.has_structure && !force) {
    skipped += 1;
    continue;
  }
  const gross = Math.round((MIN + rand(m.user_id * 7919) * (MAX - MIN)) / 500) * 500;
  await saveStructure(orgId, m.user_id, {
    split_mode: "auto",
    monthly_gross: gross,
    effective_from: effectiveFrom,
    pf_enabled: 1,
    pf_wage_mode: "ceiling",
    remarks: "Dummy salary (seed script)",
  }, owner?.owner_id ?? null);
  created += 1;
  buckets[gross < 50000 ? "20k-50k" : gross < 100000 ? "50k-100k" : "100k-150k"] += 1;
}

const [[tot]] = await db.query(
  `SELECT COUNT(*) n, MIN(monthly_gross) min_g, MAX(monthly_gross) max_g, ROUND(AVG(monthly_gross)) avg_g
   FROM payroll_salary_structures WHERE org_id = ?`,
  [orgId],
);
console.log(`Org ${orgId}: ${created} structures saved (effective ${effectiveFrom}), ${skipped} skipped (already had one).`);
console.log("Distribution of new salaries:", buckets);
console.log(`All structures: ${tot.n}, gross ₹${tot.min_g} – ₹${tot.max_g}, average ₹${tot.avg_g}`);
process.exit(0);
