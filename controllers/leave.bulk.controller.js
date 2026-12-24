import { pool } from "../db/connect.js";
import { assignLeaveInBulk, peopleWithBalance, readBulkRequest } from "../services/leave/bulkAssign.js";

/** GET /api/leave-management/people-with-balance?org_id=&leave_type_id= */
export const people_with_balance_controller = async (req, res) => {
  try {
    const leaveTypeId = Number(req.query.leave_type_id);
    if (!Number.isInteger(leaveTypeId) || leaveTypeId < 1) return res.status(400).json({ message: "Choose a leave type." });
    return res.json({ success: true, data: await peopleWithBalance(pool.promise(), req.org_id, leaveTypeId) });
  } catch (error) {
    console.error("people_with_balance_controller:", error);
    return res.status(500).json({ message: "Could not load the employees." });
  }
};

/** POST /api/leave-management/assign-leave-bulk { org_id, leave_type_id, days, employee_ids, existing: "skip" | "add" } */
export const assign_leave_bulk_controller = async (req, res) => {
  let conn;
  try {
    const request = readBulkRequest(req.body);
    conn = await pool.promise().getConnection();
    await conn.beginTransaction();
    const data = await assignLeaveInBulk(conn, req.org_id, req.user.user_id, request);
    await conn.commit();
    return res.json({ success: true, data });
  } catch (error) {
    if (conn) await conn.rollback();
    if (error.status) return res.status(error.status).json({ message: error.message });
    console.error("assign_leave_bulk_controller:", error);
    return res.status(500).json({ message: "Could not assign the leave. Nothing was changed." });
  } finally {
    conn?.release();
  }
};
