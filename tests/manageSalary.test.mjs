// Works on a real database, so only on a throwaway copy:
//   DB_NAME=<copy ending in _test> node --test --test-force-exit tests/manageSalary.test.mjs
import test, { before } from "node:test";
import assert from "node:assert/strict";
import zlib from "node:zlib";

const skip = !String(process.env.DB_NAME ?? "").endsWith("_test") && "needs a database whose name ends in _test";
const ORG = 1;
let pool, svc, c, user, other, owner;
const all = async (sql, ...p) => (await pool.promise().query(sql, p))[0];

/** Run a controller and return its status and answer. */
async function call(fn, { query = {}, body = {}, feature_access } = {}) {
  const out = { status: 200, headers: {} };
  const res = {
    status(s) { out.status = s; return res; }, json(b) { out.body = b; return res; }, send(b) { out.body = b; return res; }, setHeader(k, v) { out.headers[k] = v; },
  };
  await fn({ org_id: ORG, user: { user_id: owner }, query, body, feature_access }, res);
  return out;
}

before(async () => {
  if (skip) return;
  ({ pool } = await import("../db/connect.js"));
  svc = await import("../services/payroll/payrollService.js");
  c = await import("../controllers/payroll.controller.js");
  [{ owner }] = await all("SELECT owner_id AS owner FROM apt_organizations WHERE id = ?", ORG);
  [user, other] = (await all(`SELECT p.user_id id FROM payroll_payslips p JOIN payroll_salary_structures s ON s.user_id = p.user_id
    WHERE p.org_id = ? AND p.gross_earned > 20000 AND s.effective_from < '2026-10-01' GROUP BY p.user_id HAVING COUNT(DISTINCT p.id) >= 2 ORDER BY 1 LIMIT 2`, ORG)).map((r) => r.id);
});

test("HR salary page", { skip }, async (t) => {
  const month = svc.lastCompletedMonth();
  const from = `${month.year}-${String(month.month).padStart(2, "0")}-01`;
  const before = () => svc.getOrComputePayslip(ORG, user, month.year, month.month);

  await t.test("HR and the employee see the same figures", async () => {
    const hr = (await call(c.getEmployeeHistory, { query: { user_id: user } })).body.data;
    const own = await svc.getPayslipHistory(ORG, user);
    assert.ok(hr.length > 1);
    assert.deepEqual(hr.map((m) => m.net_pay), own.map((m) => m.net_pay));
    const [bulk] = await svc.getPayslips(ORG, [user], [month]);
    assert.equal(bulk.net_pay, hr[0].net_pay);
  });

  await t.test("a raise changes the saved payslip from its month on, not before", async () => {
    const old = await before();
    const [earlier] = await all("SELECT net_pay FROM payroll_payslips WHERE user_id = ? AND NOT (period_year = ? AND period_month = ?)", user, month.year, month.month);
    const { body } = await call(c.saveSalaryStructure, { body: { user_id: user, split_mode: "auto", monthly_gross: old.fixed_gross * 1.1, effective_from: from, remarks: "Increment" } });
    assert.equal(body.success, true, body.message);
    const [now] = await all("SELECT fixed_gross, gross_earned FROM payroll_payslips WHERE user_id = ? AND period_year = ? AND period_month = ?", user, month.year, month.month);
    assert.equal(Number(now.fixed_gross), Math.round(old.fixed_gross * 1.1));
    assert.ok(Number(now.gross_earned) > old.gross_earned);
    const [same] = await all("SELECT net_pay FROM payroll_payslips WHERE user_id = ? AND NOT (period_year = ? AND period_month = ?)", user, month.year, month.month);
    assert.equal(same.net_pay, earlier.net_pay);
  });

  await t.test("removing the raise brings the old payslip back", async () => {
    const [latest] = await svc.getStructureHistory(ORG, user);
    assert.equal(latest.remarks, "Increment");
    const raised = await before();
    assert.equal((await call(c.deleteSalaryStructure, { query: { id: latest.id } })).status, 200);
    const [now] = await all("SELECT fixed_gross FROM payroll_payslips WHERE user_id = ? AND period_year = ? AND period_month = ?", user, month.year, month.month);
    assert.ok(Number(now.fixed_gross) < raised.fixed_gross);
  });

  await t.test("a finalized payslip never changes", async () => {
    const old = await before();
    await all("UPDATE payroll_payslips SET status = 'finalized' WHERE user_id = ? AND period_year = ? AND period_month = ?", user, month.year, month.month);
    await call(c.saveSalaryStructure, { body: { user_id: user, split_mode: "auto", monthly_gross: old.fixed_gross + 5000, effective_from: from } });
    assert.equal((await before()).net_pay, old.net_pay);
  });

  await t.test("bulk PDFs come as one ZIP with a readable PDF each", async () => {
    const r = await call(c.downloadBulkPayslips, { body: { user_ids: [user, other], months: [month] } });
    assert.equal(r.status, 200, r.body?.message);
    const count = r.body.readUInt16LE(r.body.length - 12);
    assert.equal(count, 2);
    let at = 0;
    for (let i = 0; i < count; i++) {
      const size = r.body.readUInt32LE(at + 18), name = r.body.readUInt16LE(at + 26);
      const data = zlib.inflateRawSync(r.body.subarray(at + 30 + name, at + 30 + name + size));
      assert.equal(data.subarray(0, 5).toString(), "%PDF-");
      assert.equal(zlib.crc32(data), r.body.readUInt32LE(at + 14));
      at += 30 + name + size;
    }
  });

  await t.test("bulk requests are checked", async () => {
    assert.equal((await call(c.listBulkPayslips, { body: { user_ids: [], months: [month] } })).status, 400);
    assert.equal((await call(c.listBulkPayslips, { body: { user_ids: [user], months: [{ year: 1, month: 13 }] } })).status, 400);
    assert.equal((await call(c.listBulkPayslips, { body: { user_ids: Array.from({ length: 601 }, (_, i) => i + 1), months: [month] } })).status, 400);
    assert.equal((await call(c.listBulkPayslips, { body: { user_ids: [99999999], months: [month] } })).status, 404);
    const now = new Date();
    assert.equal((await call(c.listBulkPayslips, { body: { user_ids: [user], months: [{ year: now.getFullYear(), month: now.getMonth() + 1 }] } })).status, 409);
  });

  await t.test("read-only access is reported as such", async () => {
    const can = async (feature_access) => (await call(c.listEmployees, { feature_access })).body.data.can_edit;
    assert.equal(await can(undefined), true);
    assert.equal(await can({ granted_permissions: ["read"] }), false);
    assert.equal(await can({ granted_permissions: ["read", "update"] }), true);
  });

  await t.test("the whole organization at once", async () => {
    const ids = (await svc.listEmployeesWithStructures(ORG)).map((e) => e.user_id);
    const started = Date.now();
    const slips = (await call(c.listBulkPayslips, { body: { user_ids: ids, months: [month] } })).body.data;
    const listed = Date.now();
    const zip = await call(c.downloadBulkPayslips, { body: { user_ids: ids, months: [month] } });
    console.log(`${slips.length} payslips in ${listed - started} ms; ZIP of ${Math.round(zip.body.length / 1024)} KB in ${Date.now() - listed} ms (${zip.headers["Content-Disposition"]})`);
    assert.ok(slips.length > 100);
  });
});
