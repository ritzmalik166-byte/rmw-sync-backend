// Works on a real database, so only on a throwaway copy:
//   DB_NAME=<copy ending in _test> node --test --test-force-exit tests/assetManagement.test.mjs
import test, { before } from "node:test";
import assert from "node:assert/strict";

const skip = !String(process.env.DB_NAME ?? "").endsWith("_test") && "needs a database whose name ends in _test";
const ORG = 1;
let m, portal, access, conn, managers, boss, staff, a, b, c;
const all = async (sql, ...p) => (await conn.query(sql, p))[0];
/** Runs a controller as someone and returns its data, or throws with the status it answered. */
async function as(userId, fn, { body = {}, params = {}, query = {} } = {}) {
  let status = 200, out;
  const res = { status(s) { status = s; return this; }, json(o) { out = o; return this; } };
  await fn({ org_id: ORG, user: { user_id: userId }, body, params, query }, res);
  if (status !== 200) throw Object.assign(new Error(out.message), { status });
  return out.data;
}
const refuses = (promise, status, words) => assert.rejects(promise, (e) => { assert.equal(e.status, status, e.message); if (words) assert.match(e.message, words); return true; });
const item = async (id) => (await as(boss, m.getOverview)).items.find((i) => i.id === id);
const add = (body) => as(boss, m.addItems, { body: { asset_type: "laptop", asset_name: "Dell", ...body } });
const held = async (user) => (await as(user, portal.getAssetsOverview)).assets.filter((x) => !x.is_returned);
const later = "2099-01-01T10:00";
const notes = (user) => all("SELECT title, type FROM portal_notifications WHERE user_id = ? AND type LIKE 'asset%' ORDER BY id", user);

before(async () => {
  if (skip) return;
  const { pool } = await import("../db/connect.js");
  conn = pool.promise();
  await (await import("../db/ensureAssetSchema.js")).ensureAssetSchema();
  await (await import("../db/ensureAssetManagementSchema.js")).ensureAssetManagementSchema();
  m = await import("../controllers/asset.management.controller.js");
  portal = await import("../controllers/assets.portal.controller.js");
  access = await import("../helper/asset_access.js");
  for (const t of ["asset_ticket_messages", "asset_tickets", "asset_handover_requests", "employee_assets", "company_assets", "portal_notifications"]) await all(`DELETE FROM ${t}`);
  managers = await access.listAssetManagers(conn, ORG);
  boss = managers[0];
  staff = (await all("SELECT user_id AS id FROM apt_org_members m WHERE org_id = ? AND is_active = 1 AND user_id NOT IN (SELECT ur.user_id FROM apt_user_roles ur JOIN apt_roles r ON r.id = ur.role_id WHERE r.role_name <> 'employee') ORDER BY user_id LIMIT 3", ORG)).map((x) => x.id);
  [a, b, c] = staff;
});

