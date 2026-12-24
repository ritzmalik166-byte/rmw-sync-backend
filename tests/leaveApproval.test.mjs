// Run: node --test "tests/*.test.mjs"
import test from "node:test";
import assert from "node:assert/strict";
import { applicantKind, leaveStatusOf, needsRemark, reviewerTurn } from "../services/leave/approvalRules.js";

const RM = 1, HR = 2, ADMIN = 3, HR2 = 4, WHO = 9;
const ROLES = { [RM]: ["employee"], [HR]: ["hr"], [HR2]: ["hr"], [ADMIN]: ["admin"], [WHO]: ["employee"] };
const row = (reviewer_id, approval_role, query_status = "pending") => ({ reviewer_id, approval_role, query_status });
const rm = (s) => row(RM, "reporting_manager", s), hr = (s) => row(HR, "hr", s), admin = (s) => row(ADMIN, "admin", s);
const turn = (viewerId, kind, reviews) => reviewerTurn({ viewerId, viewerRoles: ROLES[viewerId], applicantId: WHO, kind, reviews });

test("employee leave: HR is final, the manager counts when HR is silent", () => {
  assert.equal(leaveStatusOf([rm(), hr()]), "pending");
  assert.equal(leaveStatusOf([rm("approved"), hr()]), "approved");
  assert.equal(leaveStatusOf([rm("rejected"), hr()]), "rejected");
  assert.equal(leaveStatusOf([rm("rejected"), hr("approved")]), "approved");
  assert.equal(leaveStatusOf([rm("approved"), hr("rejected")]), "rejected");
});
test("once HR has decided the manager cannot act", () => assert.equal(turn(RM, "employee", [rm(), hr("approved")]), null));
test("HR can approve after a manager rejected, with a remark", () => {
  const t = turn(HR, "employee", [rm("rejected"), hr()]);
  assert.equal(t.overrides, "rejected");
  assert.equal(needsRemark(t, "approved"), true);
});
test("HR can step in on a leave sent only to the manager; admin cannot", () => {
  assert.equal(turn(HR, "employee", [rm("rejected")]).role, "hr");
  assert.equal(turn(ADMIN, "employee", [rm()]), null);

});
test("three options for manager and HR, two for admin", () => {
  assert.deepEqual(turn(RM, "employee", [rm(), hr()]).actions, ["approved", "rejected", "forwarded"]);
  assert.equal(turn(RM, "employee", [rm(), hr()]).forward_to, "hr");
  assert.equal(turn(HR, "employee", [hr()]).forward_to, "admin");
  assert.deepEqual(turn(ADMIN, "manager", [hr(), admin()]).actions, ["approved", "rejected"]);
});
test("forwarding leaves it pending and hands it over", () => {
  const list = [rm("forwarded"), hr()];
  assert.equal(leaveStatusOf(list), "pending");
  assert.equal(turn(RM, "employee", list), null);
  assert.equal(turn(HR, "employee", list).role, "hr");
  assert.equal(turn(ADMIN, "employee", [hr("forwarded"), admin()]).role, "admin");
});
test("manager leave: admin is final, HR counts when admin is silent", () => {
  assert.equal(leaveStatusOf([hr("approved"), admin()]), "approved");
  assert.equal(leaveStatusOf([hr("approved"), admin("rejected")]), "rejected");
  assert.equal(turn(HR, "manager", [hr(), admin("rejected")]), null);
  assert.equal(turn(ADMIN, "manager", [hr("rejected"), admin()]).overrides, "rejected");
});
test("HR leave: the HR department's manager decides or forwards to admin", () => {
  const t = turn(RM, "hr", [rm()]);
  assert.equal(t.role, "reporting_manager");
  assert.equal(t.forward_to, "admin");
  assert.equal(leaveStatusOf([rm("approved")]), "approved");
  assert.equal(turn(HR2, "hr", [rm()]), null);
  assert.equal(turn(ADMIN, "hr", [rm()]).role, "admin");
});
test("HR manager leave: only admin, never yourself or another HR", () => {
  assert.equal(turn(HR2, "hr_manager", [admin()]), null);
  assert.equal(turn(ADMIN, "hr_manager", [admin()]).role, "admin");
  assert.equal(reviewerTurn({ viewerId: HR, viewerRoles: ["hr"], applicantId: HR, kind: "employee", reviews: [hr()] }), null);
});
test("one HR's decision settles it for the others", () => assert.equal(turn(HR2, "employee", [hr("approved"), row(HR2, "hr")]), null));
test("applicant kind", () => assert.deepEqual(
  [applicantKind(["employee"], false), applicantKind(["employee"], true), applicantKind(["manager"], false), applicantKind(["HR"], true), applicantKind(["admin"], true),
    applicantKind(["hr"], true, true), applicantKind(["manager"], true, true), applicantKind(["admin"], true, true)],
  ["employee", "manager", "manager", "hr", "admin", "hr_manager", "hr_manager", "admin"]));
