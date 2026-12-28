// Works on a real database, so only on a throwaway copy:
//   DB_NAME=<copy ending in _test> node --test --test-force-exit tests/activity.test.mjs
import test, { before } from "node:test";
import assert from "node:assert/strict";

const skip = !String(process.env.DB_NAME ?? "").endsWith("_test") && "needs a database whose name ends in _test";
const ORG = 1;
let conn, activity, owner, hr, on, off, oct, dec, blank;
const all = async (sql, ...p) => (await conn.query(sql, p))[0];
const refuses = (promise, status) => assert.rejects(promise, (e) => { assert.equal(e.status, status, e.message); return true; });
const has = (list, id) => list.some((p) => Number(p.user_id ?? p.id ?? p.employee_id) === id);
/** Calls a controller or middleware and answers { status, body, next }. */
const call = (fn, req) => new Promise((done, fail) => {
  const res = { code: 200, status(c) { this.code = c; return this; }, json(body) { done({ status: this.code, body }); return this; } };
  Promise.resolve(fn({ query: {}, body: {}, headers: {}, user: { user_id: hr, user_role_name: "hr" }, org_id: ORG, ...req }, res, () => done({ next: true }))).catch(fail);
});

before(async () => {
  if (skip) return;
  conn = (await import("../db/connect.js")).pool.promise();
  await (await import("../db/ensureAccessSchema.js")).ensureAccessSchema();
  activity = await import("../services/org/activity.js");
  [{ owner }] = await all("SELECT owner_id AS owner FROM apt_organizations WHERE id = ?", ORG);
  [{ hr }] = await all("SELECT ur.user_id AS hr FROM apt_user_roles ur JOIN apt_roles r ON r.id = ur.role_id WHERE r.role_name = 'hr' AND ur.org_id = ? LIMIT 1", ORG);
  const staff = await all(`SELECT om.user_id AS id, u.user_email AS email FROM apt_org_members om JOIN apt_users u ON u.id = om.user_id JOIN apt_user_roles ur ON ur.user_id = u.id AND ur.org_id = om.org_id
    JOIN apt_roles r ON r.id = ur.role_id WHERE om.org_id = ? AND om.is_active = 1 AND r.role_name = 'employee' ORDER BY om.user_id LIMIT 5`, ORG);
  [on, off, oct, dec, blank] = staff.map((s) => s.id);
  const email = Object.fromEntries(staff.map((s) => [s.id, s.email]));
  await all("DELETE FROM user_attendance_logs WHERE attendance_id IN (SELECT id FROM attendance WHERE user_id IN (?))", staff.map((s) => s.id));
  await all("DELETE FROM attendance WHERE user_id IN (?)", staff.map((s) => s.id));
  const punch = (id, day, at) => all("INSERT INTO attendance (org_id, user_id, user_email, attendance_date, check_in) VALUES (?, ?, ?, ?, ?)", ORG, id, email[id], day, at && `${day} ${at}`);
  await punch(on, "2026-11-01", "09:30:00");
  await punch(oct, "2026-10-31", "09:30:00");
  await punch(dec, "2026-12-10", "09:30:00");
  await punch(blank, "2026-11-12", null); // a day without a check-in, such as an absence
});

test("active means a punch on or after 1 November; the owner and admins always are", { skip }, async () => {
  const ids = await activity.workingIds(ORG);
  assert.deepEqual([on, off, oct, dec, blank, owner].map((id) => ids.has(id)), [true, false, false, true, false, true]);
  for (const id of [on, off, oct, dec, blank, owner]) assert.equal(await activity.isWorking(ORG, id), ids.has(id));
  assert.equal(await activity.isWorking(ORG, "x"), false);
  const [{ n }] = await all("SELECT COUNT(DISTINCT user_id) AS n FROM apt_org_members WHERE org_id = ? AND is_active = 1", ORG);
  console.log(`active ${ids.size} of ${n}`);
});

test("feature access: inactive people are not listed, cannot be changed, and can still open their own menu", { skip }, async () => {
  const access = await import("../services/access/featureAccess.js");
  const { people } = await access.loadAccess(ORG, hr);
  assert.equal(people.length, (await activity.workingIds(ORG)).size);
  assert.ok(has(people, on) && has(people, dec) && !has(people, off) && !has(people, oct));
  await refuses(access.changeAccess(ORG, owner, off, { "all-employees": "view" }), 403);
  assert.equal((await access.changeAccess(ORG, owner, on, { "all-employees": "view" })).services["all-employees"], "view");
  assert.equal((await access.loadMyAccess(ORG, off)).dashboard, "employee");
});

