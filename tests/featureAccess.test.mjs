// Works on a real database, so only on a throwaway copy:
//   DB_NAME=<copy ending in _test> node --test --test-force-exit tests/featureAccess.test.mjs
import test, { before } from "node:test";
import assert from "node:assert/strict";

const skip = !String(process.env.DB_NAME ?? "").endsWith("_test") && "needs a database whose name ends in _test";
const ORG = 1;
let conn, access, checker, catalog, owner, hr, manager, a, b;
const all = async (sql, ...p) => (await conn.query(sql, p))[0];
const refuses = (promise, status, text) => assert.rejects(promise, (e) => { assert.equal(e.status, status, e.message); if (text) assert.match(e.message, text); return true; });
const dashboard = async (id) => (await all("SELECT dashboard_type AS d FROM dashboard_management WHERE employee_id = ? AND org_id = ?", id, ORG))[0]?.d ?? null;
const services = async (id) => (await access.loadAccess(ORG, owner)).people.find((p) => p.user_id === id).services;
/** Asks the real route guard whether this person gets in. */
const passes = (user_id, key, permission) => new Promise((done) => {
  const res = { status() { return this; }, json() { done(false); } };
  checker(...key.split("/"), permission)({ user: { user_id, user_role_name: "employee" }, org_id: ORG }, res, () => done(true));
});

before(async () => {
  if (skip) return;
  conn = (await import("../db/connect.js")).pool.promise();
  const { ensureAccessSchema } = await import("../db/ensureAccessSchema.js");
  await ensureAccessSchema();
  const [{ n }] = await all("SELECT COUNT(*) AS n FROM apt_sub_features");
  await ensureAccessSchema(); // safe to repeat
  assert.equal((await all("SELECT COUNT(*) AS n FROM apt_sub_features"))[0].n, n);
  access = await import("../services/access/featureAccess.js");
  checker = (await import("../middlewares/employee_feature_checker.js")).default;
  catalog = (await import("../config/accessCatalog.js")).CATALOG;
  [{ owner }] = await all("SELECT owner_id AS owner FROM apt_organizations WHERE id = ?", ORG);
  const role = async (name, limit) => (await all("SELECT ur.user_id AS id FROM apt_user_roles ur JOIN apt_roles r ON r.id = ur.role_id JOIN apt_org_members m ON m.user_id = ur.user_id AND m.is_active = 1 WHERE r.role_name = ? ORDER BY 1 LIMIT ?", name, limit)).map((r) => r.id);
  [hr] = await role("hr", 1);
  [manager] = await role("manager", 1);
  [a, b] = await role("employee", 2);
  // only people who punched in since 1 November count as active
  await all(`INSERT IGNORE INTO attendance (org_id, user_id, user_email, attendance_date, check_in) SELECT ?, id, user_email, '2026-11-02', '2026-11-02 09:30:00' FROM apt_users WHERE id IN (?)`, ORG, [hr, manager, a, b]);
  for (const t of ["org_employee_sub_features_access", "org_employee_feature_access", "dashboard_management"]) await all(`DELETE FROM ${t} WHERE employee_id IN (?)`, [a, b]);
});

