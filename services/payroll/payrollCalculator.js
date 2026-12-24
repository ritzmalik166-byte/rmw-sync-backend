/**
 * Indian payroll arithmetic — pure functions, no DB. Follows RMW_Salary_Calculator.xlsx.
 *
 * Split of the monthly gross: Basic 50.558% (54,350 / 107,500), HRA half of what is left, the rest special allowance.
 *   Conveyance and medical are 0 unless the company sets an amount.
 * PF wages = basic + medical + special allowance, at least half of the total pay including the employer's PF
 *   (Code on Social Security, 2020), up to the wage limit: ₹25,000 from 17 September 2026 (S.O. 5109(E)), ₹15,000 before.
 *   Employee 12%. Employer 12% = EPS 8.33% + the rest to EPF. EDLI and PF admin 0.5% each, paid by the employer.
 *   September 2026 is split by days, as in the EPFO FAQ (Q7): 16 days with the old limit and 14 with the new one.
 * ESI wages = the same wages, at least half of (gross + employer PF). ESI applies while the full-month wages are ≤ ₹21,000:
 *   employee 0.75%, employer 3.25%, each rounded up to the next rupee.
 * Gratuity = 15 days' wages a year, spread over 12 months. A provision in the cost to company, never a deduction.
 * Professional tax and TDS are off for the company; both work when they are switched on in the payroll settings.
 */

export const DEFAULT_SETTINGS = {
  basic_pct: 50.5581395349,
  hra_pct_of_rest: 50,
  conveyance_fixed: 0,
  medical_fixed: 0,
  pf_employee_rate: 12,
  pf_employer_rate: 12,
  eps_rate: 8.33,
  pf_wage_ceiling: 25000,
  edli_rate: 0.5,
  pf_admin_rate: 0.5,
  default_pf_wage_mode: "ceiling",
  esi_enabled: 1,
  esi_employee_rate: 0.75,
  esi_employer_rate: 3.25,
  esi_wage_limit: 21000,
  pt_enabled: 0,
  pt_state: "Uttar Pradesh",
  pt_monthly_amount: 0,
  tds_enabled: 0,
  tds_standard_deduction: 75000,
  pay_days_basis: "calendar",
  lates_per_deduction: 3,
  late_deduction_days: 1,
  half_day_lop: 0.5,
  short_leave_lop: 0.25,
  // Employees whose attended days always count as full days (no late / half-day deduction).
  late_exempt_emp_codes: ["RMW04", "CTMPL03", "RMW05", "MV07", "RMW02"],
};

const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);
/** Nearest rupee. Floating point dust is dropped first, as Excel does (12,500.4999999999 is 12,500.50). */
export const rupee = (v) => Math.round(Number(num(v).toFixed(6)));
export const money2 = (v) => Math.round(num(v) * 100) / 100;
/** Round up to the next rupee, ignoring floating point dust (150.00000000000003 is 150). */
const rupeeUp = (v) => Math.ceil(Number(num(v).toFixed(6)));

/** Normalize a DB settings row (DECIMAL strings, JSON text) into numbers. */
export function normalizeSettings(row) {
  const s = { ...DEFAULT_SETTINGS };
  if (!row) return s;
  for (const k of Object.keys(DEFAULT_SETTINGS)) {
    if (row[k] === undefined || row[k] === null) continue;
    if (k === "late_exempt_emp_codes") {
      try {
        const parsed = typeof row[k] === "string" ? JSON.parse(row[k]) : row[k];
        if (Array.isArray(parsed)) s[k] = parsed.map((c) => String(c).trim().toUpperCase()).filter(Boolean);
      } catch {
        s[k] = String(row[k]).split(",").map((c) => c.trim().toUpperCase()).filter(Boolean);
      }
    } else if (typeof DEFAULT_SETTINGS[k] === "number") {
      s[k] = num(row[k], DEFAULT_SETTINGS[k]);
    } else {
      s[k] = row[k];
    }
  }
  return s;
}

/**
 * Split a monthly gross into Basic / HRA / Conveyance / Medical / Special allowance.
 * HRA is a share of what is left after basic; the special allowance is the balance.
 */
