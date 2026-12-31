/**
 * Employee portal (read-only) — data for the employee dashboard and attendance pages.
 * Endpoints return the data of req.subject_user_id (set by portal_subject_resolver: the signed-in
 * user, or for owner/admin/hr a colleague passed as ?user_id=) within req.org_id.
 *
 * Sources (all local MySQL):
 *   attendance                 portal attendance (live, from biometric poller)
 *   essl_attendance_logs       eSSL calculated daily attendance (mirror of AttendanceLogs)
 *   essl_punches               raw machine punches (mirror of DeviceLogs_<m>_<y>)
 *   essl_employees / *_bio     eSSL employee master & enrolled templates
 *   employee_leave_balance     leave balances (from eSSL leave setup)
 */
import { pool } from "../db/connect.js";
import { getPolicy } from "../services/policy/attendancePolicy.js";
import { loadPolicyDays } from "../services/policy/policyDays.js";
import { getVersions, publicRules, sandwichSummary } from "../services/policy/sandwichPolicy.js";
import { rulesOn } from "../services/policy/sandwichRules.js";

const db = () => pool.promise();
const NO_TIME = /^1900-01-01/;

// Company weekly offs (Ritz Media World: Saturday + Sunday). Override with WEEKLY_OFF_DAYS=SAT,SUN
const DOW_NAMES = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];
const WEEKLY_OFF = new Set(
  String(process.env.WEEKLY_OFF_DAYS || "SAT,SUN")
    .split(",")
    .map((d) => DOW_NAMES.indexOf(d.trim().toUpperCase().slice(0, 3)))
    .filter((i) => i >= 0),
);
const WEEKLY_OFF_LABELS = [...WEEKLY_OFF].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7))
  .map((i) => ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][i]);
// SQL helpers for essl_attendance_logs (MySQL DAYOFWEEK: 1 = Sunday … 7 = Saturday)
const SQL_WEEKEND = WEEKLY_OFF.size ? `DAYOFWEEK(AttendanceDate) IN (${[...WEEKLY_OFF].map((d) => d + 1).join(",")})` : "FALSE";
const SQL_NO_PUNCH = "(InTime IS NULL OR InTime LIKE '1900%')";
const SQL_WEEKEND_OFF = `(StatusCode = 'A' AND ${SQL_WEEKEND} AND ${SQL_NO_PUNCH})`;
const SQL_ABSENT = `SUM(StatusCode = 'A' AND NOT ${SQL_WEEKEND_OFF})`;
const SQL_WEEKLY_OFF = `SUM(StatusCode = 'WO' OR ${SQL_WEEKEND_OFF})`;

