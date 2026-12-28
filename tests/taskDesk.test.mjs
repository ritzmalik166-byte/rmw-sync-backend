// The score can be checked anywhere. The rest works on a real database, so only on a throwaway copy:
//   DB_NAME=<copy ending in _test> node --test --test-force-exit tests/taskDesk.test.mjs
import test, { before } from "node:test";
import assert from "node:assert/strict";
import { measure } from "../services/tasks/performance.js";

const skip = !String(process.env.DB_NAME ?? "").endsWith("_test") && "needs a database whose name ends in _test";
const ORG = 1;
let desk, old, conn, owner, hr, boss, boss2, a, b, outsider;
const all = async (sql, ...p) => (await conn.query(sql, p))[0];
const refuses = (promise, status) => assert.rejects(promise, (e) => { assert.equal(e.status, status, e.message); return true; });
const day = (offset) => { const d = new Date(); d.setDate(d.getDate() + offset); return d.toLocaleDateString("en-CA"); };
const draft = (more = {}) => ({ title: "Monthly report", employee_ids: [a], priority: "high", start_date: day(0), deadline: day(3), deadline_time: "18:00", ...more });
const setStatus = async (user_id, task_id, task_status) => {
  const res = { status(c) { this.code = c; return this; }, json(v) { this.body = v; return this; } };
  await old.update_task_status({ user: { user_id }, org_id: ORG, body: { task_id, task_status } }, res);
  return res;
};

test("the score only looks at settled tasks", () => {
  const now = new Date("2026-06-10T12:00:00"), due = "2026-06-09T18:00:00", later = "2026-06-20T18:00:00";
  const t = (task_status, task_deadline, employee_completed_at = null, sent_back = 0, complete_status = "pending") => ({ task_status, task_deadline, employee_completed_at, sent_back, complete_status });
  assert.equal(measure([], now).score, null);
  assert.equal(measure([t("pending", later)], now).score, null);
  assert.equal(measure([t("completed", due, "2026-06-08T10:00:00", 0, "approved"), t("pending", later)], now).score, 100);
  assert.equal(measure([t("completed", due, "2026-06-10T10:00:00")], now).score, 70);
  assert.equal(measure([t("completed", due, "2026-06-08T10:00:00", 1)], now).score, 80);
  assert.equal(measure([t("pending", due)], now).score, 0);
  const m = measure([t("completed", due, "2026-06-08T10:00:00"), t("delay", due)], now);
  assert.deepEqual([m.score, m.on_time_rate, m.overdue, m.review], [50, 50, 1, 1]);
});