export function splitGross(grossInput, settings = DEFAULT_SETTINGS) {
  const gross = Math.max(0, rupee(grossInput));
  const basic = rupee((gross * settings.basic_pct) / 100);
  let rest = gross - basic;
  const hra = Math.min(rest, rupee((rest * settings.hra_pct_of_rest) / 100));
  rest -= hra;
  const conveyance = Math.min(rest, rupee(settings.conveyance_fixed));
  rest -= conveyance;
  const medical = Math.min(rest, rupee(settings.medical_fixed));
  rest -= medical;
  return { monthly_gross: gross, basic, hra, conveyance, medical, special_allowance: Math.max(0, rest) };
}

/** The PF wage limit before the current one (`settings.pf_wage_ceiling`), which started on 17 September 2026. */
const OLD_PF_LIMIT = { ceiling: 15000, year: 2026, month: 9, lastDay: 16 };

/** Limits in force in a month, each with its share of the month. Without a period: the current limit. */
export function pfLimits(period, settings = DEFAULT_SETTINGS) {
  const now = num(settings.pf_wage_ceiling, 25000);
  const at = (p) => p.year * 12 + p.month;
  if (!period?.year || at(period) > at(OLD_PF_LIMIT)) return [{ ceiling: now, share: 1 }];
  if (at(period) < at(OLD_PF_LIMIT)) return [{ ceiling: OLD_PF_LIMIT.ceiling, share: 1 }];
  const days = new Date(period.year, period.month, 0).getDate();
  return [{ ceiling: OLD_PF_LIMIT.ceiling, share: OLD_PF_LIMIT.lastDay / days }, { ceiling: now, share: (days - OLD_PF_LIMIT.lastDay) / days }];
}

/** Basic + medical + special allowance: the pay that counts as wages before the 50% rule (HRA and conveyance are left out). */
const wagesOf = (c) => num(c.basic) + num(c.medical) + num(c.special);

/** EPF / EPS / EDLI / admin for a month's pay components ({ basic, medical, special, gross }). */
export function computePf(pay, { pfEnabled = true, wageMode = "ceiling", period } = {}, settings = DEFAULT_SETTINGS) {
  const zero = { pf_base: 0, pf_wages: 0, eps_wages: 0, employee_pf: 0, employer_eps: 0, employer_epf: 0, employer_edli: 0, employer_pf_admin: 0, employer_pf_total: 0 };
  if (!pfEnabled || num(pay.gross) <= 0) return zero;
  // Excluded pay above half of the total (gross + employer PF) counts as wages. With PF = rate x wages: wages >= gross / (2 - rate)
  const base = Math.max(wagesOf(pay), num(pay.gross) / (2 - settings.pf_employer_rate / 100));
  const limited = pfLimits(period, settings).reduce((a, l) => a + Math.min(base, l.ceiling) * l.share, 0);
  const pfWages = wageMode === "actual" ? base : limited;
  const employerTotal = rupee((pfWages * settings.pf_employer_rate) / 100);
  const eps = Math.min(employerTotal, rupee((limited * settings.eps_rate) / 100));
  return {
    pf_base: money2(base),
    pf_wages: money2(pfWages),
    eps_wages: money2(limited),
    employee_pf: rupee((pfWages * settings.pf_employee_rate) / 100),
    employer_eps: eps,
    employer_epf: employerTotal - eps,
    employer_edli: rupee((limited * settings.edli_rate) / 100),
    employer_pf_admin: rupee((pfWages * settings.pf_admin_rate) / 100),
    employer_pf_total: employerTotal,
  };
}

/** Wages for ESI and gratuity: at least half of (gross + employer PF). */
export const statutoryWages = (pay, employerPf) => Math.max(wagesOf(pay), (num(pay.gross) + num(employerPf)) / 2);

