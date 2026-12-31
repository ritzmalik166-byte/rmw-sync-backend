/**
 * Daily attendance judged by the organization's policy, for one or many employees at once.
 * Every screen, export and payroll reads days from here, so they always agree.
 *
 * Punch times: the earliest and latest real punch from the portal, the raw machine punches, eSSL and the app or website (location_punches).
 * When someone forgets to punch out, eSSL writes the shift end itself (MissedOutPunch); that is not treated as a
 * real punch: the day is judged on arrival only and flagged `missed_punch_out`.
 * Approved regularizations replace the punch times; approved leave covers the day or half of it.
 */
import { pool } from "../../db/connect.js";
import { classifyDay, getPolicy, toMinutes } from "./attendancePolicy.js";

const db = () => pool.promise();
const pad = (n) => String(n).padStart(2, "0");
export const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const DOW = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];
const WEEKLY_OFF = new Set(String(process.env.WEEKLY_OFF_DAYS || "SAT,SUN").split(",").map((d) => DOW.indexOf(d.trim().toUpperCase().slice(0, 3))));
/** A second punch this close to the first is a double tap, not a punch-out. */
const DOUBLE_TAP_MIN = 10;
const time = (v) => (!v || String(v).startsWith("1900") ? null : String(v).slice(0, 19));
/** Punches from the app or the website. The table is made on start, so just after an update it may not be there yet. */
const appPunches = (orgId, ids, from, to) => db().query(
  `SELECT user_id u, DATE_FORMAT(punch_date,'%Y-%m-%d') d, COUNT(*) n, DATE_FORMAT(MIN(punch_at),'%Y-%m-%d %H:%i:%s') ci, DATE_FORMAT(MAX(punch_at),'%Y-%m-%d %H:%i:%s') co
   FROM location_punches WHERE org_id = ? AND user_id IN (?) AND punch_date BETWEEN ? AND ? GROUP BY user_id, punch_date`, [orgId, ids, from, to])
  .catch((e) => { if (e.code === "ER_NO_SUCH_TABLE") return [[]]; throw e; });
const minutesBetween = (a, b) => Math.round((new Date(b.replace(" ", "T")) - new Date(a.replace(" ", "T"))) / 60000);

function eachDate(from, to, fn) {
  for (const d = new Date(`${from}T00:00:00`); ymd(d) <= to; d.setDate(d.getDate() + 1)) fn(ymd(d));
}

