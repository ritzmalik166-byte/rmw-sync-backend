/**
 * Payroll service: turns a month of attendance into a payslip and stores it.
 *
 * Attendance for a month comes from the same merge the employee dashboard uses
 * (eSSL calculated attendance + live portal attendance + holidays + weekly offs), then:
 *   approved regularization  -> the day counts as present (and is not late)
 *   approved leave           -> paid leave covers an absent / half day; unpaid leave (type 0) is LOP
 *   absent working day       -> 1 day loss of pay (LOP)
 *   half day                 -> 0.5 day LOP (settings.half_day_lop)
 *   short leave              -> 0.25 day LOP (settings.short_leave_lop)
 *   every 3 lates            -> 1 day LOP (settings.lates_per_deduction / late_deduction_days)
 *   sandwich days            -> LOP for weekly offs / holidays next to an unapproved absence (services/policy/sandwichRules)
 *   weekly off / holiday     -> paid
 *   before joining           -> not payable
 * Days marked `policy` were already judged by the company policy (services/policy), including approved regularization;
 * their status is used as it is, and the late deduction is reduced by the casual leave used to cover it.
 * Payable days = pay-basis days − not-joined days − LOP days.
 *
 * A month's payslip exists only once the month is over (from the 1st of the next month).
 */
import { workingSql } from "../org/activity.js";
import { pool } from "../../db/connect.js";
import { loadIdentity, loadMonthDays } from "../../controllers/employee.portal.controller.js";
import { autoSettle, lateDaysCoveredByLeave } from "../policy/lateSettlement.js";
import { monthSandwiches } from "../policy/sandwichPolicy.js";
import { addToPay } from "../policy/sandwichRules.js";
import { DEFAULT_SETTINGS, computeSalary, normalizeSettings, pfLimits, previewStructure, splitGross, money2 } from "./payrollCalculator.js";

const db = () => pool.promise();
const pad = (n) => String(n).padStart(2, "0");
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

// ------------------------------------------------------------------ periods

/** Last month whose payslip is available (the previous calendar month). */
export function lastCompletedMonth(now = new Date()) {
  const d = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  return { year: d.getFullYear(), month: d.getMonth() + 1 };
}

/** A month is complete (payslip available) from the 1st of the following month. */
export function isMonthComplete(year, month, now = new Date()) {
  const last = lastCompletedMonth(now);
  return year * 12 + month <= last.year * 12 + last.month;
}

export function availableFrom(year, month) {
  const d = new Date(year, month, 1);
  return ymd(d);
}

export function parsePeriod(q) {
  const year = Number(q?.year);
  const month = Number(q?.month);
  if (!Number.isInteger(year) || !Number.isInteger(month) || year < 2000 || year > 2100 || month < 1 || month > 12) return null;
  return { year, month };
}

// ------------------------------------------------------------------ settings

export async function getSettings(orgId) {
  const [[row]] = await db().query("SELECT * FROM payroll_settings WHERE org_id = ?", [orgId]);
  if (row) return normalizeSettings(row);
  const defaults = { ...DEFAULT_SETTINGS, late_exempt_emp_codes: JSON.stringify(DEFAULT_SETTINGS.late_exempt_emp_codes) };
  await db().query("INSERT IGNORE INTO payroll_settings SET ?", [{ org_id: orgId, ...defaults }]);
  const [[created]] = await db().query("SELECT * FROM payroll_settings WHERE org_id = ?", [orgId]);
  return normalizeSettings(created);
}

const EDITABLE_SETTINGS = Object.keys(DEFAULT_SETTINGS);

export async function updateSettings(orgId, patch, actorId) {
  await getSettings(orgId);
  const sets = [];
  const vals = [];
  for (const key of EDITABLE_SETTINGS) {
    if (patch[key] === undefined) continue;
    let v = patch[key];
    if (key === "late_exempt_emp_codes") {
      const list = Array.isArray(v) ? v : String(v || "").split(",");
      v = JSON.stringify(list.map((c) => String(c).trim().toUpperCase()).filter(Boolean));
    } else if (key === "default_pf_wage_mode") {
      if (!["ceiling", "actual"].includes(v)) throw httpError(400, "default_pf_wage_mode must be ceiling or actual");
    } else if (key === "pay_days_basis") {
      if (!["calendar", "fixed_30"].includes(v)) throw httpError(400, "pay_days_basis must be calendar or fixed_30");
    } else if (key === "pt_state") {
      v = String(v ?? "").slice(0, 100);
    } else {
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0) throw httpError(400, `${key} must be a non-negative number`);
      if (key.endsWith("_enabled")) v = n ? 1 : 0;
      else v = n;
    }
    sets.push(`${key} = ?`);
    vals.push(v);
  }
  if (sets.length) {
    await db().query(`UPDATE payroll_settings SET ${sets.join(", ")}, updated_by = ? WHERE org_id = ?`, [...vals, actorId, orgId]);
  }
  return getSettings(orgId);
}

export function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

// ------------------------------------------------------------------ structures

const STRUCTURE_COLS = `id, org_id, user_id, DATE_FORMAT(effective_from, '%Y-%m-%d') AS effective_from, monthly_gross, basic, hra,
  conveyance, medical, special_allowance, pf_enabled, pf_wage_mode, esi_enabled, pt_enabled, tds_enabled, split_mode,
  monthly_ctc, remarks, created_by, created_at, updated_at`;