function pad(n) {
  return String(n).padStart(2, "0");
}
function todayYmd() {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
function monthRange(year, month) {
  const last = new Date(year, month, 0).getDate();
  return { from: `${year}-${pad(month)}-01`, to: `${year}-${pad(month)}-${pad(last)}`, days: last };
}
function parseMonth(q) {
  const now = new Date();
  const year = Number(q.year) || now.getFullYear();
  const month = Number(q.month) || now.getMonth() + 1;
  if (year < 2000 || year > 2100 || month < 1 || month > 12) return null;
  return { year, month };
}
function cleanTime(v) {
  if (!v || NO_TIME.test(String(v))) return null;
  return String(v).slice(0, 19);
}

/** eSSL status code -> portal status bucket */
function bucketOf(code) {
  const c = String(code || "").trim().toUpperCase();
  if (c === "P") return "present";
  if (c === "WOP") return "present";
  if (c === "½P" || c === "HP" || c === "1/2P") return "half_day";
  if (c === "A") return "absent";
  if (c === "WO") return "weekly_off";
  if (c === "H" || c === "HO") return "holiday";
  if (c === "L" || c.endsWith("L")) return "leave";
  return c ? "other" : null;
}

export async function loadIdentity(userId, orgId) {
  const [[row]] = await db().query(
    `SELECT u.id AS user_id, u.user_name, u.user_email, u.user_phone, u.created_at,
            om.emp_code, r.role_name,
            e.essl_employee_id, e.employee_code, e.device_code, e.designation, e.gender,
            e.date_of_joining, e.status AS essl_status,
            COALESCE((SELECT od.department_name FROM org_department_members dm JOIN org_departments od ON od.id = dm.department_id
                       WHERE dm.user_id = u.id AND dm.org_id = ?), NULLIF(d.department_name, 'Default')) AS department_name, c.company_name
     FROM apt_users u
     LEFT JOIN apt_org_members om ON om.user_id = u.id AND om.org_id = ?
     LEFT JOIN apt_user_roles ur ON ur.user_id = u.id AND ur.org_id = ?
     LEFT JOIN apt_roles r ON r.id = ur.role_id
     LEFT JOIN essl_employees e ON e.portal_user_id = u.id
     LEFT JOIN essl_departments d ON d.essl_department_id = e.essl_department_id
     LEFT JOIN essl_companies c ON c.essl_company_id = e.essl_company_id
     WHERE u.id = ?
     LIMIT 1`,
    [orgId, orgId, orgId, userId],
  );
  return row || null;
}

async function loadShift(userId, orgId, esslEmployeeId) {
  const [[portal]] = await db().query(
    `SELECT s.id, s.shift_name, s.start_time, s.end_time, s.late_after, s.half_day_hours,
            s.short_leave_hours, s.is_night_shift, s.working_days
     FROM user_shifts us JOIN shifts s ON s.id = us.shift_id
     WHERE us.user_id = ? AND us.org_id = ? LIMIT 1`,
    [userId, orgId],
  );
  let essl = null;
  if (esslEmployeeId) {
    [[essl]] = await db().query(
      `SELECT s.essl_shift_id, s.shift_name, s.short_name, s.begin_time, s.end_time, s.duration_min
       FROM essl_attendance_logs a JOIN essl_shifts s ON s.essl_shift_id = a.ShiftId
       WHERE a.essl_employee_id = ? AND a.ShiftId NOT IN (1, 3, 4)
       ORDER BY a.AttendanceDate DESC LIMIT 1`,
      [esslEmployeeId],
    );
  }
  return { portal: portal || null, essl: essl || null };
}

/** Per-day merged attendance for a month (eSSL calculated + portal live). */
export async function loadMonthDays(userId, orgId, esslEmployeeId, year, month) {
  const { from, to, days } = monthRange(year, month);
  const [esslRows] = esslEmployeeId
    ? await db().query(
        `SELECT DATE_FORMAT(AttendanceDate, '%Y-%m-%d') AS d, InTime, OutTime, Duration, LateBy, EarlyBy,
                Status, StatusCode, Present, WeeklyOff, Holiday, IsOnLeave, LeaveType, PunchRecords, ShiftId
         FROM essl_attendance_logs
         WHERE essl_employee_id = ? AND AttendanceDate BETWEEN ? AND ?`,
        [esslEmployeeId, from, `${to} 23:59:59`],
      )
    : [[]];
  const [portalRows] = await db().query(
    `SELECT DATE_FORMAT(attendance_date, '%Y-%m-%d') AS d,
            DATE_FORMAT(check_in, '%Y-%m-%d %H:%i:%s') AS check_in,
            DATE_FORMAT(check_out, '%Y-%m-%d %H:%i:%s') AS check_out,
            attendance_status
     FROM attendance WHERE user_id = ? AND org_id = ? AND attendance_date BETWEEN ? AND ?`,
    [userId, orgId, from, to],
  );
  const [punchRows] = await db().query(
    `SELECT DATE_FORMAT(punch_date, '%Y-%m-%d') AS d, COUNT(*) n FROM essl_punches p
     JOIN essl_employees e ON e.device_code = p.device_code
     WHERE e.portal_user_id = ? AND p.punch_date BETWEEN ? AND ? GROUP BY p.punch_date`,
    [userId, from, to],
  );
  const [holidayRows] = await db().query(
    `SELECT DATE_FORMAT(holiday_date, '%Y-%m-%d') AS d, DATE_FORMAT(COALESCE(end_date, holiday_date), '%Y-%m-%d') AS e, holiday_name
     FROM holidays WHERE org_id = ? AND holiday_date <= ? AND COALESCE(end_date, holiday_date) >= ?`,
    [orgId, to, from],
  );

  const esslByDay = new Map(esslRows.map((r) => [r.d, r]));
  const portalByDay = new Map(portalRows.map((r) => [r.d, r]));
  const punchesByDay = new Map(punchRows.map((r) => [String(r.d).slice(0, 10), Number(r.n)]));
  const today = todayYmd();

  const out = [];
  for (let i = 1; i <= days; i++) {
    const date = `${year}-${pad(month)}-${pad(i)}`;
    const e = esslByDay.get(date);
    const p = portalByDay.get(date);
    const holiday = holidayRows.find((h) => date >= h.d && date <= h.e);
    const checkIn = cleanTime(e?.InTime) || p?.check_in || null;
    const checkOut = cleanTime(e?.OutTime) || p?.check_out || null;
    let status = e ? bucketOf(e.StatusCode) : null;
    // eSSL calculates with a delay; fall back to live portal attendance for recent days
    if ((!status || status === "absent") && p?.check_in) status = p.attendance_status || "present";
    if (!status && holiday) status = "holiday";
    // Company weekly off (Sat/Sun): an unpunched weekend day is a weekly off, not absent
    const isWeeklyOff = WEEKLY_OFF.has(new Date(`${date}T00:00:00`).getDay());
    if (isWeeklyOff && !checkIn && (!status || status === "absent")) status = "weekly_off";
    out.push({
      date,
      weekday: new Date(`${date}T00:00:00`).toLocaleDateString("en-IN", { weekday: "short" }),
      status: date > today
        ? (isWeeklyOff ? "weekly_off" : holiday ? "holiday" : "upcoming")
        : status || (date === today ? "pending" : "no_record"),
      essl_status: e ? String(e.Status || "").trim() || null : null,
      essl_status_code: e?.StatusCode ?? null,
      check_in: checkIn,
      check_out: checkOut,
      duration_min: e ? Number(e.Duration) || 0 : checkIn && checkOut
        ? Math.max(0, Math.round((new Date(checkOut.replace(" ", "T")) - new Date(checkIn.replace(" ", "T"))) / 60000))
        : 0,
      late_by_min: e ? Number(e.LateBy) || 0 : 0,
      early_by_min: e ? Number(e.EarlyBy) || 0 : 0,
      present_credit: e ? Number(e.Present) || 0 : p?.check_in ? 1 : 0,
      punch_count: punchesByDay.get(date) ?? 0,
      punch_records: e?.PunchRecords ? String(e.PunchRecords).replace(/,\s*$/, "") : null,
      holiday_name: holiday?.holiday_name ?? null,
      source: e ? "essl" : p ? "portal" : null,
    });
  }
  const policy = await getPolicy(orgId);
  if (!policy || to < policy.effective_from) return out;
  const judged = (await loadPolicyDays(orgId, [userId], from < policy.effective_from ? policy.effective_from : from, to, policy)).get(Number(userId));
  return out.map((d) => judged?.get(d.date) ?? d);
}

/** Days from the policy start until today, for totals that otherwise come straight from eSSL. */
async function policyDaysSoFar(userId, orgId, since = null) {
  const policy = await getPolicy(orgId);
  if (!policy) return { from: null, days: [] };
  const from = since && since > policy.effective_from ? since : policy.effective_from;
  return { from, days: [...((await loadPolicyDays(orgId, [userId], from, todayYmd(), policy)).get(Number(userId))?.values() ?? [])] };
}

const isLate = (d) => d.is_late ?? d.late_by_min > 0;

function summarize(days) {
  const s = {
    present: 0, half_day: 0, absent: 0, weekly_off: 0, holiday: 0, leave: 0,
    late: 0, early_exit: 0, total_minutes: 0, worked_days: 0, present_credit: 0,
  };
  for (const d of days) {
    if (d.status && s[d.status] != null) s[d.status] += 1;
    if (isLate(d)) s.late += 1;
    if (d.early_by_min > 0 && d.check_out) s.early_exit += 1;
    if (d.duration_min > 0) {
      s.total_minutes += d.duration_min;
      s.worked_days += 1;
    }
    s.present_credit += d.present_credit;
  }
  s.avg_minutes = s.worked_days ? Math.round(s.total_minutes / s.worked_days) : 0;
  const counted = s.present + s.half_day + s.absent;
  s.attendance_rate = counted ? Math.round(((s.present + s.half_day * 0.5) / counted) * 1000) / 10 : 0;
  return s;
}

/** One totals row per month, in the shape the trend and analytics queries return. */
function monthTotals(days) {
  const months = new Map();
  for (const d of days) months.set(d.date.slice(0, 7), [...(months.get(d.date.slice(0, 7)) ?? []), d]);
  return [...months].map(([ym, list]) => {
    const s = summarize(list);
    const lateMin = list.filter((d) => d.late_by_min > 0).map((d) => d.late_by_min);
    return {
      ym, present: s.present, half_day: s.half_day, absent: s.absent, weekly_off: s.weekly_off, late: s.late, early_exit: s.early_exit,
      avg_minutes: s.avg_minutes, total_minutes: s.total_minutes, avg_late_min: lateMin.length ? Math.round(lateMin.reduce((a, b) => a + b, 0) / lateMin.length) : 0,
    };
  });
}

/** Punches from the app or the website, in the shape of the machine punches. The place stands where the machine's name is. */
async function appPunches(orgId, userId, from, to, limit = 2000) {
  const [rows] = await db().query(
    `SELECT id AS device_log_id, 'location_punches' AS source_table, DATE_FORMAT(punch_at, '%Y-%m-%d %H:%i:%s') AS punch_at,
            DATE_FORMAT(punch_date, '%Y-%m-%d') AS punch_date, NULL AS essl_device_id, CONCAT(location_name, IF(platform = 'app', ' (app)', ' (website)')) AS device_name, action AS device_mode
     FROM location_punches WHERE org_id = ? AND user_id = ? AND punch_date BETWEEN ? AND ? ORDER BY punch_at DESC LIMIT ?`,
    [orgId, userId, from, to, limit],
  ).catch((e) => { if (e.code === "ER_NO_SUCH_TABLE") return [[]]; throw e; });
  return rows;
}
const newestFirst = (a, b) => String(b.punch_at).localeCompare(String(a.punch_at));

async function requireIdentity(req, res) {
  const identity = await loadIdentity(req.subject_user_id, req.org_id);
  if (!identity) {
    res.status(404).json({ message: "User not found" });
    return null;
  }
  return identity;
}

/** GET /api/employee-portal/dashboard?org_id= */
export const getEmployeeDashboard = async (req, res) => {
  try {
    const orgId = req.org_id;
    const userId = req.subject_user_id;
    const me = await requireIdentity(req, res);
    if (!me) return;
    const now = new Date();
    const year = now.getFullYear();
    const month = now.getMonth() + 1;

    const [days, shift, [leaves], [bio], [holidays], [recentPunches], [devices]] = await Promise.all([
      loadMonthDays(userId, orgId, me.essl_employee_id, year, month),
      loadShift(userId, orgId, me.essl_employee_id),
      db().query(
        `SELECT lt.id AS leave_type_id, lt.leave_type_name, el.short_name, el.yearly_limit, el.carry_forward_limit,
                b.total_leaves, b.used_leaves, b.remaining_leaves,
                DATE_FORMAT(b.valid_from, '%Y-%m-%d') AS valid_from, DATE_FORMAT(b.valid_to, '%Y-%m-%d') AS valid_to
         FROM employee_leave_balance b
         JOIN leave_types lt ON lt.id = b.leave_type_id
         LEFT JOIN essl_leave_types el ON el.leave_type_id = lt.id
         WHERE b.user_id = ? AND b.org_id = ? ORDER BY lt.id`,
        [userId, orgId],
      ),
      db().query(
        `SELECT BioType AS type, COUNT(*) AS templates FROM essl_employees_bio WHERE portal_user_id = ? GROUP BY BioType`,
        [userId],
      ),
      db().query(
        `SELECT holiday_name, DATE_FORMAT(holiday_date, '%Y-%m-%d') AS holiday_date,
                DATE_FORMAT(end_date, '%Y-%m-%d') AS end_date
         FROM holidays WHERE org_id = ? AND COALESCE(end_date, holiday_date) >= CURDATE()
         ORDER BY holiday_date LIMIT 5`,
        [orgId],
      ),
      db().query(
        `SELECT DATE_FORMAT(p.punch_at, '%Y-%m-%d %H:%i:%s') AS punch_at, p.essl_device_id, d.device_name
         FROM essl_punches p
         LEFT JOIN essl_devices d ON d.essl_device_id = p.essl_device_id
         WHERE UPPER(p.device_code) = UPPER(?) ORDER BY p.punch_at DESC LIMIT 8`,
        [me.device_code || me.emp_code || ""],
      ),
      db().query("SELECT MAX(synced_at) AS last_sync FROM essl_punches"),
    ]);

    // 6-month trend from eSSL calculated attendance
    const [trend] = me.essl_employee_id
      ? await db().query(
          `SELECT DATE_FORMAT(AttendanceDate, '%Y-%m') AS ym,
                  SUM(StatusCode IN ('P','WOP')) AS present,
                  SUM(StatusCode = '½P') AS half_day,
                  ${SQL_ABSENT} AS absent,
                  ${SQL_WEEKLY_OFF} AS weekly_off,
                  SUM(LateBy > 0) AS late,
                  ROUND(AVG(NULLIF(Duration, 0))) AS avg_minutes
           FROM essl_attendance_logs
           WHERE essl_employee_id = ? AND AttendanceDate >= DATE_SUB(DATE_FORMAT(CURDATE(), '%Y-%m-01'), INTERVAL 5 MONTH)
           GROUP BY ym ORDER BY ym`,
          [me.essl_employee_id],
        )
      : [[]];

    // months under the company policy are counted by it (they start on the 1st, so whole months are replaced)
    const { from: policyFrom, days: policyDays } = await policyDaysSoFar(userId, orgId);
    const trendRows = policyFrom ? [...trend.filter((t) => t.ym < policyFrom.slice(0, 7)), ...monthTotals(policyDays)].slice(-6) : trend;

    const sandwich = await sandwichSummary(orgId, userId, { year, month }, days);
    const today = days.find((d) => d.date === todayYmd()) || null;
    const [todayPunches] = await db().query(
      `SELECT DATE_FORMAT(p.punch_at, '%H:%i:%s') AS time, d.device_name
       FROM essl_punches p LEFT JOIN essl_devices d ON d.essl_device_id = p.essl_device_id
       WHERE UPPER(p.device_code) = UPPER(?) AND p.punch_date = CURDATE() ORDER BY p.punch_at`,
      [me.device_code || me.emp_code || ""],
    );
    const fromApp = await appPunches(orgId, userId, "2000-01-01", todayYmd(), 8);
    const todayFromApp = fromApp.filter((p) => p.punch_date === todayYmd()).map((p) => ({ time: p.punch_at.slice(11), device_name: p.device_name }));

    return res.json({
      success: true,
      data: {
        profile: me,
        shift,
        today: today ? { ...today, punches: [...todayPunches, ...todayFromApp].sort((a, b) => a.time.localeCompare(b.time)) } : null,
        month: { year, month, summary: summarize(days.filter((d) => d.date <= todayYmd())), days, sandwich },
        trend: trendRows.map((t) => ({
          ym: t.ym,
          present: Number(t.present) || 0,
          half_day: Number(t.half_day) || 0,
          absent: Number(t.absent) || 0,
          weekly_off: Number(t.weekly_off) || 0,
          late: Number(t.late) || 0,
          avg_minutes: Number(t.avg_minutes) || 0,
        })),
        leaves,
        biometric: { enrolled: bio, device_code: me.device_code },
        holidays,
        recent_punches: [...recentPunches, ...fromApp.map(({ punch_at, essl_device_id, device_name }) => ({ punch_at, essl_device_id, device_name }))].sort(newestFirst).slice(0, 8),
        last_sync: devices?.[0]?.last_sync ?? null,
      },
    });
  } catch (err) {
    console.error("getEmployeeDashboard:", err);
    return res.status(500).json({ message: "Failed to load dashboard" });
  }
};

/** GET /api/employee-portal/attendance?org_id=&year=&month= */
export const getEmployeeMonthAttendance = async (req, res) => {
  try {
    const ym = parseMonth(req.query);
    if (!ym) return res.status(400).json({ message: "Invalid month/year" });
    const me = await requireIdentity(req, res);
    if (!me) return;
    const days = await loadMonthDays(req.subject_user_id, req.org_id, me.essl_employee_id, ym.year, ym.month);
    const past = days.filter((d) => d.date <= todayYmd());
    return res.json({ success: true, data: { ...ym, summary: summarize(past), days, sandwich: await sandwichSummary(req.org_id, req.subject_user_id, ym, days) } });
  } catch (err) {
    console.error("getEmployeeMonthAttendance:", err);
    return res.status(500).json({ message: "Failed to load attendance" });
  }
};

/** GET /api/employee-portal/analytics?org_id=&months=12 */
export const getEmployeeAttendanceAnalytics = async (req, res) => {
  try {
    const months = Math.min(Math.max(Number(req.query.months) || 12, 1), 24);
    const me = await requireIdentity(req, res);
    if (!me) return;
    if (!me.essl_employee_id) return res.json({ success: true, data: { monthly: [], weekday: [], checkin_buckets: [] } });
    const id = me.essl_employee_id;
    const since = `DATE_SUB(DATE_FORMAT(CURDATE(), '%Y-%m-01'), INTERVAL ${months - 1} MONTH)`;
    const [[monthly], [weekday], [buckets]] = await Promise.all([
      db().query(
        `SELECT DATE_FORMAT(AttendanceDate, '%Y-%m') AS ym,
                SUM(StatusCode IN ('P','WOP')) present, SUM(StatusCode = '½P') half_day,
                ${SQL_ABSENT} absent, ${SQL_WEEKLY_OFF} weekly_off,
                SUM(LateBy > 0) late, SUM(EarlyBy > 0 AND OutTime NOT LIKE '1900%') early_exit,
                ROUND(AVG(NULLIF(Duration, 0))) avg_minutes, SUM(Duration) total_minutes,
                ROUND(AVG(NULLIF(LateBy, 0))) avg_late_min
         FROM essl_attendance_logs WHERE essl_employee_id = ? AND AttendanceDate >= ${since}
         GROUP BY ym ORDER BY ym`, [id]),
      db().query(
        `SELECT DAYOFWEEK(AttendanceDate) dow, COUNT(*) days,
                SUM(StatusCode IN ('P','WOP','½P')) attended, SUM(LateBy > 0) late,
                ROUND(AVG(NULLIF(Duration, 0))) avg_minutes
         FROM essl_attendance_logs WHERE essl_employee_id = ? AND AttendanceDate >= ${since}
         GROUP BY dow ORDER BY dow`, [id]),
      db().query(
        `SELECT DATE_FORMAT(InTime, '%H:00') AS hour, COUNT(*) n
         FROM essl_attendance_logs
         WHERE essl_employee_id = ? AND AttendanceDate >= ${since} AND InTime NOT LIKE '1900%'
         GROUP BY hour ORDER BY hour`, [id]),
    ]);
    const { from: policyFrom, days: policyDays } = await policyDaysSoFar(req.subject_user_id, req.org_id);
    if (policyFrom) {
      // late marks per weekday: eSSL before the policy started, the policy after it
      const [before] = await db().query(
        `SELECT DAYOFWEEK(AttendanceDate) dow, SUM(LateBy > 0) late FROM essl_attendance_logs
         WHERE essl_employee_id = ? AND AttendanceDate >= ${since} AND AttendanceDate < ? GROUP BY dow`, [id, policyFrom]);
      for (const w of weekday) {
        w.late = Number(before.find((b) => b.dow === w.dow)?.late ?? 0) + policyDays.filter((d) => d.is_late && new Date(`${d.date}T00:00:00`).getDay() + 1 === w.dow).length;
      }
    }
    const num = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, k === "ym" ? v : Number(v) || 0]));
    const DOW = ["", "Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    return res.json({
      success: true,
      data: {
        monthly: [...monthly.map(num).filter((m) => !policyFrom || m.ym < policyFrom.slice(0, 7)), ...monthTotals(policyDays)],
        weekday: weekday.map((w) => ({ ...num(w), day: DOW[w.dow] })),
        checkin_buckets: buckets.map((b) => ({ hour: b.hour, n: Number(b.n) })),
      },
    });
  } catch (err) {
    console.error("getEmployeeAttendanceAnalytics:", err);
    return res.status(500).json({ message: "Failed to load analytics" });
  }
};