/** @returns {Promise<Map<number, Map<string, object>>>} user id -> date -> day (same shape as the portal's AttendanceDay) */
export async function loadPolicyDays(orgId, userIds, from, to, policy) {
  const ids = [...new Set(userIds.map(Number))].filter(Boolean);
  const result = new Map(ids.map((id) => [id, new Map()]));
  if (!ids.length || from > to) return result;

  const [[portal], [essl], [punches], [leaves], [regs], [holidays], [joins], [apps]] = await Promise.all([
    db().query(
      `SELECT user_id u, DATE_FORMAT(attendance_date,'%Y-%m-%d') d, DATE_FORMAT(check_in,'%Y-%m-%d %H:%i:%s') ci, DATE_FORMAT(check_out,'%Y-%m-%d %H:%i:%s') co
       FROM attendance WHERE org_id = ? AND user_id IN (?) AND attendance_date BETWEEN ? AND ?`, [orgId, ids, from, to]),
    db().query(
      `SELECT e.portal_user_id u, DATE_FORMAT(a.AttendanceDate,'%Y-%m-%d') d, a.InTime, a.OutTime, a.Duration, a.MissedOutPunch, a.Status, a.StatusCode, a.PunchRecords
       FROM essl_attendance_logs a JOIN essl_employees e ON e.essl_employee_id = a.essl_employee_id
       WHERE e.portal_user_id IN (?) AND a.AttendanceDate BETWEEN ? AND ?`, [ids, from, `${to} 23:59:59`]),
    db().query(
      `SELECT e.portal_user_id u, DATE_FORMAT(p.punch_date,'%Y-%m-%d') d, COUNT(*) n,
              DATE_FORMAT(MIN(p.punch_at),'%Y-%m-%d %H:%i:%s') ci, DATE_FORMAT(MAX(p.punch_at),'%Y-%m-%d %H:%i:%s') co
       FROM essl_punches p JOIN essl_employees e ON e.device_code = p.device_code
       WHERE e.portal_user_id IN (?) AND p.punch_date BETWEEN ? AND ? GROUP BY e.portal_user_id, p.punch_date`, [ids, from, to]),
    db().query(
      `SELECT l.user_id u, DATE_FORMAT(l.start_date,'%Y-%m-%d') s, DATE_FORMAT(COALESCE(l.end_date,l.start_date),'%Y-%m-%d') e, l.leave_duration, l.session_info,
              COALESCE(t.leave_type_name, 'Unpaid Leave') name
       FROM employee_leave l LEFT JOIN leave_types t ON t.id = l.leave_type_id
       WHERE l.org_id = ? AND l.user_id IN (?) AND l.leave_status = 'approved' AND l.start_date <= ? AND COALESCE(l.end_date,l.start_date) >= ?`, [orgId, ids, to, from]),
    db().query(
      `SELECT user_id u, DATE_FORMAT(action_date,'%Y-%m-%d') d, request_type, check_in_time ci, check_out_time co FROM regularization
       WHERE org_id = ? AND user_id IN (?) AND reg_status = 'approved' AND action_date BETWEEN ? AND ? ORDER BY id`, [orgId, ids, from, to]),
    db().query(
      `SELECT DATE_FORMAT(holiday_date,'%Y-%m-%d') s, DATE_FORMAT(COALESCE(end_date,holiday_date),'%Y-%m-%d') e, holiday_name name
       FROM holidays WHERE org_id = ? AND holiday_date <= ? AND COALESCE(end_date,holiday_date) >= ?`, [orgId, to, from]),
    db().query(
      `SELECT u, DATE_FORMAT(MIN(d),'%Y-%m-%d') d FROM (
         SELECT user_id u, MIN(attendance_date) d FROM attendance WHERE org_id = ? AND user_id IN (?) GROUP BY user_id
         UNION ALL SELECT e.portal_user_id, MIN(a.AttendanceDate) FROM essl_attendance_logs a JOIN essl_employees e ON e.essl_employee_id = a.essl_employee_id
                   WHERE e.portal_user_id IN (?) GROUP BY e.portal_user_id) x GROUP BY u`, [orgId, ids, ids]),
    appPunches(orgId, ids, from, to),
  ]);

  const key = (u, d) => `${u}|${d}`;
  const portalBy = new Map(portal.map((r) => [key(r.u, r.d), r]));
  const esslBy = new Map(essl.map((r) => [key(r.u, r.d), r]));
  const punchBy = new Map(punches.map((r) => [key(r.u, r.d), r]));
  const appBy = new Map(apps.map((r) => [key(r.u, r.d), r]));
  const joinBy = new Map(joins.map((r) => [Number(r.u), r.d]));
  const regBy = new Map();
  for (const r of regs) {
    const cur = regBy.get(key(r.u, r.d)) ?? {};
    if (r.request_type !== "check_out" && r.ci) cur.ci = `${r.d} ${String(r.ci).slice(0, 8)}`;
    if (r.request_type !== "check_in" && r.co) cur.co = `${r.d} ${String(r.co).slice(0, 8)}`;
    regBy.set(key(r.u, r.d), cur);
  }
  const leaveBy = new Map();
  for (const l of leaves) {
    eachDate(l.s < from ? from : l.s, l.e > to ? to : l.e, (d) => {
      const half = l.leave_duration === "half_day";
      const prev = leaveBy.get(key(l.u, d));
      const paid = !/^unpaid/i.test(l.name);
      // two half days on one date make a full day
      leaveBy.set(key(l.u, d), prev && half && prev.half && prev.session !== l.session_info
        ? { name: l.name, half: false, session: null, paid: prev.paid && paid, days: 1 }
        : prev && !prev.half ? prev : { name: l.name, half, session: half ? l.session_info : null, paid, days: half ? 0.5 : 1 });
    });
  }

  const now = new Date();
  const today = ymd(now);
  const nowMin = now.getHours() * 60 + now.getMinutes();
  for (const u of ids) {
    eachDate(from, to, (date) => {
      const k = key(u, date);
      const p = portalBy.get(k), e = esslBy.get(k), m = punchBy.get(k), a = appBy.get(k), reg = regBy.get(k), leave = leaveBy.get(k) ?? null;
      const holiday = holidays.find((h) => date >= h.s && date <= h.e);
      const off = WEEKLY_OFF.has(new Date(`${date}T00:00:00`).getDay());
      const autoOut = Boolean(Number(e?.MissedOutPunch)); // eSSL filled in the shift end

      let checkIn = [time(e?.InTime), time(p?.ci), time(m?.ci), time(a?.ci)].filter(Boolean).sort()[0] ?? null;
      let checkOut = [autoOut ? null : time(e?.OutTime), time(p?.co), time(m?.co), time(a?.co)].filter(Boolean).sort().at(-1) ?? null;
      if (checkIn && checkOut && minutesBetween(checkIn, checkOut) < DOUBLE_TAP_MIN) checkOut = null;
      if (reg?.ci) checkIn = reg.ci;
      if (reg?.co) checkOut = reg.co;

      const running = date === today && !(checkOut && nowMin >= toMinutes(policy.full_day_out));
      const missedOut = Boolean(checkIn) && !checkOut && date < today;
      let status, late = false, note = null;
      if (date > today) status = off ? "weekly_off" : holiday ? "holiday" : leave && !leave.half ? "leave" : "upcoming";
      else if ((off || holiday) && checkIn) { status = "present"; note = off ? "Worked on a weekly off" : "Worked on a holiday"; }
      else if (off) status = "weekly_off";
      else if (holiday) status = "holiday";
      else if (checkIn) {
        ({ status, late, note } = classifyDay(policy, { checkIn, checkOut, halfLeave: leave?.half ? leave.session : null, open: running || missedOut }));
        if (missedOut) note = `${note ? `${note}. ` : ""}No punch-out found: please regularize this day`;
      } else if (leave && !leave.half) { status = "leave"; note = leave.name; }
      else if (date === today) status = "pending";
      else if (!joinBy.get(u) || date < joinBy.get(u)) status = "no_record";
      else ({ status, note } = classifyDay(policy, { checkIn: null }));

      const inAt = toMinutes(checkIn), outAt = toMinutes(checkOut);
      const judgedOut = checkOut && !running && !off && !holiday && leave?.session !== "session_2";
      result.get(u).set(date, {
        date, weekday: new Date(`${date}T00:00:00`).toLocaleDateString("en-IN", { weekday: "short" }), status,
        essl_status: e ? String(e.Status || "").trim() || null : null, essl_status_code: e?.StatusCode ?? null,
        check_in: checkIn, check_out: checkOut,
        duration_min: checkIn && checkOut ? Math.max(0, minutesBetween(checkIn, checkOut)) : missedOut && autoOut ? Number(e.Duration) || 0 : 0,
        is_late: late,
        late_by_min: late && inAt > toMinutes(policy.on_time_until) ? Math.max(1, inAt - toMinutes(leave?.session === "session_1" ? policy.second_half_in_by : policy.shift_start)) : 0,
        early_by_min: judgedOut && outAt < toMinutes(policy.full_day_out) ? toMinutes(policy.shift_end) - outAt : 0,
        present_credit: status === "present" ? 1 : status === "half_day" ? 0.5 : 0,
        punch_count: Number(m?.n ?? 0) + Number(a?.n ?? 0), punch_records: e?.PunchRecords ? String(e.PunchRecords).replace(/,\s*$/, "") : null,
        holiday_name: holiday?.name ?? null, source: e ? "essl" : p ? "portal" : null,
        policy: true, policy_note: note, missed_punch_out: missedOut, regularized: Boolean(reg),
        leave: leave ? { name: leave.name, session: leave.session, paid: leave.paid, days: leave.days } : null,
      });
    });
  }
  return result;
}