function mapStructure(row) {
  if (!row) return null;
  const n = (v) => Number(v) || 0;
  return {
    ...row,
    monthly_gross: n(row.monthly_gross), basic: n(row.basic), hra: n(row.hra), conveyance: n(row.conveyance),
    medical: n(row.medical), special_allowance: n(row.special_allowance), monthly_ctc: n(row.monthly_ctc),
    pf_enabled: n(row.pf_enabled), esi_enabled: n(row.esi_enabled), pt_enabled: n(row.pt_enabled), tds_enabled: n(row.tds_enabled),
  };
}

/** Structure in force on a date (latest effective_from on or before it). */
export async function getStructureAsOf(orgId, userId, onDate) {
  const [[row]] = await db().query(
    `SELECT ${STRUCTURE_COLS} FROM payroll_salary_structures
     WHERE org_id = ? AND user_id = ? AND effective_from <= ? ORDER BY effective_from DESC LIMIT 1`,
    [orgId, userId, onDate],
  );
  return mapStructure(row);
}

/** Current structure (today), or the next upcoming one if none is in force yet. */
export async function getCurrentStructure(orgId, userId) {
  const current = await getStructureAsOf(orgId, userId, ymd(new Date()));
  if (current) return current;
  const [[next]] = await db().query(
    `SELECT ${STRUCTURE_COLS} FROM payroll_salary_structures WHERE org_id = ? AND user_id = ? ORDER BY effective_from ASC LIMIT 1`,
    [orgId, userId],
  );
  return mapStructure(next);
}

export async function getStructureHistory(orgId, userId) {
  const [rows] = await db().query(
    `SELECT ${STRUCTURE_COLS} FROM payroll_salary_structures WHERE org_id = ? AND user_id = ? ORDER BY effective_from DESC`,
    [orgId, userId],
  );
  return rows.map(mapStructure);
}

/**
 * Build a structure from input. split_mode "auto" derives components from monthly_gross;
 * "custom" takes the components as given (gross = their sum).
 */
export function buildStructure(input, settings) {
  const mode = input.split_mode === "custom" ? "custom" : "auto";
  const flag = (v, d = 1) => (v === undefined || v === null || v === "" ? d : Number(v) ? 1 : 0);
  let parts;
  if (mode === "auto") {
    const gross = Number(input.monthly_gross);
    if (!Number.isFinite(gross) || gross <= 0) throw httpError(400, "monthly_gross must be a positive number");
    if (gross > 10000000) throw httpError(400, "monthly_gross is too large");
    parts = splitGross(gross, settings);
  } else {
    const val = (k) => {
      const n = Number(input[k] ?? 0);
      if (!Number.isFinite(n) || n < 0) throw httpError(400, `${k} must be a non-negative number`);
      return Math.round(n);
    };
    parts = { basic: val("basic"), hra: val("hra"), conveyance: val("conveyance"), medical: val("medical"), special_allowance: val("special_allowance") };
    if (parts.basic <= 0) throw httpError(400, "basic must be greater than 0");
    parts.monthly_gross = parts.basic + parts.hra + parts.conveyance + parts.medical + parts.special_allowance;
  }
  const structure = {
    ...parts,
    split_mode: mode,
    pf_enabled: flag(input.pf_enabled),
    pf_wage_mode: ["ceiling", "actual"].includes(input.pf_wage_mode) ? input.pf_wage_mode : settings.default_pf_wage_mode,
    esi_enabled: flag(input.esi_enabled),
    pt_enabled: flag(input.pt_enabled),
    tds_enabled: flag(input.tds_enabled),
  };
  const preview = previewStructure(structure, settings);
  return { structure: { ...structure, monthly_ctc: preview.monthly_ctc }, preview };
}