/** GET /api/employee-portal/punches?org_id=&from=&to= */
export const getEmployeePunches = async (req, res) => {
  try {
    const me = await requireIdentity(req, res);
    if (!me) return;
    const re = /^\d{4}-\d{2}-\d{2}$/;
    const to = re.test(String(req.query.to)) ? String(req.query.to) : todayYmd();
    const from = re.test(String(req.query.from))
      ? String(req.query.from)
      : (() => { const d = new Date(); d.setDate(d.getDate() - 30); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; })();
    const code = me.device_code || me.emp_code || "";
    const [rows] = await db().query(
      `SELECT p.device_log_id, p.source_table, DATE_FORMAT(p.punch_at, '%Y-%m-%d %H:%i:%s') AS punch_at,
              DATE_FORMAT(p.punch_date, '%Y-%m-%d') AS punch_date, p.essl_device_id, d.device_name, d.direction AS device_mode
       FROM essl_punches p LEFT JOIN essl_devices d ON d.essl_device_id = p.essl_device_id
       WHERE UPPER(p.device_code) = UPPER(?) AND p.punch_date BETWEEN ? AND ?
       ORDER BY p.punch_at DESC LIMIT 2000`,
      [code, from, to],
    );
    const [[sync]] = await db().query("SELECT MAX(synced_at) AS last_sync, DATE_FORMAT(MIN(punch_date), '%Y-%m-%d') AS first_date FROM essl_punches");
    return res.json({ success: true, data: { from, to, device_code: code, punches: [...rows, ...(await appPunches(req.org_id, req.subject_user_id, from, to))].sort(newestFirst), last_sync: sync?.last_sync ?? null, available_from: sync?.first_date ?? null } });
  } catch (err) {
    console.error("getEmployeePunches:", err);
    return res.status(500).json({ message: "Failed to load punches" });
  }
};

