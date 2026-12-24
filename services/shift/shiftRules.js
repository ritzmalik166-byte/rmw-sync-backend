/**
 * The rules of shift based attendance. Pure functions, no database, so they can be tested on their own
 * (tests/shiftRules.test.mjs).
 *
 *   1. Which shift is a person on, on a given day?          resolveShift
 *   2. What are that shift's late / half-day limits?        rulesForShift
 *   3. What does the day count as?                          judgeDay
 *
 * The limits come from the company attendance policy, moved to the shift's own hours. Judging a working day is still
 * done by classifyDay (services/policy/dayRule.js), so both calculations share one set of late and half-day rules.
 */
import { POLICY_DEFAULTS, classifyDay, toMinutes } from "../policy/dayRule.js";

export const WEEK = ["MON", "TUE", "WED", "THU", "FRI", "SAT", "SUN"];
const JS_DAY = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];
/** Shorter shifts leave no room for the half-day rules; longer ones are usually a typing mistake. */
export const MIN_SHIFT_MIN = 6 * 60;
export const MAX_SHIFT_MIN = 14 * 60;

export const weekdayOf = (date) => JS_DAY[new Date(`${date}T00:00:00`).getDay()];
export const parseDays = (value) => {
  const given = (Array.isArray(value) ? value : String(value ?? "").split(",")).map((d) => String(d).trim().toUpperCase().slice(0, 3));
  return WEEK.filter((d) => given.includes(d));
};
export const hhmm = (min) => {
  const m = Math.max(0, Math.min(1439, Math.round(min)));
  return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
};

/** The hours used for people without a shift: the company policy and its weekly offs. */
export function companyDefault(policy = POLICY_DEFAULTS, offDays = "SAT,SUN") {
  const off = parseDays(offDays);
  const p = { ...POLICY_DEFAULTS, ...policy };
  return {
    id: null, shift_name: "Company default", start_time: p.shift_start, end_time: p.shift_end, working_days: WEEK.filter((d) => !off.includes(d)),
    late_after_min: toMinutes(p.on_time_until) - toMinutes(p.shift_start), half_day_after_min: toMinutes(p.late_until) - toMinutes(p.shift_start),
    early_out_min: toMinutes(p.shift_end) - toMinutes(p.full_day_out),
  };
}

/**
 * The shift's limits, in the shape classifyDay expects. Arrival limits count from the shift start, leaving limits from its end.
 * The midday limits (half-day leave) keep their place in the middle of the shift.
 */
export function rulesForShift(shift, policy = POLICY_DEFAULTS) {
  const p = { ...POLICY_DEFAULTS, ...policy };
  const start = toMinutes(shift.start_time), end = toMinutes(shift.end_time);
  const middle = (start - toMinutes(p.shift_start) + end - toMinutes(p.shift_end)) / 2;
  const moved = (key) => hhmm(toMinutes(p[key]) + middle);
  const noon = moved("noon");
  return {
    shift_start: hhmm(start), shift_end: hhmm(end),
    on_time_until: hhmm(start + Number(shift.late_after_min)),
    late_until: hhmm(Math.min(start + Number(shift.half_day_after_min), toMinutes(noon))),
    noon, second_half_in_by: moved("second_half_in_by"), second_half_grace: moved("second_half_grace"),
    early_out_from: moved("early_out_from"), half_day_out_from: moved("half_day_out_from"),
    full_day_out: hhmm(end - Number(shift.early_out_min)),
  };
}

/** The newest row on or before the date. Rows are sorted by effective_from, oldest first. */
export const activeRow = (rows, date) => (rows ?? []).filter((r) => r.effective_from <= date).at(-1) ?? null;

/**
 * An employee's own shift wins over the department's. Without either, the company default applies.
 * @returns {{shift_id: number|null, source: "employee"|"department"|"default", since: string|null}}
 */
export function resolveShift(date, { own, department }) {
  const mine = activeRow(own, date);
  if (mine?.shift_id) return { shift_id: mine.shift_id, source: "employee", since: mine.effective_from };
  const team = activeRow(department, date);
  if (team?.shift_id) return { shift_id: team.shift_id, source: "department", since: team.effective_from };
  return { shift_id: null, source: "default", since: null };
}

/**
 * Judge one day by the shift. `day` carries the facts (punches, leave, holiday, corrections) as read by loadPolicyDays;
 * everything that depends on the timing or the weekly offs is worked out again here.
 * @param now { today: "YYYY-MM-DD", minutes: minutes since midnight }
 * @param firstDay the first day this person has any attendance; before it there is nothing to judge
 */