export async function saveStructure(orgId, userId, input, actorId) {
  const settings = await getSettings(orgId);
  const { structure, preview } = buildStructure(input, settings);
  const eff = /^\d{4}-\d{2}-\d{2}$/.test(String(input.effective_from || "")) ? String(input.effective_from) : ymd(new Date(new Date().getFullYear(), new Date().getMonth(), 1));
  const remarks = input.remarks ? String(input.remarks).slice(0, 255) : null;
  const conn = await db().getConnection();
  try {
    await conn.beginTransaction();
    await conn.query(
      `INSERT INTO payroll_salary_structures
        (org_id, user_id, effective_from, monthly_gross, basic, hra, conveyance, medical, special_allowance,
         pf_enabled, pf_wage_mode, esi_enabled, pt_enabled, tds_enabled, split_mode, monthly_ctc, remarks, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE monthly_gross = VALUES(monthly_gross), basic = VALUES(basic), hra = VALUES(hra),
         conveyance = VALUES(conveyance), medical = VALUES(medical), special_allowance = VALUES(special_allowance),
         pf_enabled = VALUES(pf_enabled), pf_wage_mode = VALUES(pf_wage_mode), esi_enabled = VALUES(esi_enabled),
         pt_enabled = VALUES(pt_enabled), tds_enabled = VALUES(tds_enabled), split_mode = VALUES(split_mode),
         monthly_ctc = VALUES(monthly_ctc), remarks = VALUES(remarks), created_by = VALUES(created_by)`,
      [orgId, userId, eff, structure.monthly_gross, structure.basic, structure.hra, structure.conveyance, structure.medical,
        structure.special_allowance, structure.pf_enabled, structure.pf_wage_mode, structure.esi_enabled, structure.pt_enabled,
        structure.tds_enabled, structure.split_mode, structure.monthly_ctc, remarks, actorId],
    );
    // Keep the legacy employee_salary row in step (older screens read it).
    await conn.query(
      `INSERT INTO employee_salary (employee_id, org_id, basic_salary, house_rent_allowance, special_allowance, convey)
       VALUES (?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE basic_salary = VALUES(basic_salary), house_rent_allowance = VALUES(house_rent_allowance),
         special_allowance = VALUES(special_allowance), convey = VALUES(convey)`,
      [userId, orgId, structure.basic, structure.hra, structure.special_allowance + structure.medical, structure.conveyance],
    );
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
  return { structure: await getStructureAsOf(orgId, userId, eff), preview };
}

// ------------------------------------------------------------------ attendance -> payable days

function eachDate(from, to, fn) {
  const d = new Date(`${from}T00:00:00`);
  const end = new Date(`${to}T00:00:00`);
  while (d <= end) {
    fn(ymd(d));
    d.setDate(d.getDate() + 1);
  }
}

async function loadLeaveDays(userId, orgId, from, to) {
  const [[rows], [legacy]] = await Promise.all([
    db().query(
      `SELECT el.leave_type_id, el.leave_duration, DATE_FORMAT(el.start_date, '%Y-%m-%d') s, DATE_FORMAT(el.end_date, '%Y-%m-%d') e,
              COALESCE(lt.leave_type_name, IF(el.leave_type_id = 0, 'Unpaid leave', 'Leave')) AS name
       FROM employee_leave el LEFT JOIN leave_types lt ON lt.id = el.leave_type_id
       WHERE el.user_id = ? AND el.org_id = ? AND LOWER(el.leave_status) = 'approved' AND el.start_date <= ? AND el.end_date >= ?`,
      [userId, orgId, to, from],
    ),
    db().query(
      `SELECT DATE_FORMAT(start_date, '%Y-%m-%d') s, DATE_FORMAT(end_date, '%Y-%m-%d') e, COALESCE(leave_type, 'Leave') AS name
       FROM leave_quiry WHERE user_id = ? AND org_id = ? AND LOWER(status) = 'approved' AND start_date <= ? AND end_date >= ?`,
      [userId, orgId, to, from],
    ).catch(() => [[]]),
  ]);
  const map = new Map();
  const add = (r, paid, fraction) =>
    eachDate(r.s < from ? from : r.s, r.e > to ? to : r.e, (date) => {
      const prev = map.get(date);
      const days = Math.min(1, (prev?.days ?? 0) + fraction);
      map.set(date, { days, paid: prev ? prev.paid && paid : paid, name: r.name });
    });
  for (const r of rows) {
    const fraction = r.leave_duration === "half_day" ? 0.5 : r.leave_duration === "short_leave" ? 0.25 : 1;
    add(r, Number(r.leave_type_id) !== 0, fraction);
  }
  for (const r of legacy) add(r, !/unpaid|lwp|lop/i.test(r.name), 1);
  return map;
}

async function loadRegularizedDates(userId, orgId, from, to) {
  const [rows] = await db().query(
    `SELECT DATE_FORMAT(action_date, '%Y-%m-%d') d FROM regularization
     WHERE user_id = ? AND org_id = ? AND reg_status = 'approved' AND action_date BETWEEN ? AND ?`,
    [userId, orgId, from, to],
  );
  return new Set(rows.map((r) => r.d));
}

/** Effective joining date: eSSL date of joining when real, otherwise the first attendance record. */
async function loadJoinDate(userId, orgId, identity) {
  const doj = identity?.date_of_joining ? ymd(new Date(identity.date_of_joining)) : null;
  if (doj && doj > "2019-01-01") return doj;
  const [[[essl]], [[portal]]] = await Promise.all([
    identity?.essl_employee_id
      ? db().query("SELECT DATE_FORMAT(MIN(AttendanceDate), '%Y-%m-%d') d FROM essl_attendance_logs WHERE essl_employee_id = ?", [identity.essl_employee_id])
      : [[{ d: null }]],
    db().query("SELECT DATE_FORMAT(MIN(attendance_date), '%Y-%m-%d') d FROM attendance WHERE user_id = ? AND org_id = ?", [userId, orgId]),
  ]);
  const dates = [essl?.d, portal?.d].filter(Boolean).sort();
  return dates[0] || null;
}

/** Classify each day of the month for pay. */
export function classifyDays(days, { leaves, regularized, joinDate, exempt, settings }) {
  const out = [];
  const t = {
    present_days: 0, half_days: 0, absent_days: 0, paid_leave_days: 0, unpaid_leave_days: 0, weekly_off_days: 0,
    holiday_days: 0, regularized_days: 0, late_count: 0, not_joined_days: 0, short_leave_days: 0, day_lop: 0,
  };
  for (const d of days) {
    const leave = leaves.get(d.date);
    const reg = regularized.has(d.date);
    const raw = String(d.status || "");
    // under the policy a punched day can still count as a leave (e.g. left before 1:45 PM)
    const attended = Boolean(d.check_in) && !(d.policy && raw === "absent" && !exempt);
    let kind;
    let lop = 0;
    let note = null;
    let late = false;

    if (joinDate && d.date < joinDate) {
      kind = "not_joined";
      t.not_joined_days += 1;
    } else if ((raw === "weekly_off" || raw === "holiday") && !attended) {
      kind = raw;
      if (raw === "weekly_off") t.weekly_off_days += 1;
      else t.holiday_days += 1;
      note = d.holiday_name;
    } else if (reg && !d.policy) {
      kind = "regularized";
      t.present_days += 1;
      t.regularized_days += 1;
      note = "Regularization approved";
    } else if (raw === "leave" && !leave) {
      kind = "paid_leave";
      t.paid_leave_days += 1;
      note = leave?.name ?? d.essl_status ?? "Leave";
    } else if (raw === "half_day") {
      kind = "half_day";
      t.half_days += 1;
      late = Boolean(d.policy && d.is_late && !exempt);
      if (late) t.late_count += 1;
      if (exempt) note = "Counted as full day (payroll exception)";
      else if (leave) {
        const cover = Math.min(0.5, leave.days);
        if (leave.paid) t.paid_leave_days += cover;
        else { t.unpaid_leave_days += cover; lop += cover; }
        lop += Math.max(0, settings.half_day_lop - cover);
        note = `${leave.name} (${cover} day)`;
      } else lop = settings.half_day_lop;
    } else if (raw === "short_leave") {
      kind = "short_leave";
      t.present_days += 1;
      t.short_leave_days += 1;
      lop = exempt || leave?.paid ? 0 : settings.short_leave_lop;
    } else if (attended || raw === "present" || raw === "late") {
      kind = "present";
      t.present_days += 1;
      late = !exempt && (d.policy ? d.is_late : Number(d.late_by_min) > 0 || raw === "late");
      if (late) t.late_count += 1;
    } else {
      // absent / no record on a working day
      if (leave) {
        kind = leave.paid ? "paid_leave" : "unpaid_leave";
        if (leave.paid) t.paid_leave_days += leave.days;
        else { t.unpaid_leave_days += leave.days; lop += leave.days; }
        const uncovered = 1 - leave.days;
        if (uncovered > 0) { lop += uncovered; t.absent_days += uncovered; }
        note = leave.name;
      } else {
        kind = "absent";
        t.absent_days += 1;
        lop = 1;
      }
    }
    if (d.policy) {
      if (d.regularized && kind !== "not_joined") t.regularized_days += 1;
      note = [note, d.policy_note].filter((n, i, a) => n && a.indexOf(n) === i).join(" · ") || null;
    }
    t.day_lop += lop;
    out.push({
      date: d.date, weekday: d.weekday, kind, lop, late, late_by_min: Number(d.late_by_min) || 0,
      check_in: d.check_in, check_out: d.check_out, duration_min: d.duration_min, note,
    });
  }
  const sets = settings.lates_per_deduction > 0 ? Math.floor(t.late_count / settings.lates_per_deduction) : 0;
  t.late_deduction_days = sets * settings.late_deduction_days;
  // No paid working day in the whole month (absent / unpaid throughout): weekly offs and holidays are not paid either.
  const workedOrPaid = t.present_days + t.half_days + t.paid_leave_days;
  t.offs_unpaid = 0;
  if (workedOrPaid === 0 && t.weekly_off_days + t.holiday_days > 0) {
    t.offs_unpaid = t.weekly_off_days + t.holiday_days;
    t.day_lop += t.offs_unpaid;
    for (const row of out) {
      if (row.kind === "weekly_off" || row.kind === "holiday") {
        row.lop = 1;
        row.note = "Not paid — no working day attended or on paid leave this month";
      }
    }
  }
  return { days: out, totals: t };
}

// ------------------------------------------------------------------ payslip

async function loadEmployeeSnapshot(userId, orgId, identity) {
  const [[[bank]], [[org]], [[addr]], [[desig]]] = await Promise.all([
    db().query("SELECT bank_name, account_number, ifsc_code, uan_number FROM employees_bank_info WHERE user_id = ? AND org_id = ? LIMIT 1", [userId, orgId]),
    db().query("SELECT org_name, org_email, org_phone FROM apt_organizations WHERE id = ?", [orgId]),
    db().query("SELECT address_line, city, state, zip_code FROM organization_address WHERE org_id = ? LIMIT 1", [orgId]),
    db().query(
      `SELECT d.designation_name FROM apt_user_designations ud JOIN apt_designations d ON d.id = ud.designation_id
       WHERE ud.user_id = ? AND ud.org_id = ? ORDER BY ud.assigned_at DESC LIMIT 1`,
      [userId, orgId],
    ),
  ]);
  const clean = (v) => (v && v !== "Default" ? v : null);
  const acct = bank?.account_number ? String(bank.account_number) : null;
  return {
    user_id: userId,
    name: identity?.user_name ?? null,
    emp_code: identity?.emp_code || identity?.employee_code || identity?.device_code || null,
    email: identity?.user_email ?? null,
    designation: desig?.designation_name || clean(identity?.designation),
    department: clean(identity?.department_name),
    role: identity?.role_name ?? null,
    uan: bank?.uan_number || null,
    bank_name: bank?.bank_name || null,
    bank_account: acct ? `XXXX${acct.slice(-4)}` : null,
    ifsc: bank?.ifsc_code || null,
    organization: {
      name: org?.org_name ?? null,
      address: addr
        ? [addr.address_line, ...[addr.city, addr.state, addr.zip_code].filter((p) => p && !String(addr.address_line || "").toLowerCase().includes(String(p).toLowerCase()))]
            .filter(Boolean).join(", ")
        : null,
      email: org?.org_email ?? null,
      phone: org?.org_phone ?? null,
    },
  };
}

/** Compute (not store) a payslip. Returns null when the employee has no salary structure for the month. */
export async function computePayslip(orgId, userId, year, month, settingsIn) {
  const settings = settingsIn || (await getSettings(orgId));
  const daysInMonth = new Date(year, month, 0).getDate();
  const from = `${year}-${pad(month)}-01`;
  const to = `${year}-${pad(month)}-${pad(daysInMonth)}`;
  const structure = await getStructureAsOf(orgId, userId, to);
  if (!structure) return null;
  const identity = await loadIdentity(userId, orgId);
  if (!identity) return null;

  const [days, leaves, regularized, joinDate, employee] = await Promise.all([
    loadMonthDays(userId, orgId, identity.essl_employee_id, year, month),
    loadLeaveDays(userId, orgId, from, to),
    loadRegularizedDates(userId, orgId, from, to),
    loadJoinDate(userId, orgId, identity),
    loadEmployeeSnapshot(userId, orgId, identity),
  ]);
  const code = String(employee.emp_code || "").toUpperCase();
  const exempt = Boolean(code) && settings.late_exempt_emp_codes.includes(code);
  const { days: dayRows, totals } = classifyDays(days, { leaves, regularized, joinDate, exempt, settings });
  const found = await monthSandwiches(orgId, [userId], { year, month }, { days: new Map([[Number(userId), days]]) });
  const sandwiches = found && addToPay(dayRows, totals, found.get(Number(userId)) ?? []);

  const lateLeaveDays = days.some((d) => d.policy) ? await lateDaysCoveredByLeave(orgId, userId, year, month, totals.late_deduction_days) : 0;
  totals.late_deduction_days -= lateLeaveDays;

  const basisDays = settings.pay_days_basis === "fixed_30" ? 30 : daysInMonth;
  const lopDays = money2(totals.day_lop + totals.late_deduction_days);
  const payableDays = money2(Math.max(0, Math.min(basisDays, basisDays - totals.not_joined_days - lopDays)));
  const calc = computeSalary(structure, { payableDays, basisDays, period: { year, month } }, settings);
  const hasRecords = days.some((d) => d.source);

  return {
    org_id: orgId,
    user_id: userId,
    structure_id: structure.id,
    period_year: year,
    period_month: month,
    payslip_no: `PS-${year}${pad(month)}-${String(employee.emp_code || userId).replace(/[^A-Za-z0-9]/g, "")}`,
    days_in_month: daysInMonth,
    pay_basis_days: basisDays,
    ...Object.fromEntries(
      ["present_days", "half_days", "absent_days", "paid_leave_days", "unpaid_leave_days", "weekly_off_days", "holiday_days",
        "regularized_days", "not_joined_days"].map((k) => [k, money2(totals[k])]),
    ),
    late_count: totals.late_count,
    late_deduction_days: money2(totals.late_deduction_days),
    sandwich_days: money2(totals.sandwich_days),
    lop_days: lopDays,
    payable_days: payableDays,
    fixed_gross: calc.fixed.gross,
    earned_basic: calc.earned.basic,
    earned_hra: calc.earned.hra,
    earned_conveyance: calc.earned.conveyance,
    earned_medical: calc.earned.medical,
    earned_special: calc.earned.special,
    gross_earned: calc.earned.gross,
    lop_amount: calc.lop_amount,
    pf_wages: calc.pf.pf_wages,
    employee_pf: calc.pf.employee_pf,
    esi_employee: calc.esi.esi_employee,
    professional_tax: calc.professional_tax,
    tds: calc.tds,
    total_deductions: calc.total_deductions,
    net_pay: calc.net_pay,
    eps_wages: calc.pf.eps_wages,
    employer_eps: calc.employer.eps,
    employer_epf: calc.employer.epf,
    employer_edli: calc.employer.edli,
    employer_pf_admin: calc.employer.pf_admin,
    employer_esi: calc.employer.esi,
    ctc_month: calc.ctc_month,
    employee,
    attendance: {
      join_date: joinDate, payroll_exception: exempt, has_records: hasRecords, short_leave_days: totals.short_leave_days,
      offs_unpaid: totals.offs_unpaid, late_leave_days: lateLeaveDays, sandwiches, days: dayRows,
    },
    calc: {
      structure: {
        effective_from: structure.effective_from, basic: structure.basic, hra: structure.hra, conveyance: structure.conveyance,
        medical: structure.medical, special_allowance: structure.special_allowance, pf_enabled: structure.pf_enabled,
        pf_wage_mode: structure.pf_wage_mode, esi_enabled: structure.esi_enabled, pt_enabled: structure.pt_enabled, tds_enabled: structure.tds_enabled,
      },
      ratio: calc.ratio,
      esi_applicable: calc.esi.esi_applicable,
      esi_wages: calc.esi.esi_wages,
      pf_base: calc.pf.pf_base,
      pf_limits: pfLimits({ year, month }, settings),
      gratuity: calc.employer.gratuity,
      tds_annual: calc.tds_annual,
      rates: {
        pf_employee_rate: settings.pf_employee_rate, pf_employer_rate: settings.pf_employer_rate, eps_rate: settings.eps_rate,
        pf_wage_ceiling: money2(pfLimits({ year, month }, settings).reduce((a, l) => a + l.ceiling * l.share, 0)), edli_rate: settings.edli_rate, pf_admin_rate: settings.pf_admin_rate,
        esi_employee_rate: settings.esi_employee_rate, esi_employer_rate: settings.esi_employer_rate, esi_wage_limit: settings.esi_wage_limit,
        pt_enabled: settings.pt_enabled, tds_enabled: settings.tds_enabled, pt_state: settings.pt_state, pay_days_basis: settings.pay_days_basis,
        lates_per_deduction: settings.lates_per_deduction, late_deduction_days: settings.late_deduction_days,
        half_day_lop: settings.half_day_lop, short_leave_lop: settings.short_leave_lop,
      },
    },
  };
}

const PAYSLIP_NUMERIC = [
  "present_days", "half_days", "absent_days", "paid_leave_days", "unpaid_leave_days", "weekly_off_days", "holiday_days",
  "regularized_days", "late_deduction_days", "sandwich_days", "not_joined_days", "lop_days", "payable_days", "fixed_gross", "earned_basic",
  "earned_hra", "earned_conveyance", "earned_medical", "earned_special", "gross_earned", "lop_amount", "pf_wages", "employee_pf",
  "esi_employee", "professional_tax", "tds", "total_deductions", "net_pay", "eps_wages", "employer_eps", "employer_epf",
  "employer_edli", "employer_pf_admin", "employer_esi", "ctc_month",
];

function mapPayslipRow(row, { withDays = true } = {}) {
  if (!row) return null;
  const parse = (v) => {
    try { return v ? JSON.parse(v) : null; } catch { return null; }
  };
  const out = { ...row };
  for (const k of PAYSLIP_NUMERIC) out[k] = Number(row[k]) || 0;
  for (const k of ["days_in_month", "pay_basis_days", "late_count", "period_year", "period_month"]) out[k] = Number(row[k]) || 0;
  out.employee = parse(row.employee_json);
  out.attendance = parse(row.attendance_json);
  out.calc = parse(row.calc_json);
  if (!withDays && out.attendance) delete out.attendance.days;
  delete out.employee_json;
  delete out.attendance_json;
  delete out.calc_json;
  out.period_label = `${MONTH_NAMES[out.period_month - 1]} ${out.period_year}`;
  return out;
}

const PAYSLIP_SELECT = `SELECT p.*, DATE_FORMAT(p.generated_at, '%Y-%m-%d %H:%i:%s') AS generated_at,
  DATE_FORMAT(p.finalized_at, '%Y-%m-%d %H:%i:%s') AS finalized_at FROM payroll_payslips p`;

export async function getStoredPayslip(orgId, userId, year, month) {
  const [[row]] = await db().query(`${PAYSLIP_SELECT} WHERE p.org_id = ? AND p.user_id = ? AND p.period_year = ? AND p.period_month = ?`, [orgId, userId, year, month]);
  return mapPayslipRow(row);
}

/** Insert or refresh a draft payslip. Finalized payslips are never overwritten. */
async function upsertPayslip(slip, runId = null) {
  const cols = [
    "org_id", "user_id", "run_id", "structure_id", "period_year", "period_month", "payslip_no", "days_in_month", "pay_basis_days",
    ...PAYSLIP_NUMERIC, "late_count", "employee_json", "attendance_json", "calc_json",
  ];
  const values = cols.map((c) => {
    if (c === "run_id") return runId;
    if (c === "employee_json") return JSON.stringify(slip.employee);
    if (c === "attendance_json") return JSON.stringify(slip.attendance);
    if (c === "calc_json") return JSON.stringify(slip.calc);
    return slip[c];
  });
  const updates = cols.filter((c) => !["org_id", "user_id", "period_year", "period_month"].includes(c))
    .map((c) => (c === "run_id" ? "run_id = COALESCE(VALUES(run_id), run_id)" : `${c} = IF(status = 'finalized', ${c}, VALUES(${c}))`));
  await db().query(
    `INSERT INTO payroll_payslips (${cols.join(", ")}, status, generated_at) VALUES (${cols.map(() => "?").join(", ")}, 'draft', NOW())
     ON DUPLICATE KEY UPDATE ${updates.join(", ")}, generated_at = IF(status = 'finalized', generated_at, NOW())`,
    values,
  );
}

/**
 * Payslip for one employee and a completed month: the finalized copy if HR locked it,
 * otherwise freshly calculated from current attendance (and stored as a draft).
 */
export async function getOrComputePayslip(orgId, userId, year, month) {
  if (!isMonthComplete(year, month)) {
    throw httpError(409, `The ${MONTH_NAMES[month - 1]} ${year} payslip will be available from ${availableFrom(year, month)}, after the month ends.`);
  }
  const stored = await getStoredPayslip(orgId, userId, year, month);
  if (stored?.status === "finalized") return stored;
  const run = await getRun(orgId, year, month);
  if (run?.status === "finalized") {
    if (stored) return stored;
    throw httpError(404, "No payslip was generated for this month.");
  }
  const slip = await computePayslip(orgId, userId, year, month);
  if (!slip) {
    if (stored) return stored;
    throw httpError(404, "No salary structure was assigned for this month.");
  }
  await upsertPayslip(slip, run?.id ?? null);
  return getStoredPayslip(orgId, userId, year, month);
}

/** Completed months from a date's month on, newest first. */
function monthsSince(date, limit) {
  if (!date) return [];
  const [fy, fm] = date.split("-").map(Number);
  const last = lastCompletedMonth();
  const months = [];
  for (let k = last.year * 12 + (last.month - 1); k >= fy * 12 + (fm - 1) && months.length < limit; k--) {
    months.push({ year: Math.floor(k / 12), month: (k % 12) + 1 });
  }
  return months;
}

/** Months (completed, newest first) for which this employee can have a payslip. */
export async function listPayslipMonths(orgId, userId, limit = 12) {
  const [[first]] = await db().query(
    "SELECT DATE_FORMAT(MIN(effective_from), '%Y-%m-%d') d FROM payroll_salary_structures WHERE org_id = ? AND user_id = ?",
    [orgId, userId],
  );
  return monthsSince(first?.d, limit);
}

/**
 * Payslips of every completed month, newest first (at most `limit`). Same figures as getOrComputePayslip,
 * but months that were never opened are only calculated, not stored.
 */
export async function getPayslipHistory(orgId, userId, limit = 36) {
  const months = await listPayslipMonths(orgId, userId, limit);
  if (!months.length) return [];
  const settings = await getSettings(orgId);
  const [[rows], [runs]] = await Promise.all([
    db().query(`${PAYSLIP_SELECT} WHERE p.org_id = ? AND p.user_id = ?`, [orgId, userId]),
    db().query("SELECT period_year, period_month FROM payroll_runs WHERE org_id = ? AND status = 'finalized'", [orgId]),
  ]);
  const key = (r) => `${r.period_year}-${r.period_month}`;
  const stored = new Map(rows.map((r) => [key(r), mapPayslipRow(r, { withDays: false })]));
  const closed = new Set(runs.map(key));
  const one = async ({ year, month }) => {
    const saved = stored.get(`${year}-${month}`) ?? null;
    if (saved?.status === "finalized" || closed.has(`${year}-${month}`)) return saved;
    const slip = await computePayslip(orgId, userId, year, month, settings);
    if (!slip) return saved;
    delete slip.attendance.days;
    return { ...slip, status: "draft", period_label: `${MONTH_NAMES[month - 1]} ${year}` };
  };
  const out = [];
  for (let i = 0; i < months.length; i += 4) out.push(...await Promise.all(months.slice(i, i + 4).map(one)));
  return out.filter(Boolean);
}

/**
 * Payslips of several people and months, same figures as opening them one by one.
 * Pairs without a payslip (no salary set for that month) are left out.
 */
export async function getPayslips(orgId, userIds, months) {
  const jobs = userIds.flatMap((userId) => months.map((m) => ({ userId, ...m })));
  const out = [];
  for (let i = 0; i < jobs.length; i += 6) {
    out.push(...await Promise.all(jobs.slice(i, i + 6).map((j) =>
      getOrComputePayslip(orgId, j.userId, j.year, j.month).catch((err) => {
        if (err.status === 404) return null;
        throw err;
      }))));
  }
  return out.filter(Boolean);
}

/** After a salary change: recalculate the saved, still open payslips it reaches. Finalized ones never change. */
export async function refreshDraftPayslips(orgId, userId, fromDate) {
  const [rows] = await db().query(
    `SELECT period_year y, period_month m FROM payroll_payslips
     WHERE org_id = ? AND user_id = ? AND status = 'draft' AND LAST_DAY(CONCAT(period_year, '-', period_month, '-01')) >= ?`,
    [orgId, userId, fromDate],
  );
  for (const { y, m } of rows) {
    await getOrComputePayslip(orgId, userId, y, m);
    const run = await getRun(orgId, y, m);
    if (run && run.status !== "finalized") await refreshRunTotals(run.id, orgId, y, m);
  }
  return rows.length;
}

/** Every completed month that can have payslips, newest first. */
export async function listOrgMonths(orgId, limit = 36) {
  const [[first]] = await db().query("SELECT DATE_FORMAT(MIN(effective_from), '%Y-%m-%d') d FROM payroll_salary_structures WHERE org_id = ?", [orgId]);
  return monthsSince(first?.d, limit).map((p) => ({ ...p, label: `${MONTH_NAMES[p.month - 1]} ${p.year}` }));
}

// ------------------------------------------------------------------ runs (whole org, one month)

export async function getRun(orgId, year, month) {
  const [[row]] = await db().query(
    `SELECT r.*, DATE_FORMAT(r.generated_at, '%Y-%m-%d %H:%i:%s') AS generated_at, DATE_FORMAT(r.finalized_at, '%Y-%m-%d %H:%i:%s') AS finalized_at,
            g.user_name AS generated_by_name, f.user_name AS finalized_by_name
     FROM payroll_runs r LEFT JOIN apt_users g ON g.id = r.generated_by LEFT JOIN apt_users f ON f.id = r.finalized_by
     WHERE r.org_id = ? AND r.period_year = ? AND r.period_month = ?`,
    [orgId, year, month],
  );
  if (!row) return null;
  for (const k of Object.keys(row)) if (k.startsWith("total_")) row[k] = Number(row[k]) || 0;
  return row;
}

async function refreshRunTotals(runId, orgId, year, month) {
  await db().query(
    `UPDATE payroll_runs r JOIN (
       SELECT COUNT(*) n, SUM(gross_earned) g, SUM(total_deductions) d, SUM(net_pay) net, SUM(employee_pf) epf,
              SUM(employer_eps + employer_epf) erpf, SUM(esi_employee + employer_esi) esi, SUM(tds) tds, SUM(ctc_month) ctc
       FROM payroll_payslips WHERE org_id = ? AND period_year = ? AND period_month = ?) t
     SET r.employees_count = t.n, r.total_gross = COALESCE(t.g, 0), r.total_deductions = COALESCE(t.d, 0), r.total_net = COALESCE(t.net, 0),
         r.total_employee_pf = COALESCE(t.epf, 0), r.total_employer_pf = COALESCE(t.erpf, 0), r.total_esi = COALESCE(t.esi, 0),
         r.total_tds = COALESCE(t.tds, 0), r.total_ctc = COALESCE(t.ctc, 0)
     WHERE r.id = ?`,
    [orgId, year, month, runId],
  );
}

/** Calculate (or recalculate) draft payslips for every active employee with a structure. */
export async function generateRun(orgId, year, month, actorId = null) {
  if (!isMonthComplete(year, month)) {
    throw httpError(409, `Payroll for ${MONTH_NAMES[month - 1]} ${year} can be run from ${availableFrom(year, month)}, after the month ends.`);
  }
  const existing = await getRun(orgId, year, month);
  if (existing?.status === "finalized") throw httpError(409, "This month's payroll is finalized. Reopen it to recalculate.");
  await db().query(
    `INSERT INTO payroll_runs (org_id, period_year, period_month, status, generated_by, generated_at) VALUES (?, ?, ?, 'draft', ?, NOW())
     ON DUPLICATE KEY UPDATE generated_by = VALUES(generated_by), generated_at = NOW()`,
    [orgId, year, month, actorId],
  );
  const run = await getRun(orgId, year, month);
  const settings = await getSettings(orgId);
  const [members] = await db().query(
    `SELECT DISTINCT m.user_id FROM apt_org_members m
     JOIN payroll_salary_structures s ON s.user_id = m.user_id AND s.org_id = m.org_id AND s.effective_from <= ?
     WHERE m.org_id = ? AND m.is_active = 1`,
    [`${year}-${pad(month)}-${pad(new Date(year, month, 0).getDate())}`, orgId],
  );
  let generated = 0;
  const failed = [];
  for (const { user_id: uid } of members) {
    try {
      const slip = await computePayslip(orgId, uid, year, month, settings);
      if (slip) {
        await upsertPayslip(slip, run.id);
        generated += 1;
      }
    } catch (err) {
      console.error(`[payroll] payslip ${year}-${month} user ${uid}:`, err.message);
      failed.push({ user_id: uid, error: err.message });
    }
  }
  await db().query("UPDATE payroll_payslips SET run_id = ? WHERE org_id = ? AND period_year = ? AND period_month = ?", [run.id, orgId, year, month]);
  await refreshRunTotals(run.id, orgId, year, month);
  return { run: await getRun(orgId, year, month), generated, failed };
}

export async function setRunStatus(orgId, year, month, status, actorId) {
  const run = await getRun(orgId, year, month);
  if (!run) throw httpError(404, "Run payroll for this month first.");
  if (status === "finalized") {
    // close open month-end choices first, so the payslips being locked match the leave balances
    for (const s of await autoSettle(orgId, { year, month })) await getOrComputePayslip(orgId, s.user_id, year, month);
    await db().query("UPDATE payroll_runs SET status = 'finalized', finalized_by = ?, finalized_at = NOW() WHERE id = ?", [actorId, run.id]);
    await db().query("UPDATE payroll_payslips SET status = 'finalized', finalized_at = NOW() WHERE org_id = ? AND period_year = ? AND period_month = ?", [orgId, year, month]);
  } else {
    await db().query("UPDATE payroll_runs SET status = 'draft', finalized_by = NULL, finalized_at = NULL WHERE id = ?", [run.id]);
    await db().query("UPDATE payroll_payslips SET status = 'draft', finalized_at = NULL WHERE org_id = ? AND period_year = ? AND period_month = ?", [orgId, year, month]);
  }
  return getRun(orgId, year, month);
}

export async function listRunPayslips(orgId, year, month) {
  const [rows] = await db().query(`${PAYSLIP_SELECT} WHERE p.org_id = ? AND p.period_year = ? AND p.period_month = ? ORDER BY p.user_id`, [orgId, year, month]);
  return rows.map((r) => mapPayslipRow(r, { withDays: false }));
}

/** All active employees with their current structure (for the HR list). */
export async function listEmployeesWithStructures(orgId) {
  const today = ymd(new Date());
  const settings = await getSettings(orgId);
  const [rows] = await db().query(
    `SELECT u.id AS user_id, u.user_name, u.user_email, u.user_image, m.emp_code, r.role_name, ${workingSql("m.user_id", "m.org_id")} AS working,
            e.device_code,
            COALESCE((SELECT od.department_name FROM org_department_members dm JOIN org_departments od ON od.id = dm.department_id
                       WHERE dm.user_id = u.id AND dm.org_id = m.org_id LIMIT 1), d.department_name) AS department_name,
            s.id AS structure_id, DATE_FORMAT(s.effective_from, '%Y-%m-%d') AS effective_from, s.monthly_gross, s.basic, s.hra,
            s.conveyance, s.medical, s.special_allowance, s.pf_enabled, s.pf_wage_mode, s.esi_enabled, s.pt_enabled, s.tds_enabled,
            s.monthly_ctc, s.split_mode
     FROM apt_org_members m
     JOIN apt_users u ON u.id = m.user_id
     LEFT JOIN apt_user_roles ur ON ur.user_id = u.id AND ur.org_id = m.org_id
     LEFT JOIN apt_roles r ON r.id = ur.role_id
     LEFT JOIN essl_employees e ON e.portal_user_id = u.id
     LEFT JOIN essl_departments d ON d.essl_department_id = e.essl_department_id
     LEFT JOIN payroll_salary_structures s ON s.id = (
       SELECT s2.id FROM payroll_salary_structures s2 WHERE s2.org_id = m.org_id AND s2.user_id = m.user_id
       ORDER BY (s2.effective_from <= ?) DESC, IF(s2.effective_from <= ?, s2.effective_from, NULL) DESC, s2.effective_from ASC LIMIT 1)
     WHERE m.org_id = ? AND m.is_active = 1
     GROUP BY u.id
     ORDER BY u.user_name`,
    [today, today, orgId],
  );
  return rows.map((row) => {
    const structure = row.structure_id ? mapStructure({ ...row, id: row.structure_id }) : null;
    const preview = structure ? previewStructure(structure, settings) : null;
    return {
      user_id: row.user_id,
      user_name: row.user_name,
      user_email: row.user_email,
      user_image: row.user_image,
      working: Boolean(row.working),
      emp_code: row.emp_code || row.device_code || null,
      role_name: row.role_name,
      department_name: row.department_name && row.department_name !== "Default" ? row.department_name : null,
      structure: structure
        ? {
            id: structure.id, effective_from: structure.effective_from, monthly_gross: structure.monthly_gross, basic: structure.basic,
            pf_enabled: structure.pf_enabled, pf_wage_mode: structure.pf_wage_mode, split_mode: structure.split_mode,
          }
        : null,
      summary: preview
        ? {
            employee_pf: preview.deductions.employee_pf, esi_employee: preview.deductions.esi_employee, tds: preview.deductions.tds,
            professional_tax: preview.deductions.professional_tax, total_deductions: preview.deductions.total,
            net_take_home: preview.net_take_home, employer_pf: preview.employer.eps + preview.employer.epf, monthly_ctc: preview.monthly_ctc,
          }
        : null,
    };
  });
}
