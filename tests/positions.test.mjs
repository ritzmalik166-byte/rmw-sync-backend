// Works on a real database, so only on a throwaway copy:
//   DB_NAME=<copy ending in _test> node --test --test-force-exit tests/positions.test.mjs
import test, { before } from "node:test";
import assert from "node:assert/strict";

const skip = !String(process.env.DB_NAME ?? "").endsWith("_test") && "needs a database whose name ends in _test";
const ORG = 1;
let p, conn, owner, hr, granted, a, b, c;
const refuses = (promise, status) => assert.rejects(promise, (e) => { assert.equal(e.status, status, e.message); return true; });
const all = async (sql, ...v) => (await conn.query(sql, v))[0];
const load = () => p.loadPositions(ORG, hr);
const person = async (id) => (await load()).people.find((x) => x.user_id === id);
const roleId = async (name) => (await load()).roles.find((r) => r.name === name)?.id;

before(async () => {
  if (skip) return;
  conn = (await import("../db/connect.js")).pool.promise();
  p = await import("../services/org/positions.js");
  [{ owner }] = await all("SELECT owner_id AS owner FROM apt_organizations WHERE id = ?", ORG);
  [{ hr }] = await all("SELECT ur.user_id AS hr FROM apt_user_roles ur JOIN apt_roles r ON r.id = ur.role_id WHERE r.role_name = 'hr' AND ur.org_id = ? LIMIT 1", ORG);
  const staff = await all(`SELECT ur.user_id AS id FROM apt_user_roles ur JOIN apt_roles r ON r.id = ur.role_id WHERE r.role_name = 'employee' AND ur.org_id = ?
    AND ur.user_id NOT IN (SELECT employee_id FROM org_employee_sub_features_access) AND ur.user_id NOT IN (SELECT user_id FROM apt_user_designations) ORDER BY ur.user_id LIMIT 4`, ORG);
  [granted, a, b, c] = staff.map((s) => s.id);
  // only people who punched in since 1 November count as active
  await all(`INSERT IGNORE INTO attendance (org_id, user_id, user_email, attendance_date, check_in) SELECT ?, id, user_email, '2026-11-02', '2026-11-02 09:30:00' FROM apt_users WHERE id IN (?)`, ORG, [hr, granted, a, b, c]);
  const [f] = await all("SELECT id FROM apt_features WHERE feature_val = 'employees-roles-management'");
  await all("INSERT INTO org_employee_feature_access (employee_id, org_id, feature_id, access_permission) VALUES (?, ?, ?, 1)", granted, ORG, f.id);
  await all(`INSERT INTO org_employee_sub_features_access (employee_id, org_id, feature_id, sub_feature_id, feature_access, access_permission)
    SELECT ?, ?, parent_feature_id, id, 'create-read-update', 1 FROM apt_sub_features WHERE sub_feature_path = 'manage-roles'`, granted, ORG);
});

