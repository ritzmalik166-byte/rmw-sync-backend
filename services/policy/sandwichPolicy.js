/**
 * Sandwich policy of an organization: its saved rules, and who has sandwich days in a month.
 * The rules themselves are in sandwichRules.js. Payroll, the attendance pages and the HR tracker all read from here.
 */
import { pool } from "../../db/connect.js";
import { POLICY_DEFAULTS } from "./dayRule.js";
import { getPolicy } from "./attendancePolicy.js";
import { loadPolicyDays, ymd } from "./policyDays.js";
import { RULE_DEFAULTS, addDays, cleanRules, findSandwiches, rulesOn } from "./sandwichRules.js";

const db = () => pool.promise();
const fail = (status, message) => Object.assign(new Error(message), { status });
const pad = (n) => String(n).padStart(2, "0");
const COLS = Object.keys(RULE_DEFAULTS);

/** Every version of the rules, oldest first. Empty when the organization has none. */
export async function getVersions(orgId) {
  try {
    const [rows] = await db().query(
      `SELECT p.*, DATE_FORMAT(p.effective_from,'%Y-%m-%d') AS effective_from, DATE_FORMAT(p.updated_at,'%Y-%m-%d %H:%i:%s') AS updated_at, u.user_name AS updated_by_name
       FROM org_sandwich_policy p LEFT JOIN apt_users u ON u.id = p.updated_by WHERE p.org_id = ? ORDER BY p.effective_from`, [orgId]);
    return rows.map((r) => {
      let exempt = [];
      try { exempt = JSON.parse(r.exempt_user_ids || "[]").map(Number); } catch { /* nobody is left out */ }
      return { ...Object.fromEntries(COLS.map((k) => [k, r[k]])), id: r.id, effective_from: r.effective_from, day_value: Number(r.day_value), exempt_user_ids: exempt, updated_at: r.updated_at, updated_by_name: r.updated_by_name };
    });
  } catch (err) {
    if (err.code === "ER_NO_SUCH_TABLE") return []; // just after an update, before the table is made
    throw err;
  }
}

/** The part of the rules an employee may see: no names of people who are left out. */
export const publicRules = (rules) => {
  if (!rules?.enabled) return null;
  const { exempt_user_ids: _people, updated_by_name: _by, updated_at: _at, id: _id, ...rest } = rules;
  return rest;
};

const lastDay = (year, month) => `${year}-${pad(month)}-${pad(new Date(year, month, 0).getDate())}`;
/** Is a sandwich possible in this month at all? */
const inForce = (versions, { year, month }) => {
  const from = `${year}-${pad(month)}-01`, to = lastDay(year, month);
  return Boolean(rulesOn(versions, from)?.enabled) || versions.some((v) => v.enabled && v.effective_from >= from && v.effective_from <= to);
};

/** The days that must be known to find a month's sandwiches: the offs around it can lie in the months next to it. */
export const windowOf = ({ year, month }) => ({ from: ymd(new Date(year, month - 2, 1)), to: addDays(lastDay(year, month), 14) });

/** user id -> date -> approved leaves, with the days they were applied for and approved on. */
async function loadLeaves(orgId, ids, { from, to }) {
  const [[leaves], [legacy]] = await Promise.all([
    db().query(
      `SELECT l.user_id u, DATE_FORMAT(l.start_date,'%Y-%m-%d') s, DATE_FORMAT(COALESCE(l.end_date,l.start_date),'%Y-%m-%d') e, l.leave_duration = 'half_day' half,
              DATE_FORMAT(l.created_at,'%Y-%m-%d') applied,
              DATE_FORMAT(COALESCE((SELECT MIN(r.reviewed_at) FROM leave_reviewer r WHERE r.leave_query_id = l.id AND r.query_status = 'approved'), l.updated_at),'%Y-%m-%d') approved
       FROM employee_leave l WHERE l.org_id = ? AND l.user_id IN (?) AND l.leave_status = 'approved' AND l.start_date <= ? AND COALESCE(l.end_date,l.start_date) >= ?`, [orgId, ids, to, from]),
    db().query(
      `SELECT user_id u, DATE_FORMAT(start_date,'%Y-%m-%d') s, DATE_FORMAT(COALESCE(end_date,start_date),'%Y-%m-%d') e, 0 half,
              DATE_FORMAT(created_at,'%Y-%m-%d') applied, DATE_FORMAT(updated_at,'%Y-%m-%d') approved
       FROM leave_quiry WHERE org_id = ? AND user_id IN (?) AND status = 'approved' AND start_date <= ? AND COALESCE(end_date,start_date) >= ?`, [orgId, ids, to, from]),
  ]);
  const by = new Map(ids.map((id) => [id, new Map()]));
  for (const l of [...leaves, ...legacy]) {
    const map = by.get(Number(l.u));
    for (let d = l.s < from ? from : l.s; d <= l.e && d <= to; d = addDays(d, 1)) map.set(d, [...(map.get(d) ?? []), { applied: l.applied, approved: l.approved, start: l.s, half: Boolean(Number(l.half)) }]);
  }
  return by;
}