export function judgeDay(day, { shift, rules, now, firstDay }) {
  const { date, check_in: checkIn, check_out: checkOut, leave } = day;
  const off = !shift.working_days.includes(weekdayOf(date));
  const holiday = Boolean(day.holiday_name);
  const half = leave?.days === 0.5 ? leave.session : null;
  const fullLeave = Boolean(leave) && leave.days !== 0.5;
  const isToday = date === now.today;
  const running = isToday && !(checkOut && now.minutes >= toMinutes(rules.full_day_out));
  const missedOut = Boolean(checkIn) && !checkOut && date < now.today;

  let status, late = false, note = null;
  if (date > now.today) status = off ? "weekly_off" : holiday ? "holiday" : fullLeave ? "leave" : "upcoming";
  else if ((off || holiday) && checkIn) { status = "present"; note = off ? "Worked on a weekly off" : "Worked on a holiday"; }
  else if (off) status = "weekly_off";
  else if (holiday) status = "holiday";
  else if (checkIn) {
    ({ status, late, note } = classifyDay(rules, { checkIn, checkOut, halfLeave: half, open: running || missedOut }));
    if (missedOut) note = `${note ? `${note}. ` : ""}No punch-out found: please regularize this day`;
  } else if (fullLeave) { status = "leave"; note = leave.name; }
  else if (isToday) status = "pending";
  else if (!firstDay || date < firstDay) status = "no_record";
  else ({ status, note } = classifyDay(rules, { checkIn: null }));

  const inAt = toMinutes(checkIn), outAt = toMinutes(checkOut);
  const judgedOut = checkOut && !running && !off && !holiday && half !== "session_2";
  return {
    ...day, status, is_late: late, policy_note: note, missed_punch_out: missedOut,
    late_by_min: late && inAt > toMinutes(rules.on_time_until) ? Math.max(1, inAt - toMinutes(half === "session_1" ? rules.second_half_in_by : rules.shift_start)) : 0,
    early_by_min: judgedOut && outAt < toMinutes(rules.full_day_out) ? toMinutes(rules.shift_end) - outAt : 0,
    present_credit: status === "present" ? 1 : status === "half_day" ? 0.5 : 0,
    worked_off: off && Boolean(checkIn) && date <= now.today,
  };
}

/** Month totals. Days that have not happened yet are not counted. */
export function summarizeDays(days, today) {
  const s = { present: 0, half_day: 0, absent: 0, leave: 0, weekly_off: 0, holiday: 0, late: 0, worked_off: 0, missed_punch_out: 0, total_minutes: 0, working_days: 0, attendance_rate: 0 };
  let judged = 0;
  for (const d of days) {
    if (d.date > today) continue;
    if (!["weekly_off", "holiday"].includes(d.status) && !d.worked_off && !d.holiday_name) s.working_days += 1;
    if (s[d.status] != null) s[d.status] += 1;
    if (["present", "half_day", "absent"].includes(d.status)) judged += 1;
    if (d.is_late) s.late += 1;
    if (d.worked_off) s.worked_off += 1;
    if (d.missed_punch_out) s.missed_punch_out += 1;
    s.total_minutes += d.duration_min || 0;
  }
  s.attendance_rate = judged ? Math.round(((s.present + s.half_day / 2) / judged) * 1000) / 10 : 0;
  return s;
}

/** Check what HR typed. Returns the clean shift, or throws a message they can act on. */
export function cleanShift(input) {
  const bad = (message) => { throw Object.assign(new Error(message), { status: 400 }); };
  const name = String(input?.shift_name ?? "").trim().replace(/\s+/g, " ");
  if (name.length < 2 || name.length > 80) bad("Give the shift a name (2 to 80 letters).");
  const valid = (v) => /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/.test(String(v ?? ""));
  if (!valid(input.start_time) || !valid(input.end_time)) bad("Choose a start and an end time.");
  const length = toMinutes(input.end_time) - toMinutes(input.start_time);
  if (length <= 0) bad("The shift must end after it starts, on the same day. Night shifts are not supported yet.");
  if (length < MIN_SHIFT_MIN || length > MAX_SHIFT_MIN) bad(`A shift must be between ${MIN_SHIFT_MIN / 60} and ${MAX_SHIFT_MIN / 60} hours long.`);
  const days = parseDays(input.working_days);
  if (!days.length) bad("Choose at least one working day.");
  const minutes = (key, label, max, fallback) => {
    const n = input[key] === undefined || input[key] === "" || input[key] === null ? fallback : Number(input[key]);
    if (!Number.isInteger(n) || n < 0 || n > max) bad(`${label} must be between 0 and ${max} minutes.`);
    return n;
  };
  const late = minutes("late_after_min", "Late after", 120, 15);
  const half = minutes("half_day_after_min", "Half day after", 180, 60);
  if (half < late) bad("The half-day limit must come after the late limit.");
  return {
    shift_name: name, start_time: hhmm(toMinutes(input.start_time)), end_time: hhmm(toMinutes(input.end_time)), working_days: days,
    late_after_min: late, half_day_after_min: half, early_out_min: minutes("early_out_min", "Leaving early", 120, 10),
  };
}
