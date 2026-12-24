// Run: node --test "tests/*.test.mjs"
import test from "node:test";
import assert from "node:assert/strict";
import { POLICY_DEFAULTS, classifyDay, latePenalty } from "../services/policy/dayRule.js";

const P = { ...POLICY_DEFAULTS, lates_per_absent: 3, late_absent_days: 1 };
const run = (i, o, x = {}) => { const r = classifyDay(P, { checkIn: i, checkOut: o, ...x }); return r.status + (r.late ? "+late" : ""); };
const cases = (name, rows, x) => test(name, () => rows.forEach(([i, o, want]) => assert.equal(run(i, o, x), want, `${i} -> ${o}`)));

cases("no leave applied", [
  ["09:30", "18:30", "present"], ["09:45:59", "18:20", "present"], ["09:46", "18:30", "present+late"], ["10:30", "18:20", "present+late"],
  ["10:31", "18:30", "half_day"], ["09:30", "18:19", "half_day"], ["09:30", "14:00", "half_day"], ["09:50", "14:00", "half_day+late"],
  ["09:50", "17:00", "half_day+late"], ["09:30", "13:59", "half_day+late"], ["09:30", "13:45", "half_day+late"], ["09:30", "13:44", "absent"],
  ["10:45", "17:00", "half_day"], ["12:30", "17:00", "absent"], ["12:30", "18:20", "half_day"], ["14:16", "18:30", "half_day+late"], [null, null, "absent"],
]);
cases("morning half-day leave", [
  ["14:00", "18:30", "half_day"], ["14:15", "18:20", "half_day"], ["14:16", "18:30", "half_day+late"], ["13:50", "18:19", "absent"],
], { halfLeave: "session_1" });
cases("afternoon half-day leave", [
  ["09:30", "14:00", "half_day"], ["09:30", "13:50", "half_day+late"], ["09:30", "13:44", "absent"], ["09:50", "14:05", "half_day+late"],
], { halfLeave: "session_2" });
cases("day still running or punch-out missing", [
  ["09:30", null, "present"], ["09:50", null, "present+late"], ["10:45", "13:00", "half_day"],
], { open: true });
test("3 lates = 1 day, 6 = 2", () => assert.deepEqual([2, 3, 5, 6].map((n) => latePenalty(P, n)), [0, 1, 1, 2]));