/** Joining day as payroll sees it: a real date from the machine, otherwise the first attendance. */
async function loadJoinDates(orgId, ids) {
  const [[joined], [first]] = await Promise.all([
    db().query("SELECT portal_user_id u, DATE_FORMAT(date_of_joining,'%Y-%m-%d') d FROM essl_employees WHERE portal_user_id IN (?)", [ids]),
    db().query(
      `SELECT u, DATE_FORMAT(MIN(d),'%Y-%m-%d') d FROM (
         SELECT user_id u, MIN(attendance_date) d FROM attendance WHERE org_id = ? AND user_id IN (?) GROUP BY user_id
         UNION ALL SELECT e.portal_user_id, MIN(a.AttendanceDate) FROM essl_attendance_logs a JOIN essl_employees e ON e.essl_employee_id = a.essl_employee_id
                   WHERE e.portal_user_id IN (?) GROUP BY e.portal_user_id) x GROUP BY u`, [orgId, ids, ids]),
  ]);
  const out = new Map(first.map((r) => [Number(r.u), r.d]));
  for (const r of joined) if (r.d > "2019-01-01") out.set(Number(r.u), r.d);
  return out;
}

/**
 * Sandwiches of a month, for one or many people.
 * @param days      optional: user id -> judged days that replace the company calculation (the payslip's own month, or days judged by shift)
 * @param versions  optional: rules to use instead of the saved ones (to try them out)
 * @returns Map user id -> sandwiches, or null when no sandwich policy is in force in that month
 */
export async function monthSandwiches(orgId, userIds, period, { days = null, versions: given = null } = {}) {
  const versions = given ?? (await getVersions(orgId));
  const ids = [...new Set(userIds.map(Number))].filter(Boolean);
  if (!inForce(versions, period)) return null;
  if (!ids.length) return new Map();
  const range = windowOf(period), month = `${period.year}-${pad(period.month)}`, today = ymd(new Date());
  const policy = await getPolicy(orgId);
  const [judged, leaves, joinDates, [regs]] = await Promise.all([
    loadPolicyDays(orgId, ids, range.from, range.to, policy ?? POLICY_DEFAULTS), loadLeaves(orgId, ids, range), loadJoinDates(orgId, ids),
    db().query("SELECT user_id u, DATE_FORMAT(action_date,'%Y-%m-%d') d FROM regularization WHERE org_id = ? AND user_id IN (?) AND reg_status = 'approved' AND action_date BETWEEN ? AND ?", [orgId, ids, range.from, range.to]),
  ]);
  return new Map(ids.map((id) => {
    const map = new Map(judged.get(id));
    for (const d of days?.get(id) ?? []) if (map.has(d.date)) map.set(d.date, d);
    const list = findSandwiches([...map.values()], {
      userId: id, versions, leavesOn: leaves.get(id), joinDate: joinDates.get(id) ?? null, today, regularized: new Set(regs.filter((r) => Number(r.u) === id).map((r) => r.d)),
    });
    return [id, list.filter((s) => s.month === month)];
  }));
}

/** What the attendance pages show next to a month, or null when the organization has no sandwich policy. */
export async function sandwichSummary(orgId, userId, period, days) {
  const versions = await getVersions(orgId);
  const found = await monthSandwiches(orgId, [userId], period, { days: new Map([[Number(userId), days]]), versions });
  if (!found) return null;
  const items = found.get(Number(userId)) ?? [];
  // the day itself says it too, where the pages show the notes of a day
  const byDate = new Map(days.map((d) => [d.date, d]));
  for (const s of items) for (const o of s.off_days) {
    const day = o.lop > 0 && byDate.get(o.date);
    if (day) Object.assign(day, { sandwich: true, policy_note: `Sandwich day, not paid. ${s.note}.` });
  }
  const today = ymd(new Date()), end = lastDay(period.year, period.month);
  return { days: items.reduce((n, s) => n + s.days, 0), items, rules: publicRules(rulesOn(versions, end < today ? end : today)) ?? publicRules(rulesOn(versions, end)) };
}

