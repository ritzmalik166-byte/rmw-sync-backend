/**
 * Sandwich policy: weekly offs and holidays next to an unapproved absence are unpaid too. Pure rules, no database.
 *
 * Saturday and Sunday off, absent on Monday without a leave approved in advance: Monday is a day of loss of pay as before,
 * and Saturday and Sunday become "sandwich days" on top of it (3 days in all). With a holiday on Friday it is 4.
 *
 * Every organization writes its own rules (org_sandwich_policy, one row per change, so past months keep the rules they had).
 * What the rules can say is in RULE_DEFAULTS. A sandwich belongs to the month of the absence that caused it.
 */
export const APPLIES_WHEN = ["after", "before", "either", "both"];
export const LEAVE_RULES = ["approved_before", "applied_before", "approved", "none"];

export const RULE_DEFAULTS = {
  policy_name: "Sandwich leave policy",
  enabled: 1,
  applies_when: "after", // absent on the working day after the offs / before them / on either side / on both sides
  count_weekly_offs: 1,
  count_holidays: 1,
  leave_rule: "approved_before", // which leave protects: approved before the day / applied before it / any approved / none
  notice_days: 1, // the leave must be applied for at least this many days ahead
  half_day_counts: 0, // a half day off counts as an absence
  min_off_days: 1, // shorter breaks are left alone
  max_days: 0, // at most this many sandwich days for one break, 0 = no limit
  day_value: 1, // loss of pay for one sandwich day
  free_per_month: 0, // the first sandwiches of a month that cost nothing
  exempt_user_ids: [],
};

const FLAGS = ["enabled", "count_weekly_offs", "count_holidays", "half_day_counts"];
const bad = (message) => { throw Object.assign(new Error(message), { status: 400 }); };
const pad = (n) => String(n).padStart(2, "0");
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export function addDays(date, n) {
  const d = new Date(`${date}T00:00:00`);
  d.setDate(d.getDate() + n);
  return ymd(d);
}
const round2 = (n) => Math.round(n * 100) / 100;
const short = (date) => new Date(`${date}T00:00:00`).toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short" });

/** Check what HR sent. Returns clean rules, or throws a message they can act on. */
export function cleanRules(input) {
  const v = { ...RULE_DEFAULTS, ...(input ?? {}) };
  const name = String(v.policy_name ?? "").trim().replace(/\s+/g, " ");
  if (name.length < 2 || name.length > 80) bad("Give the policy a name (2 to 80 letters).");
  if (!APPLIES_WHEN.includes(v.applies_when)) bad("Choose which absence makes a sandwich.");
  if (!LEAVE_RULES.includes(v.leave_rule)) bad("Choose which leave is accepted.");
  const whole = (key, label, min, max) => {
    const n = Number(v[key]);
    if (v[key] === "" || v[key] === null || !Number.isInteger(n) || n < min || n > max) bad(`${label} must be a whole number from ${min} to ${max}.`);
    return n;
  };
  const out = { policy_name: name, applies_when: v.applies_when, leave_rule: v.leave_rule };
  for (const k of FLAGS) out[k] = v[k] === true || Number(v[k]) === 1 ? 1 : 0;
  if (!out.count_weekly_offs && !out.count_holidays) bad("Count weekly offs, holidays or both.");
  out.notice_days = whole("notice_days", "Days of notice", 0, 60);
  out.min_off_days = whole("min_off_days", "Shortest break", 1, 10);
  out.max_days = whole("max_days", "Most days for one break", 0, 31);
  out.free_per_month = whole("free_per_month", "Free sandwiches in a month", 0, 31);
  out.day_value = Number(v.day_value);
  if (v.day_value === "" || ![0.25, 0.5, 0.75, 1, 1.5, 2].includes(out.day_value)) bad("Choose how much pay one sandwich day costs.");
  if (!Array.isArray(v.exempt_user_ids) || v.exempt_user_ids.some((id) => !Number.isInteger(Number(id)) || Number(id) < 1)) bad("The list of people left out is not valid.");
  out.exempt_user_ids = [...new Set(v.exempt_user_ids.map(Number))];
  return out;
}

/** The rules in force on a date. Versions are sorted by effective_from, oldest first. */
export const rulesOn = (versions, date) => (versions ?? []).filter((v) => v.effective_from <= date).at(-1) ?? null;

/**
 * Does an approved leave protect the day it is taken on?
 * @param leaves approved leaves on that day: { applied: "YYYY-MM-DD", approved: "YYYY-MM-DD" | null, start: "YYYY-MM-DD", half: boolean }
 */
export function isProtected(rules, date, leaves) {
  if (rules.leave_rule === "none") return false;
  return (leaves ?? []).some((l) => {
    if (rules.leave_rule === "approved") return true;
    if (!l.applied || l.applied > addDays(l.start ?? date, -rules.notice_days)) return false;
    return rules.leave_rule === "applied_before" || (Boolean(l.approved) && l.approved < date);
  });
}

/** A half-day leave does not cover a day that was missed completely; two of them do. */
const coversDay = (leaves) => (leaves ?? []).some((l) => !l.half) || (leaves ?? []).length > 1;