before(async () => {
  if (skip) return;
  const { pool } = await import("../db/connect.js");
  conn = pool.promise();
  await (await import("../db/ensureOrgStructureSchema.js")).ensureOrgStructureSchema();
  const { ensureTaskSchema } = await import("../db/ensureTaskSchema.js");
  await ensureTaskSchema();
  await ensureTaskSchema(); // safe to repeat
  desk = await import("../services/tasks/taskDesk.js");
  old = await import("../controllers/tasks/task.management.controller.js");
  await all("DELETE FROM employee_tasks");
  await all("DELETE FROM employee_task_events");
  await all("DELETE FROM portal_notifications WHERE type LIKE 'task%'");
  [{ owner }] = await all("SELECT owner_id AS owner FROM apt_organizations WHERE id = ?", ORG);
  [{ hr }] = await all("SELECT ur.user_id AS hr FROM apt_user_roles ur JOIN apt_roles r ON r.id = ur.role_id WHERE r.role_name = 'hr' LIMIT 1");
  // two departments of its own, so it does not matter what other tests left behind
  [boss, a, b, boss2, outsider] = (await all(
    `SELECT om.user_id AS id FROM apt_org_members om WHERE om.org_id = ? AND om.is_active = 1 AND om.user_id NOT IN (?, ?)
       AND NOT EXISTS (SELECT 1 FROM apt_user_roles ur JOIN apt_roles r ON r.id = ur.role_id WHERE ur.user_id = om.user_id AND r.role_name IN ('admin', 'hr'))
     ORDER BY om.user_id LIMIT 5`, ORG, owner, hr)).map((r) => r.id);
  const five = [boss, a, b, boss2, outsider];
  // only people who punched in since 1 November count as active
  await all(`INSERT IGNORE INTO attendance (org_id, user_id, user_email, attendance_date, check_in) SELECT ?, id, user_email, '2026-11-02', '2026-11-02 09:30:00' FROM apt_users WHERE id IN (?)`, ORG, [hr, ...five]);
  await all("DELETE FROM org_departments WHERE department_name LIKE 'Task test %'");
  await all("UPDATE org_departments SET manager_id = NULL WHERE manager_id IN (?)", five);
  await all("UPDATE org_teams SET admin_id = ? WHERE admin_id IN (?)", owner, five);
  await all("DELETE FROM team_members WHERE user_id IN (?)", five);
  await all("DELETE FROM org_department_members WHERE user_id IN (?)", five);
  for (const [name, manager, people] of [["Task test 1", boss, [boss, a, b]], ["Task test 2", boss2, [boss2, outsider]]]) {
    const { insertId } = await all("INSERT INTO org_departments (org_id, department_name, manager_id) VALUES (?, ?, ?)", ORG, name, manager);
    for (const p of people) await all("INSERT INTO org_department_members (org_id, department_id, user_id) VALUES (?, ?, ?)", ORG, insertId, p);
  }
  // only the first manager has the Tasks feature
  await all("DELETE FROM org_employee_sub_features_access WHERE employee_id IN (?)", five);
  await all("DELETE FROM org_employee_feature_access WHERE employee_id IN (?)", five);
  const subs = await all("SELECT id, parent_feature_id AS feature FROM apt_sub_features WHERE sub_feature_path IN ('manage-employees-tasks', 'assign-task-to-employees')");
  await all("INSERT INTO org_employee_feature_access (employee_id, org_id, feature_id, access_permission) VALUES (?, ?, ?, 1)", boss, ORG, subs[0].feature);
  for (const s of subs) await all("INSERT INTO org_employee_sub_features_access (employee_id, org_id, feature_id, sub_feature_id, access_permission, feature_access) VALUES (?, ?, ?, ?, 1, 'create-read-update-delete')", boss, ORG, s.feature, s.id);
});

