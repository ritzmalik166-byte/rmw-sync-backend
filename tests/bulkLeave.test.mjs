// Run: node --test "tests/*.test.mjs"
// The database tests need a database whose name ends in _test, and roll everything back.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import db, { pool } from "../db/connect.js";
import { assignLeaveInBulk, peopleWithBalance, readBulkRequest } from "../services/leave/bulkAssign.js";

after(() => { pool.end(); db.end(); });
const [[{ name }]] = await pool.promise().query("SELECT DATABASE() AS name");
const needsDb = { skip: /_test$/.test(name) ? false : "needs a database whose name ends in _test" };
const good = { leave_type_id: 1, days: 3, employee_ids: [5, "5", 6] };

test("cleans up a good request and drops repeats", () => assert.deepEqual(readBulkRequest(good), { leaveTypeId: 1, days: 3, existing: "skip", ids: [5, 6] }));
test("refuses bad requests", () => {
  for (const bad of [{ days: 0 }, { days: 1.5 }, { days: 366 }, { days: "x" }, { employee_ids: [] }, { employee_ids: ["a"] }, { employee_ids: null }, { leave_type_id: null }, { existing: "wipe" }]) {
    assert.throws(() => readBulkRequest({ ...good, ...bad }), { status: 400 }, JSON.stringify(bad));
  }
  assert.throws(() => readBulkRequest(undefined), { status: 400 });
});

test("gives, skips and adds leave", needsDb, async () => {
  const conn = await pool.promise().getConnection();
  try {
    await conn.beginTransaction();
    const [[org]] = await conn.query("SELECT org_id AS id FROM apt_org_members WHERE is_active = 1 GROUP BY org_id ORDER BY COUNT(*) DESC LIMIT 1");
    const [{ insertId: type }] = await conn.query("INSERT INTO leave_types (org_id, leave_type_name) VALUES (?, 'Bulk test leave')", [org.id]);
    const people = await peopleWithBalance(conn, org.id, type);
    assert.ok(people.length >= 3 && people.every((p) => p.total === null));
    const [a, b, c] = people.map((p) => p.id);
    const give = (ids, days, existing = "skip") => assignLeaveInBulk(conn, org.id, a, { leaveTypeId: type, days, existing, ids });
    const balances = async () => new Map((await peopleWithBalance(conn, org.id, type)).map((p) => [p.id, [p.total, p.remaining]]));

    assert.deepEqual(await give([a, b], 5), { assigned: 2, added: 0, skipped: 0 });
    await conn.query("UPDATE employee_leave_balance SET used_leaves = 2, remaining_leaves = 3 WHERE user_id = ? AND leave_type_id = ?", [a, type]);
    assert.deepEqual(await give([a, b, c], 4), { assigned: 1, added: 0, skipped: 2 });
    assert.deepEqual([a, b, c].map(((m) => (id) => m.get(id))(await balances())), [[5, 3], [5, 5], [4, 4]]);
    assert.deepEqual(await give([a, c], 2, "add"), { assigned: 0, added: 2, skipped: 0 });
    assert.deepEqual([a, b, c].map(((m) => (id) => m.get(id))(await balances())), [[7, 5], [5, 5], [6, 6]]);

    await assert.rejects(give([999999999], 1), { status: 400 });
    await assert.rejects(assignLeaveInBulk(conn, org.id, a, { leaveTypeId: 999999999, days: 1, existing: "skip", ids: [a] }), { status: 404 });
    await assert.rejects(assignLeaveInBulk(conn, org.id + 9999, a, { leaveTypeId: type, days: 1, existing: "skip", ids: [a] }), { status: 404 });
  } finally {
    await conn.rollback();
    conn.release();
  }
});

test("a new person joins the cycle colleagues are in", needsDb, async () => {
  const conn = await pool.promise().getConnection();
  try {
    await conn.beginTransaction();
    const [[org]] = await conn.query("SELECT org_id AS id FROM apt_org_members WHERE is_active = 1 GROUP BY org_id ORDER BY COUNT(*) DESC LIMIT 1");
    const [{ insertId: type }] = await conn.query("INSERT INTO leave_types (org_id, leave_type_name) VALUES (?, 'Bulk test leave')", [org.id]);
    const [a, b] = (await peopleWithBalance(conn, org.id, type)).map((p) => p.id);
    await conn.query("INSERT INTO employee_leave_balance (user_id, org_id, leave_type_id, total_leaves, remaining_leaves, valid_from, valid_to) VALUES (?, ?, ?, 6, 6, CURDATE() - INTERVAL 5 DAY, CURDATE() + INTERVAL 5 DAY)", [a, org.id, type]);
    await assignLeaveInBulk(conn, org.id, a, { leaveTypeId: type, days: 6, existing: "skip", ids: [b] });
    const [rows] = await conn.query("SELECT DISTINCT valid_from, valid_to FROM employee_leave_balance WHERE leave_type_id = ?", [type]);
    assert.equal(rows.length, 1);
    assert.ok(rows[0].valid_to);
  } finally {
    await conn.rollback();
    conn.release();
  }
});
