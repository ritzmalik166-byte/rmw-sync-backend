/**
 * Shift based attendance and salary for a month. For testing next to the current calculation: it only reads,
 * never stores a payslip and never changes a balance.
 *
 *   punches, leave, holidays, corrections  loadPolicyDays (shared with the current calculation)
 *   what each day counts as                judgeDay, by the shift the person is on that day
 *   days lost                              classifyDays (the payroll rules, unchanged)
 *   money                                  computeSalary (the payroll calculator, unchanged)
 *
 * To make this the main calculation later, let loadMonthDays return monthDays() from here.
 */
import { pool } from "../../db/connect.js";
import { lateDaysCoveredByLeave } from "../policy/lateSettlement.js";
import { getVersions, monthSandwiches, windowOf } from "../policy/sandwichPolicy.js";
import { addToPay } from "../policy/sandwichRules.js";
import { POLICY_DEFAULTS } from "../policy/dayRule.js";
import { loadPolicyDays, ymd } from "../policy/policyDays.js";
import { computeSalary, money2, pfLimits } from "../payroll/payrollCalculator.js";
import { MONTH_NAMES, classifyDays, getSettings, parsePeriod } from "../payroll/payrollService.js";
import { judgeDay, resolveShift, summarizeDays } from "./shiftRules.js";
import { loadAssignments, loadPeople, loadShifts } from "./shiftSetup.js";

const db = () => pool.promise();
const fail = (status, message) => Object.assign(new Error(message), { status });
const pad = (n) => String(n).padStart(2, "0");

export function periodOf(query) {
  const p = parsePeriod(query);
  if (!p) throw fail(400, "Choose a month.");
  const now = new Date();
  if (p.year * 12 + p.month > now.getFullYear() * 12 + now.getMonth() + 1) throw fail(400, "This month has not started yet.");
  const days = new Date(p.year, p.month, 0).getDate();
  const today = ymd(now);
  const from = `${p.year}-${pad(p.month)}-01`, to = `${p.year}-${pad(p.month)}-${pad(days)}`;
  return { ...p, days, from, to, today, label: `${MONTH_NAMES[p.month - 1]} ${p.year}`, in_progress: to >= today };
}

/** First day with any attendance, per person: absences are only counted from there. */
async function loadFirstDays(orgId, ids) {
  const [rows] = await db().query(
    `SELECT u, DATE_FORMAT(MIN(d),'%Y-%m-%d') d FROM (
       SELECT user_id u, MIN(attendance_date) d FROM attendance WHERE org_id = ? AND user_id IN (?) GROUP BY user_id
       UNION ALL SELECT e.portal_user_id, MIN(a.AttendanceDate) FROM essl_attendance_logs a JOIN essl_employees e ON e.essl_employee_id = a.essl_employee_id
                 WHERE e.portal_user_id IN (?) GROUP BY e.portal_user_id) x GROUP BY u`, [orgId, ids, ids]);
  return new Map(rows.map((r) => [Number(r.u), r.d]));
}

const brief = (s) => ({ id: s.id, shift_name: s.shift_name, start_time: s.start_time, end_time: s.end_time, working_days: s.working_days, rules: s.rules });

/** Everyone's month: `days` by their shift, `current` as the company policy judges the same punches today. */
export async function monthDays(orgId, people, period) {
  if (!people.length) return { rows: [], policy: null, firstDays: new Map() };
  const ids = people.map((p) => p.user_id);
  const [{ policy, fallback, shifts }, { byDepartment, byUser }, firstDays] = await Promise.all([loadShifts(orgId), loadAssignments(orgId), loadFirstDays(orgId, ids)]);
  const facts = await loadPolicyDays(orgId, ids, period.from, period.to, policy ?? POLICY_DEFAULTS);
  const clock = new Date();
  const now = { today: period.today, minutes: clock.getHours() * 60 + clock.getMinutes() };
  const rows = people.map((person) => {
    const current = [...facts.get(person.user_id).values()];
    const used = new Map(); // shifts of the month, in order
    const days = current.map((day) => {
      const { shift_id: id, source } = resolveShift(day.date, { own: byUser.get(person.user_id), department: byDepartment.get(person.department_id) });
      const shift = shifts.get(id) ?? fallback;
      if (!used.has(shift.id)) used.set(shift.id, { ...brief(shift), source, from: day.date });
      return {
        ...judgeDay(day, { shift, rules: shift.rules, now, firstDay: firstDays.get(person.user_id) }), shift_id: shift.id,
        // days before the policy started were judged by older rules, so there is nothing to compare with
        current: policy && day.date >= policy.effective_from ? { status: day.status, is_late: day.is_late } : null,
      };
    });
    return { person, days, current, shifts: [...used.values()] };
  });
  return { rows, policy, firstDays };
}