/** GET /api/employee-portal/rules?org_id= */
export const getEmployeeRules = async (req, res) => {
  try {
    const orgId = req.org_id;
    const me = await requireIdentity(req, res);
    if (!me) return;
    const policy = await getPolicy(orgId);
    const [shift, [leaveTypes], [[leaveYear]], [holidays], [statuses], [esslShifts], [devices]] = await Promise.all([
      loadShift(req.subject_user_id, orgId, me.essl_employee_id),
      db().query(
        `SELECT lt.id, lt.leave_type_name, el.short_name, el.yearly_limit, el.carry_forward_limit, el.gender,
                el.consider_weekly_off, el.consider_holiday, el.allow_negative_balance, el.marked_as
         FROM leave_types lt LEFT JOIN essl_leave_types el ON el.leave_type_id = lt.id
         WHERE lt.org_id = ? ORDER BY lt.id`, [orgId]),
      db().query(`SELECT leave_year_start_month, leave_year_start_day, current_leave_year,
                         DATE_FORMAT(current_year_from, '%Y-%m-%d') AS year_from, DATE_FORMAT(current_year_to, '%Y-%m-%d') AS year_to
                  FROM essl_leave_settings WHERE id = 1`),
      db().query(
        `SELECT holiday_name, DATE_FORMAT(holiday_date, '%Y-%m-%d') AS holiday_date, DATE_FORMAT(end_date, '%Y-%m-%d') AS end_date
         FROM holidays WHERE org_id = ? AND YEAR(holiday_date) >= YEAR(CURDATE()) - 0 ORDER BY holiday_date`, [orgId]),
      db().query(
        `SELECT TRIM(StatusCode) AS code, TRIM(Status) AS label, COUNT(*) AS days
         FROM essl_attendance_logs WHERE StatusCode IS NOT NULL AND StatusCode <> '' GROUP BY TRIM(StatusCode), TRIM(Status) ORDER BY days DESC`),
      db().query(
        `SELECT shift_name, short_name, begin_time, end_time, duration_min FROM essl_shifts
         WHERE begin_time <> end_time ORDER BY essl_shift_id`),
      db().query(
        `SELECT device_name, direction FROM essl_devices WHERE serial_number IS NOT NULL AND serial_number <> '' ORDER BY essl_device_id`),
    ]);
    return res.json({
      success: true,
      data: {
        shift, essl_shifts: esslShifts, leave_types: leaveTypes, leave_year: leaveYear || null,
        holidays, status_codes: statuses, devices,
        checkout_after: String(process.env.BIOMETRIC_CHECKOUT_AFTER || "").trim() || null,
        weekly_off_days: WEEKLY_OFF_LABELS, policy, sandwich: publicRules(rulesOn(await getVersions(orgId), todayYmd())),
      },
    });
  } catch (err) {
    console.error("getEmployeeRules:", err);
    return res.status(500).json({ message: "Failed to load rules" });
  }
};

