/**
 * First setup of shift based attendance: creates the tables, the three shifts the company uses and puts the departments on them.
 * Does nothing for an organization that already has shifts. After this, HR manages everything on the Shifts page.
 *   node scripts/setup-shifts.mjs [org_id] [from YYYY-MM-DD]
 */
import { pool } from "../db/connect.js";
import { ensureShiftSchema } from "../db/ensureShiftSchema.js";
import { assignShift, createShift } from "../services/shift/shiftSetup.js";

const orgId = Number(process.argv[2] || 1);
const from = process.argv[3] || "2026-12-01"; // the start of the company attendance policy
const SHIFTS = [
  { department: "Digital", shift_name: "Digital (Mon to Fri)", start_time: "09:30", end_time: "18:30", working_days: "MON,TUE,WED,THU,FRI" },
  { department: "Creative", shift_name: "Creative (Tue to Sat)", start_time: "09:30", end_time: "18:30", working_days: "TUE,WED,THU,FRI,SAT" },
  { department: "Accounts", shift_name: "Accounts (Mon to Fri)", start_time: "10:00", end_time: "18:30", working_days: "MON,TUE,WED,THU,FRI" },
];

try {
  await ensureShiftSchema();
  const db = pool.promise();
  const [[org]] = await db.query("SELECT owner_id FROM apt_organizations WHERE id = ?", [orgId]);
  const [[{ n }]] = await db.query("SELECT COUNT(*) n FROM attendance_shifts WHERE org_id = ?", [orgId]);
  if (!org) throw new Error(`Organization ${orgId} not found`);
  if (n) console.log(`Organization ${orgId} already has ${n} shifts: nothing changed.`);
  else for (const { department, ...shift } of SHIFTS) {
    const { id } = await createShift(orgId, org.owner_id, shift);
    const [[d]] = await db.query("SELECT id FROM org_departments WHERE org_id = ? AND department_name = ?", [orgId, department]);
    if (d) await assignShift(orgId, org.owner_id, { target: "department", ids: [d.id], shift_id: id, effective_from: from });
    console.log(`${shift.shift_name}: ${d ? `${department} department from ${from}` : `no ${department} department, not assigned`}`);
  }
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
} finally {
  pool.end();
  setTimeout(() => process.exit(), 200);
}
