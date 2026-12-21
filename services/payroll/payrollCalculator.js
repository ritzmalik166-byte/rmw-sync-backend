/**
 * Indian payroll arithmetic — pure functions, no DB.
 *
 * EPF (Employees' Provident Funds & Misc. Provisions Act, 1952)
 *   PF wages            = earned Basic (+DA). With "ceiling" mode capped at ₹15,000.
 *   Employee EPF        = 12% of PF wages                         (rounded to the rupee)
 *   Employer share 12%  = EPS 8.33% of min(PF wages, ₹15,000)     (max ₹1,250)
 *                       + EPF (A/c 1) = 12% − EPS
 *   EDLI                = 0.5% of min(PF wages, ₹15,000)          (max ₹75, employer)
 *   PF admin charges    = 0.5% of PF wages                        (employer)
 * ESI (ESI Act, 1948) — only when the monthly gross is ≤ ₹21,000
 *   Employee 0.75%, employer 3.25% of gross wages earned; ESIC rounds up to the next rupee.
 * Professional tax — state law; off for Uttar Pradesh (no PT), configurable per org.
 * TDS (section 192) — monthly estimate under the new regime: projected annual salary
 *   − ₹75,000 standard deduction, new-regime slabs, section 87A rebate up to ₹12 lakh
 *   taxable income (with marginal relief), plus 4% health & education cess.
 */