/** "off" | "away" | "leave" | "half" | "in" | null (not known yet, or not employed) */
export function dayState(day, { joinDate, today, leaves, regularized }) {
  if (!day || (joinDate && day.date < joinDate)) return null;
  if (day.status === "weekly_off" || day.status === "holiday") return day.check_in ? "in" : "off";
  if (day.status === "leave") return "leave";
  if (day.date > today || day.status === "pending" || day.status === "upcoming") return null;
  if (day.date === today && !day.check_in) return null;
  if (!day.policy && regularized?.has(day.date)) return "in";
  if (day.status === "half_day") return "half";
  // someone who came and left early is not "absent" here, even though the day itself may count as a leave
  if (day.check_in) return "in";
  if (day.status === "absent") return coversDay(leaves) ? "leave" : "away";
  if (day.status === "no_record") return coversDay(leaves) ? "leave" : joinDate ? "away" : null;
  return "in";
}

/**
 * Every sandwich of one person.
 * @param days      judged days in date order, without gaps, a few weeks wider than the months that are asked for
 * @param versions  the organization's rules, oldest first
 * @param leavesOn  Map date -> approved leaves on that day (see isProtected)
 * @returns [{ month, from, to, absent_on, side, days, waived, note, off_days: [{ date, kind, name, lop }] }]
 */
export function findSandwiches(days, { userId, versions, leavesOn = new Map(), joinDate = null, regularized = null, today }) {
  if (!versions?.some((v) => v.enabled)) return [];
  const states = days.map((d) => dayState(d, { joinDate, today, leaves: leavesOn.get(d.date), regularized }));
  // Nobody is paid for the offs of a finished month without any attendance or leave, so they cannot be charged again here.
  const cameIn = new Set(days.filter((_, i) => ["in", "half", "leave"].includes(states[i])).map((d) => d.date.slice(0, 7)));
  const unpaidAnyway = (date) => !cameIn.has(date.slice(0, 7)) && date.slice(0, 7) < today.slice(0, 7);
  const out = [];
  const used = new Map(); // month -> sandwiches so far, for the free ones
  /** Is this side an absence that counts under `rules`? */
  const counts = (i, rules) => {
    const s = states[i];
    if (s === "away") return true;
    if (s !== "leave" && !(s === "half" && rules.half_day_counts)) return false;
    return !isProtected(rules, days[i].date, leavesOn.get(days[i].date));
  };
  for (let i = 0; i < days.length; i++) {
    if (states[i] !== "off") continue;
    let end = i;
    while (states[end + 1] === "off") end += 1;
    const before = i - 1, after = end + 1, run = days.slice(i, end + 1);
    i = end;
    // the absence decides both the month and the version of the rules
    const hit = (side, index) => {
      if (!states[index]) return null;
      const rules = rulesOn(versions, days[index].date);
      if (!rules?.enabled || rules.exempt_user_ids.includes(Number(userId)) || !counts(index, rules)) return null;
      const ok = side === "before" ? ["before", "either"].includes(rules.applies_when)
        : ["after", "either"].includes(rules.applies_when) || (rules.applies_when === "both" && counts(before, rules));
      return ok ? { side, index, rules } : null;
    };
    const found = hit("before", before) ?? hit("after", after);
    if (!found) continue;
    if (unpaidAnyway(days[found.index].date)) continue; // a month without any pay has nothing left to take
    const { rules } = found;
    let charged = run.filter((d) => (d.status === "holiday" ? rules.count_holidays : rules.count_weekly_offs));
    if (charged.length < rules.min_off_days) continue;
    // with a limit, the days closest to the absence are the ones that count
    if (rules.max_days && charged.length > rules.max_days) charged = found.side === "after" ? charged.slice(-rules.max_days) : charged.slice(0, rules.max_days);
    charged = charged.filter((d) => !unpaidAnyway(d.date));
    if (!charged.length) continue;
    const absent = days[found.index].date, month = absent.slice(0, 7);
    const nth = (used.get(month) ?? 0) + 1;
    used.set(month, nth);
    const waived = nth <= rules.free_per_month;
    const state = states[found.index];
    const why = state === "away" ? "Absent" : state === "half" ? "Half day" : { approved_before: "Leave not approved in advance", applied_before: "Leave applied for too late" }[rules.leave_rule] ?? "On leave";
    out.push({
      month, from: charged[0].date, to: charged.at(-1).date, absent_on: rules.applies_when === "both" ? [days[before].date, absent] : [absent], side: rules.applies_when === "both" ? "both" : found.side,
      days: waived ? 0 : round2(charged.length * rules.day_value), waived,
      note: `${why} on ${rules.applies_when === "both" ? `${short(days[before].date)} and ` : ""}${short(absent)}`,
      off_days: charged.map((d) => ({ date: d.date, kind: d.status, name: d.holiday_name ?? null, lop: waived ? 0 : rules.day_value })),
    });
  }
  return out;
}

/**
 * Add a month's sandwiches to the output of classifyDays. Offs that are unpaid already (nobody worked all month) are not
 * charged again. Offs of the month before belong to the total but have no row of their own.
 */
export function addToPay(rows, totals, sandwiches) {
  const byDate = new Map(rows.map((r) => [r.date, r]));
  let total = 0;
  const kept = sandwiches.map((s) => {
    let cost = 0;
    const offDays = s.off_days.map((o) => {
      const row = byDate.get(o.date);
      if (row?.lop > 0) return { ...o, lop: 0 };
      cost += o.lop;
      if (row && o.lop > 0) {
        row.lop = o.lop;
        row.sandwich = true;
        row.note = [row.note, `Sandwich day: ${s.note}`].filter(Boolean).join(" · ");
      }
      return o;
    });
    total += cost;
    return { ...s, days: round2(cost), off_days: offDays };
  }).filter((s) => s.waived || s.days > 0);
  totals.sandwich_days = round2(total);
  totals.day_lop += total;
  return kept;
}