test("roles and designations", { skip }, async (t) => {
  let seo, writer, trainee;
  await t.test("people without the permission are refused", async () => {
    await refuses(p.loadPositions(ORG, a), 403);
    await refuses(p.create(ORG, a, "designation", { name: "Mine" }), 403);
    await refuses(p.assign(ORG, a, { user_ids: [a], role_id: 3 }), 403);
  });
  await t.test("designations: create for people, rename, duplicates", async () => {
    seo = (await p.create(ORG, hr, "designation", { name: "  SEO   Exec ", user_ids: [a, b] })).id;
    assert.equal((await person(a)).designation, "SEO Exec");
    await refuses(p.create(ORG, hr, "designation", { name: "seo exec" }), 409);
    await refuses(p.create(ORG, hr, "designation", { name: " " }), 400);
    await p.rename(ORG, hr, "designation", seo, { name: "SEO Executive" });
    assert.equal((await person(b)).designation, "SEO Executive");
  });
  await t.test("designations: change, take away, delete with and without a replacement", async () => {
    writer = (await p.create(ORG, hr, "designation", { name: "Test Writer" })).id;
    await p.assign(ORG, hr, { user_ids: [a], designation_id: writer });
    assert.equal((await person(a)).designation_id, writer);
    await p.remove(ORG, hr, "designation", writer, { move_to: seo });
    assert.equal((await person(a)).designation_id, seo);
    await p.assign(ORG, hr, { user_ids: [a], designation_id: null });
    assert.equal((await person(a)).designation_id, null);
    await p.remove(ORG, hr, "designation", seo);
    assert.equal((await person(b)).designation_id, null);
    assert.equal((await person(b)).role_name, "employee");
  });
  await t.test("built-in and reserved roles are protected", async () => {
    for (const name of ["admin", "hr", "manager", "employee"]) {
      await refuses(p.rename(ORG, hr, "role", await roleId(name), { name: "other" }), 403);
      await refuses(p.remove(ORG, hr, "role", await roleId(name)), 403);
    }
    await refuses(p.create(ORG, hr, "role", { name: "Super_Admin" }), 400);
    await refuses(p.create(ORG, hr, "role", { name: "Manager" }), 409);
    await refuses(p.assign(ORG, hr, { user_ids: [a], role_id: await roleId("admin") }), 403);
  });
  await t.test("roles: create, give, and delete only with a replacement", async () => {
    trainee = (await p.create(ORG, hr, "role", { name: "Trainee", user_ids: [a, b] })).id;
    assert.equal((await person(a)).role_name, "trainee");
    await refuses(p.remove(ORG, hr, "role", trainee), 409);
    await refuses(p.remove(ORG, hr, "role", trainee, { move_to: trainee }), 400);
    await p.remove(ORG, hr, "role", trainee, { move_to: await roleId("employee") });
    assert.deepEqual([(await person(a)).role_name, (await person(b)).role_name], ["employee", "employee"]);
    assert.equal((await all("SELECT COUNT(*) AS n FROM apt_user_roles WHERE user_id = ?", a))[0].n, 1);
  });
  await t.test("own role, the owner and all-or-nothing", async () => {
    const [manager, employee] = [await roleId("manager"), await roleId("employee")];
    await refuses(p.assign(ORG, hr, { user_ids: [hr], role_id: employee }), 403);
    await refuses(p.assign(ORG, hr, { user_ids: [a, owner], role_id: manager }), 403);
    assert.equal((await person(a)).role_name, "employee");
    await refuses(p.assign(ORG, hr, { user_ids: [] , role_id: manager }), 400);
    await refuses(p.assign(ORG, hr, { user_ids: [a] }), 400);
    await refuses(p.assign(999, hr, { user_ids: [a], role_id: manager }), 403);
  });
  await t.test("someone with the permission works within its limits", async () => {
    assert.equal((await p.loadPositions(ORG, granted)).me.delete, false);
    await p.assign(ORG, granted, { user_ids: [c], role_id: await roleId("manager") });
    assert.equal((await person(c)).role_name, "manager");
    await refuses(p.assign(ORG, granted, { user_ids: [c], role_id: await roleId("hr") }), 403);
    await refuses(p.assign(ORG, granted, { user_ids: [hr], role_id: await roleId("employee") }), 403);
    await refuses(p.assign(ORG, granted, { user_ids: [granted], role_id: await roleId("manager") }), 403);
    const x = (await p.create(ORG, granted, "designation", { name: "Test X" })).id;
    await refuses(p.remove(ORG, granted, "designation", x), 403);
  });
  await t.test("changes are logged", async () => {
    const rows = await all("SELECT DISTINCT action_type AS t FROM apt_user_activity_logs WHERE performed_by = ?", hr);
    for (const x of ["CREATE_ROLE", "DELETE_ROLE", "CHANGE_ROLE", "CREATE_DESIGNATION", "RENAME_DESIGNATION", "CHANGE_DESIGNATION"]) assert.ok(rows.some((r) => r.t === x), x);
  });
});
