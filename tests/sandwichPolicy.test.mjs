// Works on a real database, so only on a throwaway copy:
//   DB_NAME=<copy ending in _test> node --test --test-force-exit tests/sandwichPolicy.test.mjs
import test, { before } from "node:test";
import assert from "node:assert/strict";

const skip = !String(process.env.DB_NAME ?? "").endsWith("_test") && "needs a database whose name ends in _test";
const ORG = 1;
let pool, sw, pay, shift, pdf, portal, owner, month, rules, person, monday;
const all = async (sql, ...p) => (await pool.promise().query(sql, p))[0];
const pad = (n) => String(n).padStart(2, "0");

async function call(fn, req = {}) {
  const out = { status: 200 };
  const res = { status(s) { out.status = s; return res; }, json(b) { out.body = b; return res; }, setHeader() {} };
  await fn({ org_id: ORG, user: { user_id: owner }, query: {}, body: {}, params: {}, ...req }, res);
  return out;
}
const refused = (promise, status) => assert.rejects(promise, (e) => e.status === status);

before(async () => {
  if (skip) return;
  ({ pool } = await import("../db/connect.js"));
  const { ensureSandwichSchema } = await import("../db/ensureSandwichSchema.js");
  await ensureSandwichSchema();
  await ensureSandwichSchema(); // a second start changes nothing
  sw = await import("../services/policy/sandwichPolicy.js");
  pay = await import("../services/payroll/payrollService.js");
  shift = await import("../services/shift/shiftReports.js");
  pdf = await import("../services/payroll/payslipPdf.js");
  portal = await import("../controllers/employee.portal.controller.js");
  rules = (await import("../services/policy/sandwichRules.js")).RULE_DEFAULTS;
  await all("DELETE FROM org_sandwich_policy WHERE org_id = ?", ORG);
  [{ owner }] = await all("SELECT owner_id AS owner FROM apt_organizations WHERE id = ?", ORG);
  month = pay.lastCompletedMonth();
});