test("feature access", { skip }, async (t) => {
  await t.test("a new employee has every employee feature and the employee dashboard", async () => {
    const me = await access.loadMyAccess(ORG, a);
    assert.deepEqual(me, { features: {}, is_admin: false, dashboard: "employee", off: [] });
    const s = await services(a);
    for (const c of catalog) assert.equal(s[c.id], c.category === "employee" ? "full" : null, c.id);
  });

  await t.test("one management feature brings the dashboard, the last one takes it away", async () => {
    let saved = await access.changeAccess(ORG, hr, a, { holidays: "view" });
    assert.equal(saved.dashboard, "management");
    assert.equal(await dashboard(a), "management");
    assert.deepEqual((await access.loadMyAccess(ORG, a)).features, { holidays: "view" });
    assert.equal(await passes(a, "get-organization-info/home", "read"), true);
    assert.equal(await passes(a, "company-holiday-management/manage-holidays", "read"), true);
    assert.equal(await passes(a, "company-holiday-management/manage-holidays", "update"), false);
    assert.equal(await passes(a, "payroll-management/manage-salary", "read"), false);
    await access.changeAccess(ORG, hr, a, { shifts: "full" });
    saved = await access.changeAccess(ORG, hr, a, { holidays: null });
    assert.equal(saved.dashboard, "management");
    saved = await access.changeAccess(ORG, hr, a, { shifts: null });
    assert.equal(saved.dashboard, "employee");
    assert.equal(await dashboard(a), "employee");
    assert.equal(await passes(a, "get-organization-info/home", "read"), false);
    assert.equal(await passes(a, "company-shift-management/create-new-shift", "create"), false);
  });

  await t.test("every feature opens at every level it offers, and closes again", async () => {
    const actions = { view: ["read"], edit: ["read", "create", "update"], full: ["read", "create", "update", "delete"] };
    for (const s of catalog.filter((c) => c.category === "management")) {
      for (const level of s.levels) {
        await access.changeAccess(ORG, owner, a, { [s.id]: level });
        const allowed = actions[level];
        for (const key of s.grants) for (const p of actions.full) assert.equal(await passes(a, key, p), allowed.includes(p), `${s.id} ${level} ${key} ${p}`);
        assert.equal((await services(a))[s.id], level);
      }
      await access.changeAccess(ORG, owner, a, Object.fromEntries([s.id, ...s.needs].map((id) => [id, null])));
      for (const key of s.grants) assert.equal(await passes(a, key, "read"), false, `${s.id} ${key} stays open`);
    }
    assert.equal(await dashboard(a), "employee");
  });

  await t.test("pages bring what they need, and go when it goes", async () => {
    let s = (await access.changeAccess(ORG, hr, a, { "assign-tasks": "full" })).services;
    assert.equal(s["all-tasks"], "full");
    s = (await access.changeAccess(ORG, hr, a, { "all-tasks": null })).services;
    assert.equal(s["assign-tasks"], null);
  });

  await t.test("switching an employee feature off does not touch the dashboard", async () => {
    const saved = await access.changeAccess(ORG, hr, a, { "my-salary": null });
    assert.equal(saved.dashboard, "employee");
    assert.deepEqual((await access.loadMyAccess(ORG, a)).off, ["my-salary"]);
    await access.changeAccess(ORG, hr, a, { "my-salary": "full" });
    assert.deepEqual((await access.loadMyAccess(ORG, a)).off, []);
  });

  await t.test("a manager keeps the management dashboard without any feature", async () => {
    const mine = await services(manager);
    const saved = await access.changeAccess(ORG, hr, manager, Object.fromEntries(catalog.filter((c) => c.category === "management").map((c) => [c.id, null])));
    assert.equal(saved.dashboard, "management");
    assert.equal(await passes(manager, "get-organization-info/home", "read"), true);
    await access.changeAccess(ORG, hr, manager, Object.fromEntries(catalog.map((c) => [c.id, mine[c.id]])));
    assert.deepEqual(await services(manager), mine);
  });

  await t.test("who may change what", async () => {
    await refuses(access.loadAccess(ORG, a), 403);
    await refuses(access.changeAccess(ORG, a, b, { holidays: "view" }), 403);
    await refuses(access.changeAccess(ORG, hr, owner, { holidays: null }), 403, /owner/);
    await refuses(access.changeAccess(ORG, hr, hr, { holidays: null }), 403, /own access/);
    // only looking
    await access.changeAccess(ORG, hr, a, { dashboards: "view", "feature-access": "view" });
    assert.equal((await access.loadAccess(ORG, a)).me.can_edit, false);
    await refuses(access.changeAccess(ORG, a, b, { holidays: "view" }), 403);
    // may change, but not above their own access
    await access.changeAccess(ORG, hr, a, { "feature-access": "edit", holidays: "edit" });
    await access.changeAccess(ORG, a, b, { holidays: "edit" });
    await refuses(access.changeAccess(ORG, a, b, { holidays: "full" }), 403, /yourself/);
    await refuses(access.changeAccess(ORG, a, b, { payroll: "view" }), 403, /yourself/);
    await refuses(access.changeAccess(ORG, a, b, { "assign-tasks": "full" }), 403, /yourself/);
    await refuses(access.changeAccess(ORG, a, hr, { payroll: null }), 403);
    assert.equal((await services(b)).payroll, null);
  });

  await t.test("wrong input changes nothing", async () => {
    const was = await services(b);
    for (const bad of [undefined, {}, [], { nothing: "view" }, { holidays: "all" }, { "asset-management": "view" }]) await refuses(access.changeAccess(ORG, hr, b, bad), 400);
    await refuses(access.changeAccess(ORG, hr, 99999999, { holidays: "view" }), 404);
    assert.deepEqual(await services(b), was);
  });

  await t.test("a feature the super admin adds shows up by itself", async () => {
    const [{ id: f }] = await all("SELECT id FROM apt_features WHERE feature_val = 'task-management'");
    const { insertId } = await all("INSERT INTO apt_sub_features (sub_feature_name, parent_feature_id, sub_feature_path) VALUES ('Test reports', ?, 'test-reports')", f);
    await all("INSERT INTO apt_org_sub_features_access (org_id, sub_feature_id, parent_feature_id) VALUES (?, ?, ?)", ORG, insertId, f);
    const found = (await access.loadAccess(ORG, owner)).services.find((s) => s.label === "Test reports");
    assert.equal(found.group, "More features");
    await access.changeAccess(ORG, owner, b, { [found.id]: "view" });
    assert.equal(await passes(b, "task-management/test-reports", "read"), true);
    await all("DELETE FROM org_employee_sub_features_access WHERE sub_feature_id = ?", insertId);
    await all("DELETE FROM apt_org_sub_features_access WHERE sub_feature_id = ?", insertId);
    await all("DELETE FROM apt_sub_features WHERE id = ?", insertId);
  });
});
