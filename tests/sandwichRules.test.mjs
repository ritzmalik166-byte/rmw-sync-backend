// The sandwich rules without a database:  node --test tests/sandwichRules.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { RULE_DEFAULTS, addDays, addToPay, cleanRules, findSandwiches, isProtected, rulesOn } from "../services/policy/sandwichRules.js";

const TODAY = "2027-06-30";
/** Every day of a range: Saturday and Sunday off, present on the others, unless `change` says something else. */
function month(from, to, change = {}) {
  const out = [];
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const dow = new Date(`${d}T00:00:00`).getDay(), off = dow === 0 || dow === 6;
    const day = { date: d, status: off ? "weekly_off" : "present", check_in: off ? null : `${d} 09:30:00`, policy: true };
    out.push({ ...day, ...(change[d] ? { ...change[d] } : {}) });
  }
  return out;
}
const ABSENT = { status: "absent", check_in: null }, LEAVE = { status: "leave", check_in: null }, HALF = { status: "half_day" };
const HOLIDAY = { status: "holiday", check_in: null, holiday_name: "Festival" };
const rules = (r = {}) => ({ ...cleanRules({ ...RULE_DEFAULTS, ...r }), effective_from: r.from ?? "2026-01-01" });
const find = (days, r = {}, more = {}) => findSandwiches(days, { userId: 7, versions: Array.isArray(r) ? r : [rules(r)], joinDate: "2025-01-01", today: TODAY, ...more });
// March 2027: Monday 8, Friday 12, Saturday 13, Sunday 14, Monday 15
const march = (change) => month("2027-02-01", "2027-04-14", change);
const leave = (applied, approved, start = "2027-03-15", half = false) => new Map([[start, [{ applied, approved, start, half }]]]);

test("absent on Monday after Saturday and Sunday off: 2 sandwich days, 3 days lost in all", () => {
  const [s, ...rest] = find(march({ "2027-03-15": ABSENT }));
  assert.equal(rest.length, 0);
  assert.deepEqual([s.month, s.from, s.to, s.absent_on, s.days], ["2027-03", "2027-03-13", "2027-03-14", ["2027-03-15"], 2]);
  const rows = march({ "2027-03-15": ABSENT }).filter((d) => d.date.startsWith("2027-03")).map((d) => ({ date: d.date, lop: d.status === "absent" ? 1 : 0, note: null }));
  const totals = { day_lop: 1 };
  addToPay(rows, totals, [s]);
  assert.equal(totals.day_lop, 3);
  assert.equal(totals.sandwich_days, 2);
  assert.deepEqual(rows.filter((r) => r.sandwich).map((r) => r.date), ["2027-03-13", "2027-03-14"]);
});

test("a holiday on Friday makes it 4 days for the person without approval, and nothing for the one with it", () => {
  const without = find(march({ "2027-03-12": HOLIDAY, "2027-03-15": ABSENT }));
  assert.equal(without[0].days + 1, 4);
  const day = march({ "2027-03-12": HOLIDAY, "2027-03-15": LEAVE });
  assert.equal(find(day, {}, { leavesOn: leave("2027-03-08", "2027-03-10") }).length, 0);
});

test("leave asked for on the day, or approved afterwards, does not protect", () => {
  const day = march({ "2027-03-15": LEAVE });
  assert.equal(find(day, {}, { leavesOn: leave("2027-03-15", "2027-03-15") })[0].days, 2);
  assert.equal(find(day, {}, { leavesOn: leave("2027-03-10", "2027-03-16") })[0].days, 2);
  assert.equal(find(day, { leave_rule: "applied_before" }, { leavesOn: leave("2027-03-10", "2027-03-16") }).length, 0);
  assert.equal(find(day, { leave_rule: "approved" }, { leavesOn: leave("2027-03-15", "2027-03-16") }).length, 0);
  assert.equal(find(day, { leave_rule: "none" }, { leavesOn: leave("2027-03-01", "2027-03-02") })[0].days, 2);
});

test("days of notice", () => {
  const r = rules({ notice_days: 3 });
  assert.equal(isProtected(r, "2027-03-15", [{ applied: "2027-03-12", approved: "2027-03-13", start: "2027-03-15" }]), true);
  assert.equal(isProtected(r, "2027-03-15", [{ applied: "2027-03-13", approved: "2027-03-13", start: "2027-03-15" }]), false);
  assert.equal(isProtected(rules({ notice_days: 0, leave_rule: "applied_before" }), "2027-03-15", [{ applied: "2027-03-15", approved: null, start: "2027-03-15" }]), true);
});

test("which side counts", () => {
  const friday = march({ "2027-03-12": ABSENT }), monday = march({ "2027-03-15": ABSENT }), both = march({ "2027-03-12": ABSENT, "2027-03-15": ABSENT });
  const n = (days, applies_when) => find(days, { applies_when }).reduce((a, s) => a + s.days, 0);
  assert.deepEqual(["after", "before", "either", "both"].map((w) => n(friday, w)), [0, 2, 2, 0]);
  assert.deepEqual(["after", "before", "either", "both"].map((w) => n(monday, w)), [2, 0, 2, 0]);
  assert.deepEqual(["after", "before", "either", "both"].map((w) => n(both, w)), [2, 2, 2, 2]); // never twice
});