test("sandwich policy", { skip }, async (t) => {
  const from = `${month.year}-${pad(month.month)}-01`;
  let plain;

  await t.test("without a policy nothing is shown and nothing changes", async () => {
    assert.equal(await sw.monthSandwiches(ORG, [owner], month), null);
    const r = await sw.report(ORG, month);
    assert.deepEqual([r.in_force, r.people.length], [false, 0]);
    const tried = await sw.report(ORG, month, rules);
    assert.equal(tried.in_force, true);
    assert.ok(tried.people.length > 0, "somebody missed a day next to a break");
    assert.equal((await sw.getVersions(ORG)).length, 0); // trying out saves nothing
    person = tried.people.find((p) => p.amount > 0 && p.items.some((s) => s.days === 2));
    assert.ok(person);
    monday = person.items.find((s) => s.days === 2).absent_on[0];
    plain = await pay.computePayslip(ORG, person.user_id, month.year, month.month);
    assert.equal(plain.sandwich_days, 0);
    assert.equal(plain.attendance.sandwiches, null);
  });

  await t.test("saving: checks, versions and the months to recalculate", async () => {
    await refused(sw.saveVersion(ORG, owner, { ...rules, effective_from: "2026-02-31" }), 400);
    await refused(sw.saveVersion(ORG, owner, { ...rules, effective_from: from, exempt_user_ids: [99999999] }), 400);
    const saved = await sw.saveVersion(ORG, owner, { ...rules, effective_from: from });
    assert.equal(saved.current.policy_name, rules.policy_name);
    assert.ok(saved.recalculate.some((m) => m.year === month.year && m.month === month.month));
    assert.equal(saved.versions.length, 1);
    await sw.saveVersion(ORG, owner, { ...rules, effective_from: from, policy_name: "Our rule" }); // the same day again
    const versions = await sw.getVersions(ORG);
    assert.deepEqual([versions.length, versions[0].policy_name, versions[0].day_value], [1, "Our rule", 1]);
    await refused(sw.deleteVersion(ORG, owner, versions[0].id), 409);
  });

  await t.test("payslip, tracker, employee pages and HR list agree", async () => {
    const slip = await pay.computePayslip(ORG, person.user_id, month.year, month.month);
    assert.equal(slip.sandwich_days, person.days);
    assert.ok(Math.abs(slip.lop_days - Math.min(plain.lop_days + person.days, slip.pay_basis_days)) < 0.01, `${plain.lop_days} + ${person.days} = ${slip.lop_days}`);
    assert.ok(slip.net_pay < plain.net_pay);
    const report = await sw.report(ORG, month);
    assert.equal(report.people.find((p) => p.user_id === person.user_id).days, slip.sandwich_days);
    const { body } = await call(portal.getEmployeeMonthAttendance, { query: { year: month.year, month: month.month }, subject_user_id: person.user_id });
    assert.equal(body.data.sandwich.days, slip.sandwich_days);
    assert.equal(body.data.sandwich.rules.exempt_user_ids, undefined);
    const byShift = await shift.salaryOf(ORG, person.user_id, { year: month.year, month: month.month });
    assert.ok(Array.isArray(byShift.slip.attendance.sandwiches));
    const home = await call(portal.getEmployeeDashboard, { subject_user_id: person.user_id, user: { user_id: person.user_id } });
    assert.equal(home.status, 200);
    assert.ok(home.body.data.month.sandwich.rules);
    const page = await call(portal.getEmployeeRules, { subject_user_id: person.user_id });
    assert.equal(page.body.data.sandwich.policy_name, "Our rule");
    const list = await sw.addToManageList(ORG, { selected_date: from, employees_attendance_data: [{ employee_id: person.user_id }] });
    assert.equal(list.employees_attendance_data[0].total_sandwich_days, slip.sandwich_days);
    const last = `${from.slice(0, 8)}${new Date(month.year, month.month, 0).getDate()}`;
    assert.equal(await sw.sandwichDaysBetween(ORG, person.user_id, from, last), slip.sandwich_days);
  });

  await t.test("a leave approved in time takes the sandwich away, a late one does not", async () => {
    const other = person.items.reduce((n, s) => n + s.days, 0) - 2;
    const [type] = await all("SELECT * FROM employee_leave WHERE org_id = ? LIMIT 1", ORG);
    assert.ok(type, "a leave to copy");
    const { id: _id, ...copy } = type;
    const before = new Date(`${monday}T10:00:00`); before.setDate(before.getDate() - 4);
    const { insertId } = await all("INSERT INTO employee_leave SET ?", { ...copy, user_id: person.user_id, start_date: monday, end_date: monday, leave_duration: "full_day", leave_status: "approved", created_at: before, updated_at: before });
    const count = async () => (await sw.monthSandwiches(ORG, [person.user_id], month)).get(person.user_id).reduce((n, s) => n + s.days, 0);
    assert.equal(await count(), other);
    await all("UPDATE employee_leave SET created_at = ?, updated_at = ? WHERE id = ?", `${monday} 11:00:00`, `${monday} 12:00:00`, insertId);
    assert.equal(await count(), other + 2);
    await all("DELETE FROM employee_leave WHERE id = ?", insertId);
  });

  await t.test("stored payslip and its PDF", async () => {
    await pay.generateRun(ORG, month.year, month.month, owner);
    const [row] = await all("SELECT sandwich_days, lop_days FROM payroll_payslips WHERE org_id = ? AND user_id = ? AND period_year = ? AND period_month = ?", ORG, person.user_id, month.year, month.month);
    assert.equal(Number(row.sandwich_days), person.days);
    const slip = await pay.getOrComputePayslip(ORG, person.user_id, month.year, month.month);
    assert.equal(slip.sandwich_days, person.days);
    const file = Buffer.from(await pdf.renderPayslipPdf(slip));
    assert.equal(file.subarray(0, 4).toString(), "%PDF");
    assert.equal((file.toString("latin1").match(/\/Type\s*\/Page\b/g) ?? []).length, 1, "one page");
  });

  await t.test("switching off, planned rules and final payroll", async () => {
    await sw.saveVersion(ORG, owner, { ...rules, enabled: 0, effective_from: from });
    assert.equal(await sw.monthSandwiches(ORG, [person.user_id], month), null);
    const next = new Date(); next.setDate(next.getDate() + 40);
    const planned = await sw.saveVersion(ORG, owner, { ...rules, effective_from: next.toLocaleDateString("en-CA") });
    assert.equal(planned.versions.length, 2);
    assert.equal(planned.current.enabled, 0);
    assert.equal((await sw.deleteVersion(ORG, owner, planned.versions[0].id)).versions.length, 1);
    await all("UPDATE payroll_runs SET status = 'finalized' WHERE org_id = ? AND period_year = ? AND period_month = ?", ORG, month.year, month.month);
    await refused(sw.saveVersion(ORG, owner, { ...rules, effective_from: from }), 409);
    await all("UPDATE payroll_runs SET status = 'draft' WHERE org_id = ?", ORG);
    await all("DELETE FROM org_sandwich_policy WHERE org_id = ?", ORG);
  });
});