/** Status word the HR / manager screens use for a day. */
export function rowStatus(day) {
  if (day.status === "present") return day.is_late ? "late" : "present";
  if (day.status === "leave") return "on_leave";
  if (day.status === "upcoming") return "future";
  return ["pending", "no_record"].includes(day.status) ? "absent" : day.status;
}

const policyFields = (day) => ({
  check_in: day.check_in, check_out: day.check_out, working_time: day.duration_min, attendance_status: rowStatus(day),
  policy_status: rowStatus(day), is_late: day.is_late, policy_note: day.policy_note,
});

/** Rows of one employee's month from the attendance table, re-judged by the policy (and completed with leave / machine-only days). */
export async function applyPolicyToRows(orgId, userId, rows, { from, to }) {
  const policy = await getPolicy(orgId);
  const start = policy && from < policy.effective_from ? policy.effective_from : from;
  const today = ymd(new Date());
  const end = to > today ? today : to;
  if (!policy || start > end) return rows;
  const days = (await loadPolicyDays(orgId, [userId], start, end, policy)).get(Number(userId));
  const profile = rows[0] ?? {};
  const out = rows.map((r) => (days.has(r.attendance_date) ? { ...r, ...policyFields(days.get(r.attendance_date)) } : r));
  const have = new Set(rows.map((r) => r.attendance_date));
  for (const [date, day] of days) {
    if (have.has(date) || !(day.check_in || day.status === "leave" || day.status === "holiday")) continue;
    out.push({ ...profile, attendance_id: null, attendance_date: date, working_hours: null, ...policyFields(day) });
  }
  return out.filter((r) => r.attendance_date).sort((a, b) => String(b.attendance_date).localeCompare(String(a.attendance_date)));
}