test("HR and managers run the tasks of their people", { skip }, async (t) => {
  let id, hrTask;
  await t.test("a manager assigns to several people, only in the own department", async () => {
    const made = await desk.createTasks(ORG, boss, draft({ employee_ids: [a, b] }));
    assert.equal(made.task_ids.length, 2);
    [id] = made.task_ids;
    await refuses(desk.createTasks(ORG, boss, draft({ employee_ids: [outsider] })), 403);
    await refuses(desk.createTasks(ORG, boss, draft({ employee_ids: [a, outsider] })), 403);
    assert.equal((await all("SELECT COUNT(*) AS n FROM employee_tasks"))[0].n, 2);
  });
  await t.test("wrong input is refused", async () => {
    await refuses(desk.createTasks(ORG, boss, draft({ title: " " })), 400);
    await refuses(desk.createTasks(ORG, boss, draft({ employee_ids: [] })), 400);
    await refuses(desk.createTasks(ORG, boss, draft({ deadline: day(-1) })), 400);
    await refuses(desk.createTasks(ORG, boss, draft({ deadline: "2026-02-31" })), 400);
    await refuses(desk.createTasks(ORG, boss, draft({ priority: "urgent" })), 400);
    await refuses(desk.loadHistory(ORG, boss, { from: day(1), to: day(0) }), 400);
  });
  await t.test("HR assigns to anyone and the department manager reviews", async () => {
    [hrTask] = (await desk.createTasks(ORG, hr, draft({ employee_ids: [outsider], title: "From HR" }))).task_ids;
    assert.equal((await all("SELECT reporting_manager AS m FROM employee_tasks WHERE id = ?", hrTask))[0].m, boss2);
  });
  await t.test("everyone sees only their own departments", async () => {
    const mine = await desk.loadDesk(ORG, boss), everything = await desk.loadDesk(ORG, hr);
    assert.equal(mine.tasks.length, 2);
    assert.ok(mine.org_name);
    assert.equal(mine.departments.length, 1);
    assert.ok(!mine.people.some((p) => p.user_id === outsider));
    assert.equal(everything.tasks.length, 3);
    await refuses(desk.loadTask(ORG, boss, hrTask), 404);
    await refuses(desk.updateTask(ORG, boss, hrTask, { title: "x" }), 404);
    await refuses(desk.deleteTask(ORG, boss, hrTask), 404);
    assert.equal((await desk.loadTask(ORG, hr, id)).task.task_id, id);
    assert.equal((await desk.loadHistory(ORG, boss, { from: day(0), to: day(0) })).items.length, 2);
    assert.equal((await desk.loadPerformance(ORG, boss, { from: day(0), to: day(9) })).tasks.length, 2);
  });
  await t.test("a manager without the feature may look but not assign", async () => {
    await refuses(desk.updateTask(ORG, boss2, hrTask, { title: "x" }), 403);
    assert.equal((await desk.loadDesk(ORG, boss2)).me.can_assign, false);
  });
  await t.test("the older lists are limited to the department too", async () => {
    const res = { status(c) { this.code = c; return this; }, json(v) { this.body = v; return this; } };
    await old.get_all_employees_task_with_filter_queries({ user: { user_id: boss }, org_id: ORG, query: {} }, res);
    assert.equal(res.code, 200);
    assert.equal(res.body.data.length, 2);
  });
  await t.test("the employee works on it, and 'received' is really stored", async () => {
    assert.equal((await setStatus(a, id, "received")).code, 200);
    assert.equal((await all("SELECT task_status AS s FROM employee_tasks WHERE id = ?", id))[0].s, "received");
    await refuses(desk.reviewTask(ORG, boss, id, { decision: "approve" }), 409);
    assert.equal((await setStatus(a, id, "in-progress")).code, 200);
    assert.equal((await setStatus(a, id, "completed")).code, 200);
    const told = await all("SELECT user_id FROM portal_notifications WHERE type = 'task_manage'");
    assert.deepEqual(told.map((r) => r.user_id), [boss]);
    await refuses(desk.updateTask(ORG, boss, id, { title: "Late change" }), 409);
  });
  await t.test("sent back needs a reason, then it is approved", async () => {
    await refuses(desk.reviewTask(ORG, boss, id, { decision: "send_back" }), 400);
    await desk.reviewTask(ORG, boss, id, { decision: "send_back", remarks: "Add the totals" });
    assert.equal((await setStatus(a, id, "completed")).code, 200);
    await desk.reviewTask(ORG, boss, id, { decision: "approve" });
    await refuses(desk.reviewTask(ORG, boss, id, { decision: "approve" }), 409);
    await refuses(desk.deleteTask(ORG, boss, id), 409);
    const { events } = await desk.loadTask(ORG, boss, id);
    assert.deepEqual(events.map((e) => e.event).reverse(), ["assigned", "received", "started", "submitted", "sent_back", "submitted", "approved"]);
    const { people } = await desk.loadPerformance(ORG, boss, { from: day(0), to: day(9) });
    const p = people.find((x) => x.user_id === a);
    assert.deepEqual([p.score, p.approved, p.sent_back], [80, 1, 1]);
  });
  await t.test("editing keeps what was not changed, and a new person starts over", async () => {
    const [own] = (await desk.createTasks(ORG, boss, draft({ title: "Edit me" }))).task_ids;
    await desk.updateTask(ORG, boss, own, { priority: "low", deadline: day(5), deadline_time: "11:30" });
    let { task } = await desk.loadTask(ORG, boss, own);
    assert.deepEqual([task.task_title, task.task_priority, task.task_deadline.getHours(), task.task_deadline.getMinutes()], ["Edit me", "low", 11, 30]);
    await setStatus(a, own, "in-progress");
    await desk.updateTask(ORG, boss, own, { employee_id: b });
    ({ task } = await desk.loadTask(ORG, boss, own));
    assert.deepEqual([task.employee_id, task.task_status], [b, "pending"]);
    await refuses(desk.updateTask(ORG, boss, own, { employee_id: outsider }), 403);
    await desk.deleteTask(ORG, boss, own);
    const { items } = await desk.loadHistory(ORG, boss, { from: day(0), to: day(0), event: "deleted" });
    assert.deepEqual(items.map((e) => [e.task_title, Boolean(e.task_exists)]), [["Edit me", false]]);
  });
  await t.test("a manager cannot approve or change the work HR gave them", async () => {
    const [own] = (await desk.createTasks(ORG, hr, draft({ employee_ids: [boss], title: "For the manager" }))).task_ids;
    await setStatus(boss, own, "completed");
    await refuses(desk.reviewTask(ORG, boss, own, { decision: "approve" }), 403);
    await refuses(desk.deleteTask(ORG, boss, own), 403);
    await desk.reviewTask(ORG, hr, own, { decision: "approve" });
  });
});