/** Adds each person's sandwich days of the month to the HR attendance list. Unchanged when no policy is in force. */
export async function addToManageList(orgId, result) {
  const list = result?.employees_attendance_data;
  if (!Array.isArray(list) || !/^\d{4}-\d{2}-\d{2}$/.test(result.selected_date ?? "")) return result;
  const idOf = (r) => Number(r.user_id ?? r.employee_id);
  const [year, month] = result.selected_date.split("-").map(Number);
  const found = await monthSandwiches(orgId, list.map(idOf), { year, month });
  if (!found) return result;
  return { ...result, employees_attendance_data: list.map((r) => ({ ...r, total_sandwich_days: (found.get(idOf(r)) ?? []).reduce((n, s) => n + s.days, 0) })) };
}

/** Sandwich days whose absence lies between two dates, for the attendance sheet; null when no policy is in force there. */
export async function sandwichDaysBetween(orgId, userId, from, to) {
  const versions = await getVersions(orgId);
  if (!versions.some((v) => v.enabled)) return null;
  let total = null;
  for (let d = `${from.slice(0, 7)}-01`; d <= to; d = ymd(new Date(Number(d.slice(0, 4)), Number(d.slice(5, 7)), 1))) {
    const found = await monthSandwiches(orgId, [userId], { year: Number(d.slice(0, 4)), month: Number(d.slice(5, 7)) }, { versions });
    if (found) total = (total ?? 0) + (found.get(Number(userId)) ?? []).filter((s) => s.absent_on.at(-1) >= from && s.absent_on.at(-1) <= to).reduce((n, s) => n + s.days, 0);
  }
  return total;
}

// ------------------------------------------------------------------ management

/** Newest month whose payroll is final, as "YYYY-MM": rules may not change underneath it. */
async function lastFinalMonth(orgId) {
  const [[row]] = await db().query("SELECT MAX(period_year * 100 + period_month) k FROM payroll_runs WHERE org_id = ? AND status = 'finalized'", [orgId]);
  return row?.k ? `${Math.floor(row.k / 100)}-${pad(row.k % 100)}` : null;
}

export async function getSetup(orgId) {
  const today = ymd(new Date());
  const [versions, [people], finalMonth] = await Promise.all([
    getVersions(orgId),
    db().query(
      `SELECT u.id user_id, u.user_name, u.user_image, m.emp_code,
              (SELECT d.department_name FROM org_department_members dm JOIN org_departments d ON d.id = dm.department_id WHERE dm.user_id = u.id AND dm.org_id = m.org_id LIMIT 1) department_name
       FROM apt_org_members m JOIN apt_users u ON u.id = m.user_id WHERE m.org_id = ? AND m.is_active = 1 ORDER BY u.user_name`, [orgId]),
    lastFinalMonth(orgId),
  ]);
  return { today, defaults: RULE_DEFAULTS, current: rulesOn(versions, today), versions: [...versions].reverse(), people, final_month: finalMonth };
}

const dateLabel = (d) => new Date(`${d}T00:00:00`).toLocaleDateString("en-IN", { day: "numeric", month: "long", year: "numeric" });

async function log(orgId, actorId, type, text) {
  const [[u]] = await db().query("SELECT user_name FROM apt_users WHERE id = ?", [actorId]);
  await db().query("INSERT INTO management_activity_log (org_id, activity_type, activity_overview, performed_by, performed_by_name) VALUES (?, ?, ?, ?, ?)", [orgId, type, text.slice(0, 1000), actorId, u?.user_name ?? null])
    .catch((e) => console.error("[sandwich] activity log:", e.message));
}

