// The figures of RMW_Salary_Calculator.xlsx and the EPFO wage limit FAQ. No database needed:
//   node --test tests/payrollRules.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_SETTINGS as S, computePf, computeSalary, splitGross } from "../services/payroll/payrollCalculator.js";

const month = (gross, { payable = 30, basis = 30, period } = {}) => computeSalary({ ...splitGross(gross), pf_enabled: 1, esi_enabled: 1 }, { payableDays: payable, basisDays: basis, period });

test("workbook, 35,000 a month", () => {
  const s = month(35000);
  assert.deepEqual(s.earned, { basic: 17695, hra: 8653, conveyance: 0, medical: 0, special: 8652, gross: 35000 });
  assert.equal(s.pf.employee_pf, 3000);
  assert.equal(s.esi.esi_employee, 0);
  assert.equal(s.tds + s.professional_tax, 0);
  assert.equal(s.net_pay, 32000);
  assert.equal(s.employer.gratuity, 1267);
  assert.equal(s.ctc_month, 39267);
});

test("latest payslip in the workbook, 107,500", () => {
  const s = month(107500);
  assert.equal(s.earned.basic, 54350);
  assert.equal(s.earned.hra, 26575);
  assert.equal(s.net_pay, 104500);
});

test("ESI follows the statutory wages, not the gross", () => {
  const low = month(25000); // wages 12,640 + 6,180 = 18,820
  assert.equal(low.esi.esi_applicable, true);
  assert.equal(low.esi.esi_employee, 142);
  assert.equal(low.esi.employer_esi, 612);
  assert.equal(low.pf.employee_pf, 2258);
  assert.equal(month(30000).esi.esi_applicable, false);
});

test("unpaid days: the parts always add up to the earned salary", () => {
  for (const [gross, payable] of [[35000, 26.5], [20500, 13.25], [149000, 29], [27777, 0], [50001, 0.5]]) {
    const { earned: e, net_pay } = month(gross, { payable });
    assert.equal(e.basic + e.hra + e.special, e.gross);
    assert.ok(e.special >= 0 && net_pay >= 0);
  }
});

test("PF limit by month (EPFO FAQ, Q7 and Q13)", () => {
  const pay = (basic) => ({ basic, medical: 0, special: 0, gross: basic });
  const sep = computePf(pay(20000), { period: { year: 2026, month: 9 } }, S);
  assert.equal(sep.pf_wages, 17333.33);
  assert.deepEqual([sep.employee_pf, sep.employer_eps, sep.employer_epf], [2080, 1444, 636]);
  const oct = (basic) => { const p = computePf(pay(basic), { period: { year: 2026, month: 10 } }, S); return [p.employee_pf, p.employer_eps, p.employer_epf, p.employer_edli]; };
  assert.deepEqual(oct(10000), [1200, 833, 367, 50]);
  assert.deepEqual(oct(20000), [2400, 1666, 734, 100]);
  assert.deepEqual(oct(25000), [3000, 2083, 917, 125]);
  assert.equal(month(107500, { period: { year: 2026, month: 8 } }).pf.employee_pf, 1800);
  assert.equal(month(107500, { period: { year: 2026, month: 9 } }).pf.employee_pf, 2360);
  assert.equal(month(107500, { period: { year: 2027, month: 1 } }).pf.employee_pf, 3000);
});