export const DEFAULT_SETTINGS = {
  basic_pct: 50,
  hra_pct_of_basic: 40,
  conveyance_fixed: 1600,
  medical_fixed: 1250,
  pf_employee_rate: 12,
  pf_employer_rate: 12,
  eps_rate: 8.33,
  pf_wage_ceiling: 15000,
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
  tds_enabled: 1,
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
export const rupee = (v) => Math.round(num(v));
export const money2 = (v) => Math.round(num(v) * 100) / 100;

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
 * Basic is 50% of gross by default (Code on Wages: wages ≥ 50% of remuneration).
 */
export function splitGross(grossInput, settings = DEFAULT_SETTINGS) {
  const gross = Math.max(0, rupee(grossInput));
  const basic = rupee((gross * settings.basic_pct) / 100);
  let rest = gross - basic;
  const hra = Math.min(rest, rupee((basic * settings.hra_pct_of_basic) / 100));
  rest -= hra;
  const conveyance = Math.min(rest, rupee(settings.conveyance_fixed));
  rest -= conveyance;
  const medical = Math.min(rest, rupee(settings.medical_fixed));
  rest -= medical;
  return { monthly_gross: gross, basic, hra, conveyance, medical, special_allowance: Math.max(0, rest) };
}

/** EPF / EPS / EDLI / admin for a month's earned basic. */
export function computePf(earnedBasic, { pfEnabled = true, wageMode = "ceiling" } = {}, settings = DEFAULT_SETTINGS) {
  const zero = { pf_wages: 0, eps_wages: 0, employee_pf: 0, employer_eps: 0, employer_epf: 0, employer_edli: 0, employer_pf_admin: 0, employer_pf_total: 0 };
  const basic = Math.max(0, num(earnedBasic));
  if (!pfEnabled || basic <= 0) return zero;
  const ceiling = num(settings.pf_wage_ceiling, 15000);
  const pfWages = rupee(wageMode === "actual" ? basic : Math.min(basic, ceiling));
  const epsWages = Math.min(pfWages, ceiling);
  const employeePf = rupee((pfWages * settings.pf_employee_rate) / 100);
  const employerTotal = rupee((pfWages * settings.pf_employer_rate) / 100);
  const eps = Math.min(employerTotal, rupee((epsWages * settings.eps_rate) / 100));
  return {
    pf_wages: pfWages,
    eps_wages: epsWages,
    employee_pf: employeePf,
    employer_eps: eps,
    employer_epf: employerTotal - eps,
    employer_edli: rupee((epsWages * settings.edli_rate) / 100),
    employer_pf_admin: rupee((pfWages * settings.pf_admin_rate) / 100),
    employer_pf_total: employerTotal,
  };
}

/** ESI applies when the fixed monthly gross is within the wage limit. */
export function computeEsi(fixedGross, earnedGross, { esiEnabled = true } = {}, settings = DEFAULT_SETTINGS) {
  const applicable = Boolean(settings.esi_enabled) && esiEnabled && num(fixedGross) > 0 && num(fixedGross) <= num(settings.esi_wage_limit);
  if (!applicable || num(earnedGross) <= 0) return { esi_applicable: applicable, esi_employee: 0, employer_esi: 0 };
  return {
    esi_applicable: true,
    esi_employee: Math.ceil((num(earnedGross) * settings.esi_employee_rate) / 100),
    employer_esi: Math.ceil((num(earnedGross) * settings.esi_employer_rate) / 100),
  };
}

const NEW_REGIME_SLABS = [
  [400000, 0], [800000, 0.05], [1200000, 0.1], [1600000, 0.15], [2000000, 0.2], [2400000, 0.25], [Infinity, 0.3],
];
const REBATE_87A_LIMIT = 1200000;

/** Annual income tax (new regime) on projected annual salary. */
export function annualTaxNewRegime(annualGross, settings = DEFAULT_SETTINGS) {
  const taxable = Math.max(0, num(annualGross) - num(settings.tds_standard_deduction, 75000));
  let tax = 0;
  let lower = 0;
  for (const [upper, rate] of NEW_REGIME_SLABS) {
    if (taxable > lower) tax += (Math.min(taxable, upper) - lower) * rate;
    lower = upper;
  }
  if (taxable <= REBATE_87A_LIMIT) tax = 0;
  else tax = Math.min(tax, taxable - REBATE_87A_LIMIT); // marginal relief
  const cess = tax * 0.04;
  return { taxable_income: rupee(taxable), tax: rupee(tax), cess: rupee(cess), total: rupee(tax + cess) };
}

/**
 * Monthly TDS: tax on this month's earned salary annualised (× 12), divided by 12.
 * At full attendance this equals the fixed-salary estimate; a month with loss of pay deducts proportionally less.
 */
export function monthlyTds(earnedGross, { tdsEnabled = true } = {}, settings = DEFAULT_SETTINGS) {
  if (!settings.tds_enabled || !tdsEnabled || num(earnedGross) <= 0) return { tds: 0, annual: annualTaxNewRegime(0, settings), projected_annual: 0 };
  const projected = num(earnedGross) * 12;
  const annual = annualTaxNewRegime(projected, settings);
  return { tds: rupee(annual.total / 12), annual, projected_annual: projected };
}

/**
 * Full month calculation for a structure and a number of payable days.
 * Earned component = fixed component × payable days ÷ pay-basis days (rounded to the rupee).
 */
export function computeSalary(structure, { payableDays, basisDays }, settings = DEFAULT_SETTINGS) {
  const ratio = basisDays > 0 ? Math.min(1, Math.max(0, payableDays / basisDays)) : 0;
  const fixed = {
    basic: rupee(structure.basic),
    hra: rupee(structure.hra),
    conveyance: rupee(structure.conveyance),
    medical: rupee(structure.medical),
    special: rupee(structure.special_allowance),
  };
  const fixedGross = fixed.basic + fixed.hra + fixed.conveyance + fixed.medical + fixed.special;
  const earned = Object.fromEntries(Object.entries(fixed).map(([k, v]) => [k, rupee(v * ratio)]));
  const grossEarned = earned.basic + earned.hra + earned.conveyance + earned.medical + earned.special;

  const pf = computePf(earned.basic, { pfEnabled: Boolean(Number(structure.pf_enabled ?? 1)), wageMode: structure.pf_wage_mode || settings.default_pf_wage_mode }, settings);
  const esi = computeEsi(fixedGross, grossEarned, { esiEnabled: Boolean(Number(structure.esi_enabled ?? 1)) }, settings);
  const pt = settings.pt_enabled && Number(structure.pt_enabled ?? 1) && grossEarned > 0 ? rupee(settings.pt_monthly_amount) : 0;
  const tdsCalc = monthlyTds(grossEarned, { tdsEnabled: Boolean(Number(structure.tds_enabled ?? 1)) }, settings);
  // TDS can't exceed what is left after statutory deductions
  const tds = Math.max(0, Math.min(tdsCalc.tds, grossEarned - pf.employee_pf - esi.esi_employee - pt));
  const totalDeductions = pf.employee_pf + esi.esi_employee + pt + tds;
  const employerTotal = pf.employer_pf_total + pf.employer_edli + pf.employer_pf_admin + esi.employer_esi;

  return {
    ratio,
    fixed: { ...fixed, gross: fixedGross },
    earned: { ...earned, gross: grossEarned },
    lop_amount: fixedGross - grossEarned,
    pf,
    esi,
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