/** ESI applies when the wages of a full month are within the limit; it is charged on the wages earned. */
export function computeEsi(fullWages, earnedWages, { esiEnabled = true } = {}, settings = DEFAULT_SETTINGS) {
  const applicable = Boolean(settings.esi_enabled) && esiEnabled && num(fullWages) > 0 && num(fullWages) <= num(settings.esi_wage_limit);
  if (!applicable || num(earnedWages) <= 0) return { esi_applicable: applicable, esi_employee: 0, employer_esi: 0 };
  return {
    esi_applicable: true,
    esi_employee: rupeeUp((num(earnedWages) * settings.esi_employee_rate) / 100),
    employer_esi: rupeeUp((num(earnedWages) * settings.esi_employer_rate) / 100),
  };
}

/** 15 days' wages (of 26 working days) a year, a month at a time. */
const GRATUITY_RATE = 15 / 26 / 12;

const NEW_REGIME_SLABS = [
  [400000, 0], [800000, 0.05], [1200000, 0.1], [1600000, 0.15], [2000000, 0.2], [2400000, 0.25], [Infinity, 0.3],
];
const REBATE_87A_LIMIT = 1200000;

/** Annual income tax (new regime) on projected annual salary. */
export function annualTaxNewRegime(annualGross, settings = DEFAULT_SETTINGS) {
  const taxable = Math.round(Math.max(0, num(annualGross) - num(settings.tds_standard_deduction, 75000)) / 10) * 10;
  let tax = 0;
  let lower = 0;
  for (const [upper, rate] of NEW_REGIME_SLABS) {
    if (taxable > lower) tax += (Math.min(taxable, upper) - lower) * rate;
    lower = upper;
  }
  if (taxable <= REBATE_87A_LIMIT) tax = 0;
  else tax = Math.min(tax, taxable - REBATE_87A_LIMIT); // marginal relief
  const cess = tax * 0.04;
  return { taxable_income: rupee(taxable), tax: rupee(tax), cess: rupee(cess), total: Math.round((tax + cess) / 10) * 10 };
}

/**
 * Monthly TDS: tax on the fixed salary of a year, divided by 12.
 */
export function monthlyTds(fixedGross, { tdsEnabled = true } = {}, settings = DEFAULT_SETTINGS) {
  if (!settings.tds_enabled || !tdsEnabled || num(fixedGross) <= 0) return { tds: 0, annual: annualTaxNewRegime(0, settings), projected_annual: 0 };
  const projected = num(fixedGross) * 12;
  const annual = annualTaxNewRegime(projected, settings);
  return { tds: rupee(annual.total / 12), annual, projected_annual: projected };
}

/**
 * Full month calculation for a structure and a number of payable days.
 * Earned component = fixed component × payable days ÷ pay-basis days (rounded to the rupee); the special allowance is the balance.
 * `period` ({ year, month }) picks the PF wage limit of that month; without it the current limit is used.
 */
