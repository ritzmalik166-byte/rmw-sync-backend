// Works on a real database, so only on a throwaway copy:
//   DB_NAME=<copy ending in _test> node --test --test-force-exit tests/orgStructure.test.mjs
import test, { before } from "node:test";
import assert from "node:assert/strict";

const skip = !String(process.env.DB_NAME ?? "").endsWith("_test") && "needs a database whose name ends in _test";
const ORG = 1;
let s, leave, assets, pool, conn, owner, hr, staff;
const refuses = (promise, status) => assert.rejects(promise, (e) => { assert.equal(e.status, status, e.message); return true; });
const all = async (sql, ...p) => (await conn.query(sql, p))[0];
const departmentOf = async (id) => (await all("SELECT department_id FROM org_department_members WHERE user_id = ?", id))[0]?.department_id ?? null;
const teamsOf = async (id) => (await all("SELECT tm.team_id FROM team_members tm JOIN org_teams t ON t.id = tm.team_id WHERE tm.user_id = ? AND tm.leave_date IS NULL AND t.department_id IS NOT NULL", id)).map((r) => r.team_id);
const reportsTo = async (id) => (await leave.getReviewerOptions(conn, id, ORG)).filter((m) => m.approval_role === "reporting_manager").map((m) => m.reviewer_id);

before(async () => {
  if (skip) return;
  ({ pool } = await import("../db/connect.js"));
  conn = pool.promise();
  await (await import("../db/ensureOrgStructureSchema.js")).ensureOrgStructureSchema();
  s = await import("../services/org/structure.js");
  leave = await import("../services/leave/leavePeople.js");
  assets = await import("../helper/asset_access.js");
  await all("UPDATE org_teams SET department_id = NULL");
  await all("DELETE FROM org_departments");
  await all("DELETE FROM org_teams WHERE id > 1");
  await all("DELETE FROM apt_user_activity_logs");
  await all("DELETE FROM portal_notifications");
  [{ owner }] = await all("SELECT owner_id AS owner FROM apt_organizations WHERE id = ?", ORG);
  [{ hr }] = await all("SELECT ur.user_id AS hr FROM apt_user_roles ur JOIN apt_roles r ON r.id = ur.role_id WHERE r.role_name = 'hr' AND ur.org_id = ? LIMIT 1", ORG);
  staff = (await all("SELECT user_id AS id FROM apt_org_members WHERE org_id = ? AND is_active = 1 AND user_id NOT IN (?, ?) AND user_id NOT IN (SELECT user_id FROM team_members) ORDER BY user_id LIMIT 12", ORG, owner, hr)).map((r) => r.id);
});

