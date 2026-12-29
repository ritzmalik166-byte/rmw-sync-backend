// Run: node --test tests/payslipPdf.test.mjs (no database needed)
import assert from "node:assert/strict";
import test from "node:test";
import { logoFor, logoNameFor } from "../services/payroll/payslipLogo.js";
import { renderPayslipPdf } from "../services/payroll/payslipPdf.js";

test("the logo follows the letters of the employee code", () => {
  const expected = { CT14: "ct", Ct11: "ct", CTMPL04: "ctmpl", Ctmpl: "ctmpl", CTML02: "ctmpl", CON03: "cont", MV07: "mv", Rmw01: "rmw", " RMW-06": "rmw" };
  for (const [code, name] of Object.entries(expected)) assert.equal(logoNameFor(code), name, code);
  for (const code of ["HT09", "ED01", "0", "", null, undefined, "constructor"]) assert.equal(logoNameFor(code), null, String(code));
});

test("every mapped logo is a PNG the PDF can draw", () => {
  for (const code of ["CT1", "CTMPL1", "CON1", "MV1", "RMW1"]) assert.equal(logoFor(code)?.subarray(1, 4).toString(), "PNG", code);
});

const slip = (emp_code, more = {}) => ({
  period_label: "November 2026", period_year: 2026, period_month: 11, payslip_no: `PS-202611-${emp_code}`, status: "draft", generated_at: "2026-12-01 10:00:00",
  days_in_month: 30, pay_basis_days: 30, present_days: 20, half_days: 1, paid_leave_days: 1, weekly_off_days: 5, holiday_days: 1, absent_days: 2, late_count: 4, late_deduction_days: 1, lop_days: 3.5, payable_days: 26.5,
  fixed_gross: 1250000, gross_earned: 1104166.67, lop_amount: 145833.33, earned_basic: 552083.33, earned_hra: 220833.33, earned_conveyance: 14133.33, earned_medical: 11041.67, earned_special: 306075.01,
  employee_pf: 1800, esi_employee: 0, professional_tax: 200, tds: 285432.1, total_deductions: 287432.1, net_pay: 816734.57, pf_wages: 15000, employer_eps: 1250, employer_epf: 550, employer_esi: 0, ctc_month: 1251800,
  calc: { structure: { basic: 625000, hra: 250000, conveyance: 16000, medical: 12500, special_allowance: 346500 }, rates: {}, pf_limits: [{ ceiling: 15000 }, { ceiling: 25000 }], gratuity: 0, tds_annual: { total: 3425185.2 } },
  attendance: { join_date: "2024-03-12", offs_unpaid: 6, has_records: false },
  employee: { emp_code, name: "A Very Long Employee Name For Testing The Layout", designation: "Senior Performance Marketing Manager", department: "Digital Marketing and Media Planning", uan: "100000000000", bank_name: "State Bank of India", bank_account: "XXXX1234", organization: { name: "Ritz Media World", address: "A long registered office address, Sector 63, Noida, Gautam Buddha Nagar, Uttar Pradesh, 201301, near the metro station" } },
  ...more,
});

test("the fullest payslip still fits one page, with and without a logo", async () => {
  for (const code of ["CT14", "CTMPL04", "CON03", "MV07", "RMW06", "HT09"]) {
    const pdf = (await renderPayslipPdf(slip(code))).toString("latin1");
    assert.equal(pdf.match(/\/Type \/Page\b/g).length, 1, code);
  }
});

test("a payslip with missing details still renders", async () => {
  const pdf = await renderPayslipPdf(slip("", { employee: null, calc: null, attendance: null, generated_at: null }));
  assert.equal(pdf.subarray(0, 4).toString(), "%PDF");
});