export function computeSalary(structure, { payableDays, basisDays, period }, settings = DEFAULT_SETTINGS) {
  const ratio = basisDays > 0 ? Math.min(1, Math.max(0, payableDays / basisDays)) : 0;
  const fixed = {
    basic: rupee(structure.basic),
    hra: rupee(structure.hra),
    conveyance: rupee(structure.conveyance),
    medical: rupee(structure.medical),
    special: rupee(structure.special_allowance),
  };
  const fixedGross = fixed.basic + fixed.hra + fixed.conveyance + fixed.medical + fixed.special;
  const grossEarned = rupee(fixedGross * ratio);
  const earned = { basic: rupee(fixed.basic * ratio), hra: rupee(fixed.hra * ratio), conveyance: rupee(fixed.conveyance * ratio), medical: rupee(fixed.medical * ratio) };
  earned.special = grossEarned - earned.basic - earned.hra - earned.conveyance - earned.medical;
  if (earned.special < 0) { earned.basic += earned.special; earned.special = 0; } // rounding, when there is no special allowance

  const fullPay = { ...fixed, gross: fixedGross }, earnedPay = { ...earned, gross: grossEarned };
  const pfRules = { pfEnabled: Boolean(Number(structure.pf_enabled ?? 1)), wageMode: structure.pf_wage_mode || settings.default_pf_wage_mode, period };
  const pf = computePf(earnedPay, pfRules, settings);
  const fullWages = statutoryWages(fullPay, computePf(fullPay, pfRules, settings).employer_pf_total);
  const earnedWages = grossEarned > 0 ? statutoryWages(earnedPay, pf.employer_pf_total) : 0;
  const gratuity = rupee(earnedWages * GRATUITY_RATE);
  const esi = computeEsi(fullWages, earnedWages, { esiEnabled: Boolean(Number(structure.esi_enabled ?? 1)) }, settings);
  const pt = settings.pt_enabled && Number(structure.pt_enabled ?? 1) && grossEarned > 0 ? rupee(settings.pt_monthly_amount) : 0;
  const tdsCalc = monthlyTds(fixedGross, { tdsEnabled: Boolean(Number(structure.tds_enabled ?? 1)) }, settings);
  // TDS can't exceed what is left after statutory deductions
  const tds = Math.max(0, Math.min(tdsCalc.tds, grossEarned - pf.employee_pf - esi.esi_employee - pt));
  const totalDeductions = pf.employee_pf + esi.esi_employee + pt + tds;
  // As in the company's calculator, the cost to company leaves out EDLI and PF admin charges
  const employerTotal = pf.employer_pf_total + esi.employer_esi + gratuity;

  return {
    ratio,
    fixed: { ...fixed, gross: fixedGross },
    earned: { ...earned, gross: grossEarned },
    lop_amount: fixedGross - grossEarned,
    pf,
    esi: { ...esi, esi_wages: esi.esi_applicable ? money2(earnedWages) : 0 },
    professional_tax: pt,
    tds,
    tds_annual: { ...tdsCalc.annual, projected_annual: tdsCalc.projected_annual },
    total_deductions: totalDeductions,
    net_pay: grossEarned - totalDeductions,
    employer: {
      eps: pf.employer_eps,
      epf: pf.employer_epf,
      edli: pf.employer_edli,
      pf_admin: pf.employer_pf_admin,
      esi: esi.employer_esi,
      gratuity,
      total: employerTotal,
    },
    ctc_month: grossEarned + employerTotal,
  };
}

/** Structure preview at full attendance: fixed monthly figures shown to the employee and HR. */
export function previewStructure(structure, settings = DEFAULT_SETTINGS) {
  const full = computeSalary(structure, { payableDays: 30, basisDays: 30 }, settings);
  return {
    components: full.fixed,
    deductions: {
      employee_pf: full.pf.employee_pf,
      esi_employee: full.esi.esi_employee,
      professional_tax: full.professional_tax,
      tds: full.tds,
      total: full.total_deductions,
    },
    employer: full.employer,
    pf: full.pf,
    esi_applicable: full.esi.esi_applicable,
    tds_annual: full.tds_annual,
    net_take_home: full.net_pay,
    monthly_ctc: full.fixed.gross + full.employer.total,
    annual_ctc: (full.fixed.gross + full.employer.total) * 12,
  };
}

// ------------------------------------------------------------- amount in words (Indian)

const ONES = ["", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten", "Eleven", "Twelve",
  "Thirteen", "Fourteen", "Fifteen", "Sixteen", "Seventeen", "Eighteen", "Nineteen"];
const TENS = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"];

function twoDigits(n) {
  if (n < 20) return ONES[n];
  return `${TENS[Math.floor(n / 10)]}${n % 10 ? ` ${ONES[n % 10]}` : ""}`;
}
function threeDigits(n) {
  const h = Math.floor(n / 100);
  const r = n % 100;
  return [h ? `${ONES[h]} Hundred` : "", r ? twoDigits(r) : ""].filter(Boolean).join(" ");
}

export function amountInWords(amount) {
  let n = Math.round(Math.abs(num(amount)));
  if (n === 0) return "Rupees Zero Only";
  const parts = [];
  const crore = Math.floor(n / 10000000); n %= 10000000;
  const lakh = Math.floor(n / 100000); n %= 100000;
  const thousand = Math.floor(n / 1000); n %= 1000;
  if (crore) parts.push(`${threeDigits(crore)} Crore`);
  if (lakh) parts.push(`${twoDigits(lakh)} Lakh`);
  if (thousand) parts.push(`${twoDigits(thousand)} Thousand`);
  if (n) parts.push(threeDigits(n));
  return `Rupees ${parts.join(" ")} Only`;
}