test("departments, managers, teams and leads", { skip }, async (t) => {
  const [boss, a, b, c, d, boss2, outsider] = staff;
  let creative, digital, design, video;

  await t.test("HR creates departments and chooses managers", async () => {
    creative = (await s.createDepartment(ORG, hr, { name: "Creative", manager_id: boss, member_ids: [a, b, c] })).id;
    digital = (await s.createDepartment(ORG, hr, { name: "Digital" })).id;
    await refuses(s.createDepartment(ORG, hr, { name: " creative " }), 409);
    await refuses(s.createDepartment(ORG, hr, { name: " " }), 400);
    assert.equal(await departmentOf(boss), creative);
  });
  await t.test("the manager is the reporting manager of the whole department", async () => {
    assert.deepEqual(await reportsTo(a), [boss]);
    assert.deepEqual(await reportsTo(boss), []);
    assert.equal(await leave.getApplicantKind(conn, boss, ORG), "manager");
    assert.equal(await leave.getApplicantKind(conn, a, ORG), "employee");
    assert.equal(await assets.canManageAssetsOf(ORG, boss, [a]), true);
    assert.equal(await assets.canManageAssetsOf(ORG, a, [b]), false);
  });
  await t.test("ordinary employees cannot change anything", async () => {
    await refuses(s.createDepartment(ORG, a, { name: "Mine" }), 403);
    await refuses(s.createTeam(ORG, a, { department_id: creative, name: "Mine" }), 403);
    await refuses(s.loadActivity(ORG, a), 403);
  });
  await t.test("the manager arranges teams and leads, only in the own department", async () => {
    design = (await s.createTeam(ORG, boss, { department_id: creative, name: "Graphic Designers", lead_id: a, member_ids: [b] })).id;
    video = (await s.createTeam(ORG, boss, { department_id: creative, name: "Video Editors", member_ids: [c] })).id;
    await refuses(s.createTeam(ORG, boss, { department_id: digital, name: "SEO" }), 403);
    await refuses(s.addToTeam(ORG, boss, video, [d]), 403); // not in the department
    await refuses(s.addToDepartment(ORG, boss, creative, [d]), 403);
    await refuses(s.updateDepartment(ORG, boss, creative, { manager_id: a }), 403);
    await refuses(s.addToTeam(ORG, boss, video, [boss]), 409);
    assert.deepEqual(await reportsTo(b), [boss]); // the lead does not replace the manager
    assert.equal(await leave.getApplicantKind(conn, a, ORG), "employee"); // a lead's leave also goes to the manager
    assert.equal(await assets.canManageAssetsOf(ORG, a, [b]), true); // but the lead still looks after the team
  });
  await t.test("one team per person, and moving a lead leaves the old team without one", async () => {
    await s.addToTeam(ORG, boss, video, [a]);
    assert.deepEqual(await teamsOf(a), [video]);
    assert.equal((await all("SELECT admin_id FROM org_teams WHERE id = ?", design))[0].admin_id, null);
    await s.updateTeam(ORG, boss, design, { lead_id: a }); // back again: the old membership row is reused
    assert.deepEqual(await teamsOf(a), [design]);
    assert.equal((await all("SELECT total_number_of_members AS n FROM org_teams WHERE id = ?", design))[0].n, 2);
  });
  await t.test("moving to another department leaves the old teams", async () => {
    await s.addToDepartment(ORG, hr, digital, [b]);
    assert.deepEqual([await departmentOf(b), await teamsOf(b)], [digital, []]);
    await refuses(s.addToDepartment(ORG, hr, digital, [boss]), 409); // still manages Creative
    await refuses(s.removeFromDepartment(ORG, hr, creative, boss), 409);
  });
  await t.test("changing the manager", async () => {
    await s.updateDepartment(ORG, hr, creative, { manager_id: boss2 });
    assert.deepEqual(await reportsTo(a), [boss2]);
    assert.deepEqual(await reportsTo(boss), [boss2]);
    await refuses(s.createTeam(ORG, boss, { department_id: creative, name: "Again" }), 403);
    await s.updateDepartment(ORG, hr, digital, { manager_id: boss2 }); // may run two departments
    assert.equal(await departmentOf(boss2), creative);
    assert.deepEqual(await reportsTo(b), [boss2]);
  });
  await t.test("a manager can create a department and becomes its manager", async () => {
    await refuses(s.createDepartment(ORG, boss2, { name: "Accounts", manager_id: a }), 403);
    const { id } = await s.createDepartment(ORG, boss2, { name: "Accounts" });
    assert.equal((await all("SELECT manager_id FROM org_departments WHERE id = ?", id))[0].manager_id, boss2);
    await s.deleteDepartment(ORG, hr, id);
  });
  await t.test("an old team moves into a department with its people", async () => {
    // a team from before departments existed: people in it, no department
    const { insertId: old } = await all("INSERT INTO org_teams (org_id, created_by, team_name, total_number_of_members) VALUES (?, ?, 'Old team', 3)", ORG, hr);
    await all(`INSERT INTO team_members (user_id, team_id, org_id, joined_date, added_by_id, added_by_name)
      SELECT om.user_id, ?, om.org_id, NOW(), ?, 'test' FROM apt_org_members om WHERE om.org_id = ? AND om.is_active = 1
        AND NOT EXISTS (SELECT 1 FROM org_department_members d WHERE d.user_id = om.user_id) ORDER BY om.user_id DESC LIMIT 3`, old, hr, ORG);
    const before = (await all("SELECT user_id FROM team_members WHERE team_id = ? AND leave_date IS NULL", old)).length;
    await s.updateTeam(ORG, hr, old, { department_id: digital });
    assert.equal((await all("SELECT COUNT(*) AS n FROM org_department_members WHERE department_id = ?", digital))[0].n, before + 1);
    await refuses(s.deleteDepartment(ORG, hr, digital), 409);
    await refuses(s.updateTeam(ORG, boss2, old, { department_id: creative }), 403);
  });
  await t.test("deleting a team keeps its people in the department and frees the name", async () => {
    await s.deleteTeam(ORG, boss2, design);
    assert.deepEqual([await departmentOf(a), await teamsOf(a)], [creative, []]);
    assert.ok(!(await s.loadStructure(ORG)).teams.some((x) => x.id === design));
    await s.createTeam(ORG, boss2, { department_id: creative, name: "Graphic Designers" });
  });
  await t.test("a failed change leaves nothing behind", async () => {
    const count = async () => (await all("SELECT (SELECT COUNT(*) FROM org_departments) AS d, (SELECT COUNT(*) FROM apt_user_activity_logs) AS l"))[0];
    const before = await count();
    await refuses(s.createDepartment(ORG, hr, { name: "Half", member_ids: [boss2, outsider] }), 409);
    assert.deepEqual(await count(), before);
  });
  await t.test("everything is logged, and the admin and the person hear about it", async () => {
    const log = await s.loadActivity(ORG, owner);
    assert.ok(log.items.length > 10);
    assert.ok(log.people.some((p) => p.user_id === boss) && log.people.some((p) => p.user_id === hr));
    assert.ok(log.items.every((i) => i.user_name && i.text));
    const notes = await all("SELECT user_id, title, body FROM portal_notifications");
    assert.equal(notes.filter((n) => n.user_id === owner && /changed the company structure$/.test(n.title)).length > 10, true);
    assert.ok(notes.some((n) => n.user_id === boss && n.title === "You now manage Creative"));
    const mine = await s.loadActivity(ORG, boss2);
    assert.ok(mine.items.length > 0 && mine.items.length < log.items.length + 1);
    assert.deepEqual((await s.loadActivity(ORG, owner, { by: boss })).items.map((i) => i.user_id).filter((u) => u !== boss), []);
  });
  await t.test("many changes at the same moment do not clash", async () => {
    const team = (await s.createTeam(ORG, boss2, { department_id: creative, name: "Busy" })).id;
    await Promise.all([team, video, team, video, team].map((id) => s.addToTeam(ORG, boss2, id, [c])));
    assert.equal((await teamsOf(c)).length, 1);
  });
});