const publicPerson = (p) => ({ working: p.working, user_id: p.user_id, user_name: p.user_name, user_image: p.user_image, emp_code: p.emp_code, department_id: p.department_id, department_name: p.department_name });
const differs = (d) => Boolean(d.current) && (d.current.status !== d.status || Boolean(d.current.is_late) !== Boolean(d.is_late));

/** The punches do not fit the shift: weekly offs were worked while working days were missed. HR should check the shift. */
const looksWrong = (s) => s.worked_off >= 2 && s.absent >= 2;

export async function attendanceList(orgId, query) {
  const period = periodOf(query);
  const { rows } = await monthDays(orgId, await loadPeople(orgId), period);
  return {
    period,
    employees: rows.map(({ person, days, shifts }) => {
      const summary = summarizeDays(days, period.today);
      return {
        ...publicPerson(person), shifts, summary, changed_days: days.filter((d) => d.date <= period.today && differs(d)).length, check_shift: looksWrong(summary),
        strip: days.map((d) => (d.is_late && d.status === "present" ? "late" : d.status)),
      };
    }),
  };
}

async function onePerson(orgId, userId) {
  const [person] = await loadPeople(orgId, Number(userId) || 0);
  if (!person || !Number(userId)) throw fail(404, "This employee was not found, or is not on a shift.");
  return person;
}

export async function attendanceOf(orgId, userId, query) {
  const period = periodOf(query);
  const { rows: [row] } = await monthDays(orgId, [await onePerson(orgId, userId)], period);
  return { period, employee: publicPerson(row.person), shifts: row.shifts, summary: summarizeDays(row.days, period.today), days: row.days };
}

// ------------------------------------------------------------------ salary

/** What payroll needs besides the days, for many people at once (same sources as computePayslip). */
export async function loadPayInputs(orgId, ids, { from, to, year, month }) {
  const [settings, [structures], [leaves], [legacy], [regs], [joined], [settlements], firstDays] = await Promise.all([
    getSettings(orgId),
    db().query(
      `SELECT s.*, DATE_FORMAT(s.effective_from,'%Y-%m-%d') effective_from FROM payroll_salary_structures s
       JOIN (SELECT user_id, MAX(effective_from) f FROM payroll_salary_structures WHERE org_id = ? AND user_id IN (?) AND effective_from <= ? GROUP BY user_id) x
         ON x.user_id = s.user_id AND x.f = s.effective_from WHERE s.org_id = ?`, [orgId, ids, to, orgId]),
    db().query(
      `SELECT l.user_id u, l.leave_type_id, l.leave_duration, DATE_FORMAT(l.start_date,'%Y-%m-%d') s, DATE_FORMAT(l.end_date,'%Y-%m-%d') e,
              COALESCE(t.leave_type_name, IF(l.leave_type_id = 0, 'Unpaid leave', 'Leave')) name
       FROM employee_leave l LEFT JOIN leave_types t ON t.id = l.leave_type_id
       WHERE l.org_id = ? AND l.user_id IN (?) AND LOWER(l.leave_status) = 'approved' AND l.start_date <= ? AND l.end_date >= ?`, [orgId, ids, to, from]),
    db().query(
      `SELECT user_id u, DATE_FORMAT(start_date,'%Y-%m-%d') s, DATE_FORMAT(end_date,'%Y-%m-%d') e, COALESCE(leave_type,'Leave') name
       FROM leave_quiry WHERE org_id = ? AND user_id IN (?) AND LOWER(status) = 'approved' AND start_date <= ? AND end_date >= ?`, [orgId, ids, to, from]).catch(() => [[]]),
    db().query("SELECT user_id u, DATE_FORMAT(action_date,'%Y-%m-%d') d FROM regularization WHERE org_id = ? AND user_id IN (?) AND reg_status = 'approved' AND action_date BETWEEN ? AND ?", [orgId, ids, from, to]),
    db().query("SELECT portal_user_id u, DATE_FORMAT(date_of_joining,'%Y-%m-%d') d FROM essl_employees WHERE portal_user_id IN (?)", [ids]),
    db().query("SELECT user_id u FROM late_settlements WHERE org_id = ? AND user_id IN (?) AND period_year = ? AND period_month = ? AND status <> 'cancelled'", [orgId, ids, year, month]),
    loadFirstDays(orgId, ids),
  ]);
  const leaveBy = new Map(ids.map((id) => [id, new Map()]));
  const addLeave = (r, paid, fraction) => {
    const map = leaveBy.get(r.u), last = r.e > to ? to : r.e;
    for (const d = new Date(`${r.s < from ? from : r.s}T00:00:00`); ymd(d) <= last; d.setDate(d.getDate() + 1)) {
      const prev = map.get(ymd(d));
      map.set(ymd(d), { days: Math.min(1, (prev?.days ?? 0) + fraction), paid: prev ? prev.paid && paid : paid, name: r.name });
    }
  };
  for (const r of leaves) addLeave(r, Number(r.leave_type_id) !== 0, r.leave_duration === "half_day" ? 0.5 : r.leave_duration === "short_leave" ? 0.25 : 1);
  for (const r of legacy) addLeave(r, !/unpaid|lwp|lop/i.test(r.name), 1);
  const doj = new Map(joined.map((r) => [r.u, r.d]));
  const settled = new Set(settlements.map((r) => r.u));
  const structureBy = new Map(structures.map((s) => [s.user_id, s]));
  return {
    settings,
    of: (person) => ({
      structure: structureBy.get(person.user_id) ?? null, leaves: leaveBy.get(person.user_id),
      regularized: new Set(regs.filter((r) => r.u === person.user_id).map((r) => r.d)),
      // a real joining date from the machine, otherwise the first attendance
      joinDate: doj.get(person.user_id) > "2019-01-01" ? doj.get(person.user_id) : firstDays.get(person.user_id) ?? null,
      exempt: Boolean(person.emp_code) && settings.late_exempt_emp_codes.includes(String(person.emp_code).toUpperCase()),
      lateLeave: (penalty) => (settled.has(person.user_id) ? lateDaysCoveredByLeave(orgId, person.user_id, year, month, penalty) : 0),
    }),
  };
}

