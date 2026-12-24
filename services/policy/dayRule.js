/**
 * Company attendance policy: the one place that decides what a working day counts as.
 * Used by the employee portal, HR / manager views, exports, payroll and the month-end job.
 *
 * Every organization has its own row in org_attendance_policy. An organization without a row keeps the
 * older built-in behaviour, and days before `effective_from` are never re-judged.
 * This file is pure (no database) so it can be tested on its own; see attendancePolicy.js for loading the row.
 */
export const POLICY_DEFAULTS = {
  shift_start: "09:30", shift_end: "18:30",
  on_time_until: "09:45", // later than this is late
  late_until: "10:30", // later than this is a half day
  noon: "12:00", // arriving after this and leaving before full_day_out is a leave
  second_half_in_by: "14:00", // morning half-day leave: be in by this time ...
  second_half_grace: "14:15", // ... and after this it is half day + late
  early_out_from: "13:45", // leaving before this is a leave
  half_day_out_from: "14:00", // leaving between early_out_from and this is half day + late
  full_day_out: "18:20", // leaving before this is a half day
};
export const TIME_KEYS = Object.keys(POLICY_DEFAULTS);

export function toMinutes(value) {
  const m = String(value ?? "").match(/(\d{1,2}):(\d{2})(?::\d{2})?$/);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

export function label12h(value) {
  const t = toMinutes(value);
  if (t == null) return "";
  const h = Math.floor(t / 60);
  return `${((h + 11) % 12) + 1}:${String(t % 60).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
}

/** Unpaid / leave days that a number of late marks turns into (3 lates = 1, 6 = 2). */
export function latePenalty(policy, lates) {
  return policy.lates_per_absent > 0 ? Math.floor(lates / policy.lates_per_absent) * policy.late_absent_days : 0;
}

/**
 * Judge one working day from its first and last punch.
 * @param halfLeave "session_1" (morning off) | "session_2" (afternoon off) | null: an approved half-day leave
 * @param open      the day is still running, or the punch-out is missing: only the arrival is judged
 * @returns {{status: "present"|"half_day"|"absent", late: boolean, note: string|null}}
 */
export function classifyDay(policy, { checkIn, checkOut, halfLeave = null, open = false }) {
  const t = Object.fromEntries(TIME_KEYS.map((k) => [k, toMinutes(policy[k])]));
  const at = (k) => label12h(policy[k]);
  const day = (status, late = false, note = null) => ({ status, late, note });
  const inAt = toMinutes(checkIn);
  if (inAt == null) return day("absent", false, "No punch on this day");
  const outAt = open ? Math.max(t.full_day_out, toMinutes(checkOut) ?? 0) : toMinutes(checkOut) ?? inAt;
  const lateIn = inAt > t.on_time_until && inAt <= t.late_until;

  if (halfLeave === "session_1") {
    if (outAt < t.full_day_out) return day("absent", false, `Left before ${at("full_day_out")} after a morning half day, so it counts as a leave`);
    return inAt > t.second_half_grace
      ? day("half_day", true, `Morning half day, but arrived after ${at("second_half_grace")}`)
      : day("half_day", false, "Morning half-day leave");
  }
  if (outAt < t.early_out_from) return day("absent", false, `Left before ${at("early_out_from")}, so it counts as a leave`);
  if (halfLeave === "session_2") {
    if (outAt < t.half_day_out_from) return day("half_day", true, `Afternoon half day, but left before ${at("half_day_out_from")}`);
    return inAt > t.on_time_until ? day("half_day", true, `Afternoon half day, but arrived after ${at("on_time_until")}`) : day("half_day", false, "Afternoon half-day leave");
  }

  if (inAt > t.noon && outAt < t.full_day_out) return day("absent", false, `Arrived after ${at("noon")} and left before ${at("full_day_out")}, so it counts as a leave`);
  if (inAt > t.second_half_grace) return day("half_day", true, `Arrived after ${at("second_half_grace")}`);
  if (outAt < t.half_day_out_from) return day("half_day", true, `Left between ${at("early_out_from")} and ${at("half_day_out_from")}`);
  if (outAt < t.full_day_out) return day("half_day", lateIn, `Left before ${at("full_day_out")}${lateIn ? ` and arrived after ${at("on_time_until")}` : ""}`);
  if (inAt > t.late_until) return day("half_day", false, `Arrived after ${at("late_until")}`);
  return lateIn ? day("present", true, `Arrived after ${at("on_time_until")}`) : day("present");
}