test("asset management", { skip }, async (t) => {
  await t.test("only the people given the feature, and the owner, have access", async () => {
    assert.equal(managers.length, 2);
    const [{ owner }] = await all("SELECT owner_id AS owner FROM apt_organizations WHERE id = ?", ORG);
    for (const id of [...managers, owner]) assert.equal(await access.isAssetManager(ORG, id), true);
    assert.equal(await access.isAssetManager(ORG, a), false);
    let code; await access.must_be_asset_manager({ org_id: ORG, user: { user_id: a } }, { status(s) { code = s; return this; }, json() {} }, () => { code = "next"; });
    assert.equal(code, 403);
  });
  await t.test("bad details are refused", async () => {
    for (const bad of [{ asset_name: " " }, { asset_type: "boat" }, { quantity: 0 }, { quantity: 1.5 }, { quantity: 101 }, { purchased_on: "2026-02-31" }, { purchased_on: "2026-05-01", expires_on: "2026-01-01" }, { quantity: 2, serial_number: "X" }, { employee_ids: "[-1]" }, { employee_ids: "[99999999]" }, { asset_condition: "bad" }]) await refuses(add(bad), 400);
    assert.equal((await all("SELECT COUNT(*) n FROM company_assets"))[0].n, 0);
  });
  let laptop;
  await t.test("stock, serial numbers and assigning", async () => {
    laptop = (await add({ serial_number: "SN1", notes: "Black" })).ids[0];
    assert.equal((await item(laptop)).status, "available");
    await refuses(add({ serial_number: "SN1" }), 409);
    assert.equal((await add({ asset_type: "mouse", asset_name: "Mouse", quantity: 3 })).ids.length, 3);
    await as(boss, m.assignItems, { body: { item_ids: [laptop], employee_id: a } });
    assert.deepEqual([(await item(laptop)).status, (await item(laptop)).holder_id], ["assigned", a]);
    assert.equal((await held(a))[0].serial_number, "SN1");
    await refuses(as(boss, m.assignItems, { body: { item_ids: [laptop], employee_id: b } }), 409, /already with someone/);
    assert.match((await notes(a)).at(-1).title, /assigned to you/);
  });
  await t.test("one licence for each chosen person", async () => {
    const r = await add({ asset_type: "software", asset_name: "Adobe CC", employee_ids: JSON.stringify([b, c]), expires_on: "2099-01-01" });
    assert.equal(r.assigned, 2);
    assert.equal((await item(r.ids[0])).asset_kind, "software");
    assert.deepEqual([(await held(b)).length, (await held(c)).length], [1, 1]);
  });
  await t.test("a refused item in the middle changes nothing", async () => {
    const [free] = (await add({ asset_name: "Free" })).ids;
    await refuses(as(boss, m.assignItems, { body: { item_ids: [free, laptop], employee_id: b } }), 409);
    assert.equal((await item(free)).status, "available");
  });
  await t.test("editing reaches the person who has it; status needs it back first", async () => {
    await as(boss, m.updateItem, { params: { id: laptop }, body: { asset_type: "laptop", asset_name: "Dell 5420", serial_number: "SN1" } });
    assert.equal((await held(a))[0].asset_name, "Dell 5420");
    await refuses(as(boss, m.updateItem, { params: { id: laptop }, body: { status: "retired" } }), 409);
  });
  await t.test("a colleague takes the laptop over and keeps it", async () => {
    const [mine] = await held(a);
    const ask = (body) => as(boss, m.createHandovers, { body: { asset_ids: [mine.id], due_at: later, reason: "Leaving", ...body } });
    await refuses(ask({ purpose: "transfer" }), 400, /who takes/);
    await refuses(ask({ receiver_id: a, purpose: "transfer" }), 400, /someone else/);
    await refuses(ask({ due_at: "2020-01-01T10:00" }), 400);
    await ask({ receiver_id: b, purpose: "transfer" });
    await refuses(ask({ receiver_id: b, purpose: "transfer" }), 409);
    const [r] = (await as(b, portal.getAssetsOverview)).receiving;
    assert.equal(r.purpose, "transfer");
    await refuses(as(c, portal.updateHandoverRequest, { params: { id: r.id }, body: { action: "receive", condition: "good" } }), 403);
    await refuses(as(a, portal.updateHandoverRequest, { params: { id: r.id }, body: { action: "receive", condition: "good" } }), 403);
    await refuses(as(b, portal.updateHandoverRequest, { params: { id: r.id }, body: { action: "assign", receiver_id: c } }), 403);
    await as(boss, portal.updateHandoverRequest, { params: { id: r.id }, body: { action: "assign", receiver_id: c, purpose: "transfer" } });
    assert.equal((await as(b, portal.getAssetsOverview)).receiving.length, 0);
    await as(a, portal.updateHandoverRequest, { params: { id: r.id }, body: { action: "hand_over", note: "with charger" } });
    await as(c, portal.updateHandoverRequest, { params: { id: r.id }, body: { action: "receive", condition: "good" } });
    assert.deepEqual([(await item(laptop)).holder_id, (await item(laptop)).status, (await held(a)).length], [c, "assigned", 0]);
    assert.equal((await as(boss, m.getOverview)).requests.find((x) => x.id === r.id).status, "completed");
    assert.match((await notes(boss)).at(-1).title, /took over/);
  });
  await t.test("a damaged item goes to repair instead of the colleague", async () => {
    const mine = (await held(c)).find((x) => x.asset_name === "Dell 5420");
    await as(boss, m.createHandovers, { body: { asset_ids: [mine.id], receiver_id: b, purpose: "transfer", due_at: later, reason: "Swap" } });
    const [r] = (await as(b, portal.getAssetsOverview)).receiving;
    await refuses(as(boss, m.takeBack, { params: { id: laptop }, body: { condition: "good" } }), 409);
    await as(b, portal.updateHandoverRequest, { params: { id: r.id }, body: { action: "receive", condition: "damaged" } });
    assert.deepEqual([(await item(laptop)).status, (await held(b)).length], ["repair", 1]);
    await refuses(as(boss, m.assignItems, { body: { item_ids: [laptop], employee_id: a } }), 409, /not available/);
    await as(boss, m.updateItem, { params: { id: laptop }, body: { status: "available" } });
    assert.equal((await item(laptop)).status, "available");
  });
  await t.test("taking back on the spot", async () => {
    await as(boss, m.assignItems, { body: { item_ids: [laptop], employee_id: a } });
    await as(boss, m.takeBack, { params: { id: laptop }, body: { condition: "missing" } });
    assert.equal((await item(laptop)).status, "lost");
    await refuses(as(boss, m.takeBack, { params: { id: laptop }, body: { condition: "good" } }), 409);
    await as(boss, m.updateItem, { params: { id: laptop }, body: { status: "available" } });
    await as(boss, m.assignItems, { body: { item_ids: [laptop], employee_id: boss } });
    await refuses(as(boss, m.takeBack, { params: { id: laptop }, body: { condition: "good" } }), 403);
    await as(managers[1], m.takeBack, { params: { id: laptop }, body: { condition: "good" } });
  });
  await t.test("tickets: new item from stock, replies, questions", async () => {
    const ask = (body) => as(a, portal.createAssetTicket, { body: { reviewer_id: boss, description: "Please", ...body } });
    await refuses(ask({ need: "new_asset" }), 400);
    await refuses(ask({ need: "repair", problem: "slow", asset_id: 999999 }), 404);
    await refuses(ask({ need: "constructor" }), 400);
    const { id } = await ask({ need: "new_asset", wanted_type: "laptop" });
    for (const x of managers) assert.match((await notes(x)).at(-1).title, /something new/);
    await refuses(as(b, portal.updateAssetTicket, { params: { id }, body: { action: "reply", note: "hi" } }), 403);
    await as(boss, portal.updateAssetTicket, { params: { id }, body: { action: "reply", note: "14 or 15 inch?" } });
    await as(a, portal.updateAssetTicket, { params: { id }, body: { action: "reply", note: "15" } });
    assert.deepEqual((await as(a, portal.getAssetsOverview)).tickets[0].messages.map((x) => x.message), ["14 or 15 inch?", "15"]);
    await as(managers[1], portal.updateAssetTicket, { params: { id }, body: { action: "resolve", company_asset_id: laptop } });
    assert.equal((await item(laptop)).holder_id, a);
    await refuses(as(a, portal.updateAssetTicket, { params: { id }, body: { action: "reply", note: "more" } }), 409);
    const q = await ask({ need: "question" });
    await refuses(as(boss, portal.updateAssetTicket, { params: { id: q.id }, body: { action: "resolve" } }), 400);
    await as(boss, portal.updateAssetTicket, { params: { id: q.id }, body: { action: "resolve", note: "Yes" } });
  });
  await t.test("a replacement retires the old item and registers the new one", async () => {
    const [mine] = await held(a);
    const { id } = await as(a, portal.createAssetTicket, { body: { reviewer_id: boss, description: "Broken", need: "replacement", problem: "damaged", asset_id: mine.id } });
    await refuses(as(a, portal.createAssetTicket, { body: { reviewer_id: boss, description: "x", need: "repair", problem: "slow", asset_id: mine.id } }), 409);
    await as(boss, portal.updateAssetTicket, { params: { id }, body: { action: "resolve", new_asset_name: "HP 840" } });
    assert.deepEqual([(await item(laptop)).status, (await held(a)).map((x) => x.asset_name)], ["repair", ["HP 840"]]);
    const hp = (await as(boss, m.getOverview)).items.find((i) => i.asset_name === "HP 840");
    assert.equal(hp.holder_id, a);
  });
  await t.test("two managers assigning the same item at once: one wins", async () => {
    const [id] = (await add({ asset_name: "Race" })).ids;
    const r = await Promise.allSettled([as(managers[0], m.assignItems, { body: { item_ids: [id], employee_id: a } }), as(managers[1], m.assignItems, { body: { item_ids: [id], employee_id: b } })]);
    assert.deepEqual(r.map((x) => x.status).sort(), ["fulfilled", "rejected"]);
    assert.equal((await all("SELECT COUNT(*) n FROM employee_assets WHERE company_asset_id = ? AND is_returned = 0", id))[0].n, 1);
  });
  await t.test("assets given from the Employees page appear in the register", async () => {
    const old = await import("../controllers/asssets.controller.js");
    let code; await old.add_assets_controller({ user: { user_id: boss }, body: { org_id: ORG, assets: JSON.stringify([{ employee_id: c, asset_name: "Headset X", asset_type: "headset" }]) }, files: [] }, { status(s) { code = s; return this; }, json() {} });
    assert.equal(code, 201);
    assert.equal((await as(boss, m.getOverview)).items.find((i) => i.asset_name === "Headset X").holder_id, c);
  });
});