/** Save the rules from a day on. Months before it keep the rules they had. Saving for the same day again replaces that version. */
export async function saveVersion(orgId, actorId, body) {
  const rules = cleanRules(body);
  const from = String(body?.effective_from ?? "");
  const real = /^\d{4}-\d{2}-\d{2}$/.test(from) && ymd(new Date(`${from}T00:00:00`)) === from;
  if (!real || from < "2020-01-01" || from > addDays(ymd(new Date()), 366)) throw fail(400, "Choose the day these rules start (up to one year ahead).");
  const finalMonth = await lastFinalMonth(orgId);
  if (finalMonth && from.slice(0, 7) <= finalMonth) throw fail(409, `Payroll is already final up to ${dateLabel(`${finalMonth}-01`).replace(/^1 /, "")}. Choose a later start, or reopen that payroll first.`);
  if (rules.exempt_user_ids.length) {
    const [known] = await db().query("SELECT user_id FROM apt_org_members WHERE org_id = ? AND user_id IN (?)", [orgId, rules.exempt_user_ids]);
    if (known.length !== rules.exempt_user_ids.length) throw fail(400, "Some of the people left out are not in this organization.");
  }
  const row = { ...rules, exempt_user_ids: JSON.stringify(rules.exempt_user_ids), updated_by: actorId };
  await db().query(`INSERT INTO org_sandwich_policy SET ? ON DUPLICATE KEY UPDATE ${Object.keys(row).map((k) => `${k} = VALUES(${k})`).join(", ")}`, [{ org_id: orgId, effective_from: from, ...row }]);
  await log(orgId, actorId, "SANDWICH_POLICY", `${rules.enabled ? "Saved" : "Switched off"} '${rules.policy_name}' from ${dateLabel(from)}: ${JSON.stringify({ ...rules, policy_name: undefined })}`);
  // payslips that are calculated already do not follow by themselves
  const [months] = await db().query(
    "SELECT DISTINCT period_year year, period_month month FROM payroll_payslips WHERE org_id = ? AND status = 'draft' AND LAST_DAY(CONCAT(period_year,'-',period_month,'-01')) >= ? ORDER BY 1, 2", [orgId, from]);
  return { ...(await getSetup(orgId)), recalculate: months };
}

/** Take back rules that have not started yet. */
export async function deleteVersion(orgId, actorId, id) {
  const version = (await getVersions(orgId)).find((v) => v.id === Number(id));
  if (!version) throw fail(404, "These rules were not found.");
  if (version.effective_from <= ymd(new Date())) throw fail(409, "These rules have already started. Switch the policy off instead.");
  await db().query("DELETE FROM org_sandwich_policy WHERE id = ? AND org_id = ?", [version.id, orgId]);
  await log(orgId, actorId, "SANDWICH_POLICY", `Removed the planned sandwich rules from ${dateLabel(version.effective_from)}`);
  return getSetup(orgId);
}

/** Everyone with sandwich days in a month. With `rules`: how it would look under them, nothing is saved. */
export async function report(orgId, period, rules = null) {
  const now = new Date();
  if (!period || period.year * 12 + period.month > now.getFullYear() * 12 + now.getMonth() + 1) throw fail(400, "Choose a month that has started.");
  const versions = rules ? [{ ...cleanRules(rules), enabled: 1, effective_from: "2000-01-01" }] : null;
  const [members] = await db().query(
    `SELECT u.id user_id, u.user_name, u.user_image, m.emp_code,
            (SELECT d.department_name FROM org_department_members dm JOIN org_departments d ON d.id = dm.department_id WHERE dm.user_id = u.id AND dm.org_id = m.org_id LIMIT 1) department_name,
            (SELECT s.monthly_gross FROM payroll_salary_structures s WHERE s.org_id = m.org_id AND s.user_id = u.id AND s.effective_from <= ? ORDER BY s.effective_from DESC LIMIT 1) gross
     FROM apt_org_members m JOIN apt_users u ON u.id = m.user_id WHERE m.org_id = ? AND m.is_active = 1 ORDER BY u.user_name`, [lastDay(period.year, period.month), orgId]);
  const found = await monthSandwiches(orgId, members.map((m) => m.user_id), period, { versions });
  const [[settings]] = await db().query("SELECT pay_days_basis b FROM payroll_settings WHERE org_id = ?", [orgId]);
  const basis = settings?.b === "fixed_30" ? 30 : new Date(period.year, period.month, 0).getDate();
  const people = members.map(({ gross, ...m }) => {
    const items = found?.get(m.user_id) ?? [], days = items.reduce((n, s) => n + s.days, 0);
    return { ...m, items, days, amount: gross == null ? null : Math.round((Number(gross) / basis) * Math.min(days, basis)) };
  }).filter((m) => m.items.length).sort((a, b) => b.days - a.days || a.user_name.localeCompare(b.user_name));
  return { ...period, in_force: Boolean(found), people, totals: { people: people.filter((p) => p.days > 0).length, days: people.reduce((n, p) => n + p.days, 0), amount: people.reduce((n, p) => n + (p.amount ?? 0), 0) } };
}