/**
 * Turn judged days into a payslip (the shape the payslip screens show). In a running month the days still to come are
 * taken as worked, so the result is an estimate; someone who has not come at all this month is not paid for them.
 */
export async function salaryFromDays(person, days, input, settings, period) {
  const { structure, leaves, regularized, joinDate, exempt } = input;
  const past = days.filter((d) => d.date <= period.today && !(d.date === period.today && d.status === "pending"));
  const { days: log, totals: t } = classifyDays(past, { leaves, regularized, joinDate, exempt, settings });
  const sandwiches = input.sandwiches && addToPay(log, t, input.sandwiches);
  const covered = await input.lateLeave(t.late_deduction_days);
  t.late_deduction_days -= covered;
  const ahead = period.days - past.length;
  const unpaidAhead = t.present_days + t.half_days + t.paid_leave_days === 0 ? ahead : 0;
  const basis = settings.pay_days_basis === "fixed_30" ? 30 : period.days;
  const lop = money2(t.day_lop + t.late_deduction_days + unpaidAhead);
  const payable = money2(Math.max(0, Math.min(basis, basis - t.not_joined_days - lop)));
  const c = computeSalary(structure, { payableDays: payable, basisDays: basis, period: { year: period.year, month: period.month } }, settings);
  const n = (k) => Number(structure[k]) || 0;
  return {
    user_id: person.user_id, period_year: period.year, period_month: period.month, period_label: period.label, payslip_no: "Shift based (test)", status: "draft",
    days_in_month: period.days, pay_basis_days: basis,
    ...Object.fromEntries(["present_days", "half_days", "absent_days", "paid_leave_days", "unpaid_leave_days", "weekly_off_days", "holiday_days", "regularized_days", "not_joined_days"].map((k) => [k, money2(t[k])])),
    late_count: t.late_count, late_deduction_days: money2(t.late_deduction_days), sandwich_days: money2(t.sandwich_days), lop_days: lop, payable_days: payable,
    fixed_gross: c.fixed.gross, earned_basic: c.earned.basic, earned_hra: c.earned.hra, earned_conveyance: c.earned.conveyance, earned_medical: c.earned.medical,
    earned_special: c.earned.special, gross_earned: c.earned.gross, lop_amount: c.lop_amount, pf_wages: c.pf.pf_wages, employee_pf: c.pf.employee_pf,
    esi_employee: c.esi.esi_employee, professional_tax: c.professional_tax, tds: c.tds, total_deductions: c.total_deductions, net_pay: c.net_pay,
    eps_wages: c.pf.eps_wages, employer_eps: c.employer.eps, employer_epf: c.employer.epf, employer_edli: c.employer.edli, employer_pf_admin: c.employer.pf_admin,
    employer_esi: c.employer.esi, ctc_month: c.ctc_month, employee: null,
    attendance: { join_date: joinDate, payroll_exception: exempt, has_records: days.some((d) => d.source), short_leave_days: t.short_leave_days, offs_unpaid: t.offs_unpaid, late_leave_days: covered, sandwiches, days: log },
    calc: {
      structure: { effective_from: structure.effective_from, basic: n("basic"), hra: n("hra"), conveyance: n("conveyance"), medical: n("medical"), special_allowance: n("special_allowance"), pf_wage_mode: structure.pf_wage_mode },
      ratio: c.ratio, esi_applicable: c.esi.esi_applicable, esi_wages: c.esi.esi_wages, pf_base: c.pf.pf_base, pf_limits: pfLimits(period, settings), gratuity: c.employer.gratuity, tds_annual: c.tds_annual, rates: settings,
    },
  };
}