/** GET /api/employee-portal/profile?org_id= — "My info": portal account + eSSL machine record */
export const getEmployeeProfile = async (req, res) => {
  try {
    const orgId = req.org_id;
    const userId = req.subject_user_id;
    const me = await requireIdentity(req, res);
    if (!me) return;
    const eid = me.essl_employee_id;

    const soFar = await policyDaysSoFar(userId, orgId);
    const since = summarize(soFar.days);
    const [[[extra]], [[org]], [teams], shift, [leaves], [bio], [machines], [[stats]], [[portalStats]]] = await Promise.all([
      db().query(
        `SELECT e.employment_type, DATE_FORMAT(e.enrolled_date,'%Y-%m-%d %H:%i:%s') AS enrolled_date, e.blood_group, e.location,
                e.contact_no AS essl_contact_no, e.email AS essl_email, DATE_FORMAT(e.synced_at,'%Y-%m-%d %H:%i:%s') AS essl_synced_at,
                ed.device_name AS enrolled_device_name,
                u.user_image, DATE_FORMAT(u.created_at,'%Y-%m-%d') AS account_created, om.is_active,
                DATE_FORMAT(om.created_at,'%Y-%m-%d') AS member_since, bm.id IS NOT NULL AS biometric_linked
         FROM apt_users u
         LEFT JOIN apt_org_members om ON om.user_id = u.id AND om.org_id = ?
         LEFT JOIN essl_employees e ON e.portal_user_id = u.id
         LEFT JOIN essl_devices ed ON ed.essl_device_id = e.enrolled_device_id
         LEFT JOIN biometric_employee_mappings bm ON bm.user_id = u.id AND bm.org_id = ?
         WHERE u.id = ? LIMIT 1`,
        [orgId, orgId, userId],
      ),
      db().query(`SELECT org_name, org_email, org_phone FROM apt_organizations WHERE id = ?`, [orgId]),
      db().query(
        `SELECT t.team_name, DATE_FORMAT(tm.joined_date,'%Y-%m-%d') AS joined_date
         FROM team_members tm JOIN org_teams t ON t.id = tm.team_id
         WHERE tm.user_id = ? AND tm.org_id = ? AND tm.leave_date IS NULL ORDER BY tm.joined_date`,
        [userId, orgId],
      ),
      loadShift(userId, orgId, eid),
      db().query(
        `SELECT lt.leave_type_name, el.short_name, b.total_leaves, b.used_leaves, b.remaining_leaves
         FROM employee_leave_balance b JOIN leave_types lt ON lt.id = b.leave_type_id
         LEFT JOIN essl_leave_types el ON el.leave_type_id = lt.id
         WHERE b.user_id = ? AND b.org_id = ? ORDER BY lt.id`,
        [userId, orgId],
      ),
      db().query(`SELECT BioType AS type, COUNT(*) AS templates FROM essl_employees_bio WHERE portal_user_id = ? GROUP BY BioType`, [userId]),
      eid
        ? db().query(
            `SELECT d.essl_device_id, d.device_name, d.serial_number, d.location, d.direction
             FROM essl_device_users du JOIN essl_devices d ON d.essl_device_id = du.essl_device_id
             WHERE du.essl_employee_id = ? ORDER BY d.device_name`,
            [eid],
          )
        : [[]],
      eid
        ? db().query(
            `SELECT DATE_FORMAT(MIN(AttendanceDate),'%Y-%m-%d') AS first_day, DATE_FORMAT(MAX(AttendanceDate),'%Y-%m-%d') AS last_day,
                    SUM(StatusCode IN ('P','WOP')) AS present, SUM(StatusCode = '½P') AS half_day, SUM(LateBy > 0) AS late,
                    ${SQL_ABSENT} AS absent
             FROM essl_attendance_logs WHERE essl_employee_id = ? AND AttendanceDate <= CURDATE() AND AttendanceDate < COALESCE(?, '9999-12-31')`,
            [eid, soFar.from],
          )
        : [[{}]],
      db().query(
        `SELECT DATE_FORMAT(MIN(punch_at),'%Y-%m-%d %H:%i:%s') AS first_punch, DATE_FORMAT(MAX(punch_at),'%Y-%m-%d %H:%i:%s') AS last_punch,
                COUNT(*) AS punches
         FROM essl_punches WHERE device_code = ?`,
        [me.device_code || me.emp_code || ""],
      ),
    ]);

    return res.json({
      success: true,
      data: {
        profile: { ...me, ...(extra || {}) },
        organization: org || null,
        teams,
        shift,
        weekly_off_days: WEEKLY_OFF_LABELS,
        leaves,
        biometric: { enrolled: bio, machines },
        lifetime: {
          first_day: stats?.first_day ?? null,
          last_day: soFar.days.filter((d) => d.check_in).at(-1)?.date ?? stats?.last_day ?? null,
          present: (Number(stats?.present) || 0) + since.present,
          half_day: (Number(stats?.half_day) || 0) + since.half_day,
          absent: (Number(stats?.absent) || 0) + since.absent,
          late: (Number(stats?.late) || 0) + since.late,
          first_punch: portalStats?.first_punch ?? null,
          last_punch: portalStats?.last_punch ?? null,
          punches: Number(portalStats?.punches) || 0,
        },
      },
    });
  } catch (err) {
    console.error("[employee-portal] profile", err);
    return res.status(500).json({ message: "Could not load profile" });
  }
};