test("weekly offs or holidays only, limits, value, free ones and people left out", () => {
  const day = march({ "2027-03-12": HOLIDAY, "2027-03-15": ABSENT, "2027-03-22": ABSENT });
  const n = (r) => find(day, r).map((s) => s.days);
  assert.deepEqual(n({}), [3, 2]);
  assert.deepEqual(n({ count_holidays: 0 }), [2, 2]);
  assert.deepEqual(n({ count_weekly_offs: 0 }), [1]);
  assert.deepEqual(n({ min_off_days: 3 }), [3]);
  assert.deepEqual(n({ max_days: 1 }), [1, 1]);
  assert.equal(find(day, { max_days: 1 })[0].from, "2027-03-14"); // the day next to the absence
  assert.deepEqual(n({ day_value: 0.5 }), [1.5, 1]);
  assert.deepEqual(n({ free_per_month: 1 }), [0, 2]);
  assert.equal(find(day, { free_per_month: 1 })[0].waived, true);
  assert.deepEqual(n({ exempt_user_ids: [7] }), []);
  assert.deepEqual(n({ enabled: 0 }), []);
});

test("someone who came in is not absent; a half day counts only when the rules say so", () => {
  assert.equal(find(march({ "2027-03-15": { status: "absent" } })).length, 0); // punched in, left early
  assert.equal(find(march({ "2027-03-15": HALF })).length, 0);
  assert.equal(find(march({ "2027-03-15": HALF }), { half_day_counts: 1 })[0].days, 2);
  // worked on Sunday: Monday no longer touches the Saturday, and the Sunday is a day of work
  assert.equal(find(march({ "2027-03-14": { check_in: "2027-03-14 10:00:00" }, "2027-03-15": ABSENT })).length, 0);
});

test("a half-day leave does not protect a day that was missed completely", () => {
  const day = march({ "2027-03-15": ABSENT });
  assert.equal(find(day, {}, { leavesOn: leave("2027-03-01", "2027-03-02", "2027-03-15", true) })[0].days, 2);
});

test("a break at the edge of a month belongs to the month of the absence, once", () => {
  // Saturday 29 and Sunday 30 May 2027, absent on Monday 31 May; Saturday 31 July is not reached here
  const may = find(month("2027-04-01", "2027-06-14", { "2027-05-31": ABSENT }));
  assert.deepEqual(may.map((s) => [s.month, s.days]), [["2027-05", 2]]);
  // Saturday 31 October and Sunday 1 November 2026, absent on Monday 2 November
  const nov = find(month("2026-10-01", "2026-11-14", { "2026-11-02": ABSENT }));
  assert.deepEqual(nov.map((s) => [s.month, s.from, s.days]), [["2026-11", "2026-10-31", 2]]);
  const rows = [{ date: "2026-11-01", lop: 0 }, { date: "2026-11-02", lop: 1 }], totals = { day_lop: 1 };
  addToPay(rows, totals, nov);
  assert.deepEqual([totals.day_lop, totals.sandwich_days], [3, 2]); // the Saturday counts too, although it has no row here
});

test("not known yet: today without a punch, and days to come", () => {
  const day = march({ "2027-03-15": ABSENT });
  assert.equal(find(day, {}, { today: "2027-03-15" }).length, 0);
  assert.equal(find(day, {}, { today: "2027-03-14" }).length, 0);
  assert.equal(find(day, {}, { today: "2027-03-16" }).length, 1);
});

test("nobody is charged before joining, or in a month without any attendance", () => {
  assert.equal(find(march({ "2027-03-15": ABSENT }), {}, { joinDate: "2027-03-16" }).length, 0);
  const gone = month("2027-03-01", "2027-04-14").map((d) => (d.status === "present" ? { ...d, ...ABSENT } : d));
  assert.equal(find(gone).reduce((n, s) => n + s.days, 0), 0);
  // left in October: the last Saturday of October is not charged to the empty November
  const left = month("2026-10-01", "2026-12-14").map((d) => (d.status === "present" && d.date > "2026-10-30" ? { ...d, ...ABSENT } : d));
  assert.equal(find(left).length, 0);
});

test("each day follows the rules that were in force on it", () => {
  const versions = [rules({ from: "2027-01-01", enabled: 0 }), rules({ from: "2027-03-20" })];
  assert.equal(rulesOn(versions, "2027-03-19").enabled, 0);
  assert.equal(rulesOn(versions, "2026-12-31"), null);
  const got = find(march({ "2027-03-15": ABSENT, "2027-03-22": ABSENT }), versions);
  assert.deepEqual(got.map((s) => s.absent_on[0]), ["2027-03-22"]);
});

test("offs that are unpaid already are not charged twice", () => {
  const [s] = find(march({ "2027-03-15": ABSENT }));
  const totals = { day_lop: 3 };
  const kept = addToPay([{ date: "2027-03-13", lop: 1 }, { date: "2027-03-14", lop: 1 }], totals, [s]);
  assert.deepEqual([totals.day_lop, totals.sandwich_days, kept.length], [3, 0, 0]);
});

test("rules that make no sense are refused", () => {
  const no = (r) => assert.throws(() => cleanRules({ ...RULE_DEFAULTS, ...r }), (e) => e.status === 400);
  for (const r of [{ policy_name: "" }, { applies_when: "x" }, { leave_rule: "x" }, { count_weekly_offs: 0, count_holidays: 0 }, { notice_days: -1 }, { notice_days: "" }, { notice_days: 1.5 },
    { min_off_days: 0 }, { max_days: 40 }, { day_value: 3 }, { free_per_month: "a" }, { exempt_user_ids: "all" }, { exempt_user_ids: [0] }]) no(r);
  assert.deepEqual(cleanRules({ exempt_user_ids: ["5", 5] }).exempt_user_ids, [5]);
});