/** The shift based payslip of each person next to the current one. */
async function salaryRows(orgId, people, period) {
  // a sandwich can reach into the months next to this one, so those days are judged by shift as well
  const versions = await getVersions(orgId), wide = versions.some((v) => v.enabled);
  const { rows: all, policy } = await monthDays(orgId, people, wide ? { ...period, ...windowOf(period) } : period);
  if (!all.length) return [];
  const byShift = wide ? await monthSandwiches(orgId, people.map((p) => p.user_id), period, { versions, days: new Map(all.map((r) => [r.person.user_id, r.days])) }) : null;
  const byCompany = byShift && (await monthSandwiches(orgId, people.map((p) => p.user_id), period, { versions }));
  const inMonth = (d) => d.date >= period.from && d.date <= period.to;
  const rows = wide ? all.map((r) => {
    const days = r.days.filter(inMonth), used = new Set(days.map((d) => d.shift_id));
    return { ...r, days, current: r.current.filter(inMonth), shifts: r.shifts.filter((s) => used.has(s.id)).map((s) => ({ ...s, from: days.find((d) => d.shift_id === s.id).date })) };
  }) : all;
  const inputs = await loadPayInputs(orgId, people.map((p) => p.user_id), period);
  // The policy judges the whole month: compare with the same punches. Older months: compare with the payslip HR already has.
  const samePolicy = Boolean(policy) && period.from >= policy.effective_from;
  const [stored] = samePolicy ? [[]] : await db().query("SELECT user_id, net_pay, payable_days, lop_days FROM payroll_payslips WHERE org_id = ? AND period_year = ? AND period_month = ?", [orgId, period.year, period.month]);
  const storedBy = new Map(stored.map((r) => [r.user_id, { net_pay: Number(r.net_pay), payable_days: Number(r.payable_days), lop_days: Number(r.lop_days) }]));
  const out = [];
  for (const row of rows) {
    const input = inputs.of(row.person);
    let slip = null, current = null;
    if (input.structure) {
      const id = row.person.user_id;
      slip = await salaryFromDays(row.person, row.days, { ...input, sandwiches: byShift?.get(id) ?? null }, inputs.settings, period);
      if (samePolicy) {
        const now = await salaryFromDays(row.person, row.current, { ...input, sandwiches: byCompany?.get(id) ?? null }, inputs.settings, period);
        current = { net_pay: now.net_pay, payable_days: now.payable_days, lop_days: now.lop_days };
      } else current = storedBy.get(row.person.user_id) ?? null;
    }
    out.push({ ...row, slip, current });
  }
  return out;
}

export async function salaryList(orgId, query) {
  const period = periodOf(query);
  const rows = await salaryRows(orgId, await loadPeople(orgId), period);
  return {
    period,
    employees: rows.map(({ person, days, shifts, slip, current }) => ({
      ...publicPerson(person), shifts, current, check_shift: looksWrong(summarizeDays(days, period.today)),
      salary: slip ? {
        fixed_gross: slip.fixed_gross, payable_days: slip.payable_days, pay_basis_days: slip.pay_basis_days, lop_days: slip.lop_days, lop_amount: slip.lop_amount,
        gross_earned: slip.gross_earned, total_deductions: slip.total_deductions, net_pay: slip.net_pay, late_count: slip.late_count, sandwich_days: slip.sandwich_days,
      } : null,
    })),
  };
}

export async function salaryOf(orgId, userId, query) {
  const period = periodOf(query);
  const [{ person, shifts, slip, current }] = await salaryRows(orgId, [await onePerson(orgId, userId)], period);
  return { period, employee: publicPerson(person), shifts, slip, current };
}