/** GET /api/employee-portal/leave-requests?org_id=&user_id= — the subject's leave applications (newest first). */
export const getEmployeeLeaveRequests = async (req, res) => {
  try {
    const userId = req.subject_user_id;
    const orgId = req.org_id;
    const [[current], [legacy]] = await Promise.all([
      db().query(
        `SELECT el.id, COALESCE(lt.leave_type_name, IF(el.leave_type_id = 0, 'Unpaid leave', 'Leave')) AS leave_type,
                DATE_FORMAT(el.start_date, '%Y-%m-%d') AS start_date, DATE_FORMAT(el.end_date, '%Y-%m-%d') AS end_date,
                el.leave_days, el.leave_duration, el.reason, LOWER(el.leave_status) AS status,
                DATE_FORMAT(el.created_at, '%Y-%m-%d %H:%i:%s') AS applied_at
         FROM employee_leave el
         LEFT JOIN leave_types lt ON lt.id = el.leave_type_id
         WHERE el.user_id = ? AND el.org_id = ?
         ORDER BY el.start_date DESC LIMIT 100`,
        [userId, orgId],
      ),
      db().query(
        `SELECT id, COALESCE(leave_type, 'Leave') AS leave_type,
                DATE_FORMAT(start_date, '%Y-%m-%d') AS start_date, DATE_FORMAT(end_date, '%Y-%m-%d') AS end_date,
                DATEDIFF(end_date, start_date) + 1 AS leave_days, NULL AS leave_duration, reason, LOWER(status) AS status,
                DATE_FORMAT(created_at, '%Y-%m-%d %H:%i:%s') AS applied_at
         FROM leave_quiry
         WHERE user_id = ? AND org_id = ?
         ORDER BY start_date DESC LIMIT 100`,
        [userId, orgId],
      ),
    ]);
    const rows = [
      ...current.map((r) => ({ ...r, source: "portal" })),
      ...legacy.map((r) => ({ ...r, id: `q${r.id}`, source: "legacy" })),
    ].sort((a, b) => String(b.start_date).localeCompare(String(a.start_date)));
    return res.json({ success: true, data: rows });
  } catch (err) {
    console.error("[employee-portal] leave-requests", err);
    return res.status(500).json({ message: "Could not load leave requests" });
  }
};
