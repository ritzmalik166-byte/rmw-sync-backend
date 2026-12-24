// Run: node --test "tests/*.test.mjs"
import test from "node:test";
import assert from "node:assert/strict";
import { POLICY_DEFAULTS } from "../services/policy/dayRule.js";
import { cleanShift, companyDefault, judgeDay, resolveShift, rulesForShift, summarizeDays } from "../services/shift/shiftRules.js";

const shift = (start_time, end_time, days, x = {}) => ({ start_time, end_time, working_days: days.split(" "), late_after_min: 15, half_day_after_min: 60, early_out_min: 10, ...x });
const DIGITAL = shift("09:30", "18:30", "MON TUE WED THU FRI");
const CREATIVE = shift("09:30", "18:30", "TUE WED THU FRI SAT");
const ACCOUNTS = shift("10:00", "18:30", "MON TUE WED THU FRI");
const SIX_DAY = shift("09:30", "18:30", "MON TUE WED THU FRI SAT");
const now = { today: "2026-12-23", minutes: 15 * 60 };
// 2026-12-07 is a Monday, 12-12 a Saturday, 12-13 a Sunday
const judge = (s, date, i, o, x = {}) => {
  const day = { date, check_in: i ? `${date} ${i}:00` : null, check_out: o ? `${date} ${o}:00` : null, leave: null, holiday_name: null, duration_min: 0, ...x };
  return judgeDay(day, { shift: s, rules: rulesForShift(s), now, firstDay: "2026-01-01" });
};
const word = (d) => d.status + (d.is_late ? "+late" : "");

test("standard hours keep exactly the company limits", () => {
  assert.deepEqual(rulesForShift(DIGITAL), POLICY_DEFAULTS);
  assert.deepEqual(rulesForShift(companyDefault()), POLICY_DEFAULTS);
  assert.deepEqual(companyDefault().working_days, DIGITAL.working_days);
});
test("10:00 to 6:30 moves the late limits, not the leaving limit", () => {
  const r = rulesForShift(ACCOUNTS);
  assert.deepEqual([r.on_time_until, r.late_until, r.noon, r.full_day_out], ["10:15", "11:00", "12:15", "18:20"]);
});
test("weekly offs follow the shift", () => {
  const off = (s) => ["07", "08", "12", "13"].map((d) => word(judge(s, `2026-12-${d}`))).join(" ");
  assert.equal(off(DIGITAL), "absent absent weekly_off weekly_off");
  assert.equal(off(CREATIVE), "weekly_off absent absent weekly_off");
  assert.equal(off(SIX_DAY), "absent absent absent weekly_off");
});
test("the same punch is late in one shift and on time in another", () => {
  assert.equal(word(judge(DIGITAL, "2026-12-08", "10:05", "18:35")), "present+late");
  assert.equal(word(judge(ACCOUNTS, "2026-12-08", "10:05", "18:35")), "present");
  assert.equal(judge(ACCOUNTS, "2026-12-08", "10:20", "18:35").late_by_min, 20);
  assert.equal(word(judge(ACCOUNTS, "2026-12-08", "11:01", "18:35")), "half_day");
});
test("work on a weekly off counts as present and is marked", () => {
  const d = judge(CREATIVE, "2026-12-07", "09:30", "18:30");
  assert.deepEqual([d.status, d.worked_off, d.is_late], ["present", true, false]);
});
test("leave, holiday, missing punch-out, today and the future", () => {
  assert.equal(word(judge(DIGITAL, "2026-12-08", null, null, { leave: { days: 1, name: "Casual", session: null } })), "leave");
  assert.equal(word(judge(CREATIVE, "2026-12-07", null, null, { leave: { days: 1, name: "Casual", session: null } })), "weekly_off");
  assert.equal(word(judge(DIGITAL, "2026-12-08", "14:00", "18:30", { leave: { days: 0.5, name: "Casual", session: "session_1" } })), "half_day");
  assert.equal(word(judge(DIGITAL, "2026-12-08", null, null, { holiday_name: "X" })), "holiday");
  assert.equal(judge(DIGITAL, "2026-12-08", "09:30").missed_punch_out, true);
  assert.equal(word(judge(DIGITAL, "2026-12-23")), "pending");
  assert.equal(word(judge(DIGITAL, "2026-12-23", "09:30", "13:00")), "present");
  assert.equal(word(judge(DIGITAL, "2026-12-24")), "upcoming");
  assert.equal(word(judge(CREATIVE, "2026-12-28")), "weekly_off");
});
test("own shift, then department, then default; newest start date wins", () => {
  const department = [{ shift_id: 1, effective_from: "2026-12-01" }, { shift_id: 2, effective_from: "2026-12-15" }];
  const own = [{ shift_id: 3, effective_from: "2026-12-10" }, { shift_id: null, effective_from: "2026-12-20" }];
  const at = (d) => { const r = resolveShift(`2026-${d}`, { own, department }); return `${r.shift_id} ${r.source}`; };
  assert.deepEqual(["11-30", "12-01", "12-10", "12-19", "12-20"].map(at), ["null default", "1 department", "3 employee", "3 employee", "2 department"]);
});
test("totals leave out the future", () => {
  const days = [judge(CREATIVE, "2026-12-07", "09:30", "18:30"), judge(CREATIVE, "2026-12-08"), judge(CREATIVE, "2026-12-09", "09:50", "18:30"), judge(CREATIVE, "2026-12-24")];
  const s = summarizeDays(days, now.today);
  assert.deepEqual([s.present, s.absent, s.late, s.worked_off, s.working_days, s.attendance_rate], [2, 1, 1, 1, 2, 66.7]);
});
test("shifts that cannot work are refused", () => {
  const ok = { shift_name: " Digital  team ", start_time: "09:30", end_time: "18:30:00", working_days: ["FRI", "MON"] };
  assert.deepEqual([cleanShift(ok).shift_name, cleanShift(ok).end_time, cleanShift(ok).working_days], ["Digital team", "18:30", ["MON", "FRI"]]);
  for (const x of [{ shift_name: "" }, { start_time: "22:00", end_time: "06:00" }, { end_time: "11:00" }, { working_days: [] }, { late_after_min: 70 }, { early_out_min: -1 }, { start_time: "25:00" }])
    assert.throws(() => cleanShift({ ...ok, ...x }), { status: 400 });
});