test("roles: inactive people are not listed or given anything, and a role they hold can still be deleted", { skip }, async () => {
  const p = await import("../services/org/positions.js");
  const { people } = await p.loadPositions(ORG, hr);
  assert.ok(has(people, on) && !has(people, off));
  const employee = (await p.loadPositions(ORG, hr)).roles.find((r) => r.name === "employee").id;
  const { id } = await p.create(ORG, hr, "role", { name: "test helper", user_ids: [on] });
  await refuses(p.assign(ORG, hr, { user_ids: [off], role_id: id }), 400);
  await all("UPDATE apt_user_roles SET role_id = ? WHERE user_id = ? AND org_id = ?", id, off, ORG);
  assert.equal((await p.loadPositions(ORG, hr)).roles.find((r) => r.id === id).hidden_holders, 1);
  await refuses(p.remove(ORG, hr, "role", id), 409);
  await p.remove(ORG, hr, "role", id, { move_to: employee });
  assert.deepEqual((await all("SELECT DISTINCT role_id AS r FROM apt_user_roles WHERE user_id IN (?) AND org_id = ?", [on, off], ORG)).map((x) => x.r), [employee]);
});

test("the older feature, dashboard and role addresses follow the same rule", { skip }, async () => {
  const features = await import("../controllers/organization.features.controller.js"), org = await import("../controllers/organization.controller.js"), boards = await import("../controllers/dashboard/dashboard.controller.js");
  const guard = (await import("../middlewares/working_employee_only.js")).default;
  const lists = [
    (await call(features.get_all_organization_members_with_accessible_features_and_roles_controller, { query: { org_id: ORG } })).body.users,
    (await call(org.get_all_employees_with_accessible_features_and_sub_features_info_controller, { user: { user_id: owner } })).body.data,
    (await call(boards.get_all_assigned_dashboards_to_employee, { user: { user_id: owner } })).body.data,
  ];
  for (const [i, list] of lists.entries()) {
    assert.ok(Array.isArray(list), `list ${i}`);
    assert.ok(!has(list, off) && !has(list, oct), `list ${i}`);
    if (i) assert.ok(has(list, on), `list ${i}`);
  }
  assert.equal((await call(guard("employee_id"), { body: { employee_id: off } })).status, 403);
  assert.equal((await call(guard("employee_id"), { body: {} })).status, 403);
  assert.equal((await call(guard("employee_id"), { body: { employee_id: on } })).next, true);
  assert.equal((await call(guard("user_id"), { org_id: undefined, body: { organization_id: ORG, user_id: off, employee_id: on } })).status, 403);
});

test("pickers offer active people only", { skip }, async () => {
  const { loadStructure } = await import("../services/org/structure.js"), { getSetup } = await import("../services/shift/shiftSetup.js"), { loadDesk, createTasks } = await import("../services/tasks/taskDesk.js");
  const { listPeople } = await import("../services/assets/register.js"), { peopleWithBalance } = await import("../services/leave/bulkAssign.js"), refs = await import("../controllers/employee.references.controller.js");
  const s = await loadStructure(ORG);
  const lists = { structure: s.people, shifts: (await getSetup(ORG)).people, tasks: (await loadDesk(ORG, hr)).people, assets: await listPeople(conn, ORG), leave: await peopleWithBalance(conn, ORG, 1),
    references: (await call(refs.get_all_management_employees_controller, { query: { org_id: ORG, page: 1, limit: 500 } })).body.data };
  for (const [name, list] of Object.entries(lists)) assert.ok(has(list, on) && has(list, dec) && !has(list, off) && !has(list, oct), name);
  assert.ok(s.memberships.every((m) => has(s.people, m.user_id)) && s.department_members.every((m) => has(s.people, m.user_id)));
  await refuses(createTasks(ORG, hr, { title: "Test task", employee_ids: [off], start_date: "2027-01-04", deadline: "2027-01-05" }), 400);
});

test("lists of employees keep everybody and say who is active", { skip }, async () => {
  const users = await import("../controllers/user.controller.js"), maps = await import("../controllers/map.users.controller.js"), { listEmployeesWithStructures } = await import("../services/payroll/payrollService.js"), { attendanceList } = await import("../services/shift/shiftReports.js");
  const lists = {
    employees: (await call(users.get_all_users_controller, { user: { user_id: owner, user_role_name: "admin" }, query: { organization_id: ORG, org_id: ORG }, feature_access: {} })).body.users,
    mapping: (await call(maps.getUsersForMapping, {})).body.data, payroll: await listEmployeesWithStructures(ORG), shifts: (await attendanceList(ORG, { year: 2026, month: 11 })).employees,
  };
  for (const [name, list] of Object.entries(lists)) {
    const flag = (id) => Boolean(Number((list.find((p) => Number(p.user_id ?? p.id) === id) ?? assert.fail(`${name} lost ${id}`)).working));
    assert.deepEqual([on, off, oct, dec].map(flag), [true, false, false, true], name);
  }
});