/** Manage-attendance list (everyone on one date, with month counts), re-judged by the policy. */
export async function applyPolicyToManageList(orgId, result) {
  const date = result?.selected_date;
  const list = result?.employees_attendance_data;
  const policy = Array.isArray(list) ? await getPolicy(orgId) : null;
  if (!policy || !date || date < policy.effective_from) return result;
  const idOf = (r) => Number(r.user_id ?? r.employee_id);
  const [y, m] = date.split("-").map(Number);
  const monthEnd = ymd(new Date(y, m, 0));
  const today = ymd(new Date());
  const first = `${date.slice(0, 7)}-01`;
  const byUser = await loadPolicyDays(orgId, list.map(idOf).filter(Boolean), first < policy.effective_from ? policy.effective_from : first, monthEnd, policy);
  const head = { present: 0, absent: 0, onTime: 0, late: 0, leave: 0 };
  const rows = list.map((r) => {
    const days = byUser.get(idOf(r));
    const day = days?.get(date);
    if (!day) return r;
    const past = [...days.values()].filter((d) => d.date <= today);
    const count = (fn) => past.filter(fn).length;
    const status = rowStatus(day);
    if (r.is_active_employee !== false && r.working !== false) {
      if (day.status === "present" || day.status === "half_day") head.present += 1;
      if (status === "absent") head.absent += 1;
      if (day.check_in && !day.is_late) head.onTime += 1;
      if (day.is_late) head.late += 1;
      if (status === "on_leave") head.leave += 1;
    }
    return {
      ...r, employee_attendance_status: status, is_late: day.is_late, policy_note: day.policy_note,
      attendance_check_in_time: day.check_in || "", attendance_check_out_time: day.check_out || "",
      employee_working_hours: Math.round((day.duration_min / 60) * 100) / 100,
      total_attendance_days: count((d) => d.check_in), total_present_days: count((d) => d.status === "present"), total_absent_days: count((d) => d.status === "absent"),
      total_on_leave_days: count((d) => d.status === "leave"), total_check_in_on_time_days: count((d) => d.check_in && !d.is_late), total_check_in_late_days: count((d) => d.is_late),
    };
  });
  return {
    ...result,
    header_data: {
      ...result.header_data, selected_date_present_employees: head.present, selected_date_absent_employees: head.absent,
      check_in_on_time_employees: head.onTime, check_in_late_employees: head.late, selected_date_on_leave_employees: head.leave,
    },
    employees_attendance_data: rows,
  };
}
