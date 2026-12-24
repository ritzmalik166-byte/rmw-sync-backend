const UNPAID_LEAVE_TYPE_ID = 0;
export const UNPAID_LEAVE_TYPE_NAME = "Unpaid Leave";

export function isUnpaidLeaveTypeId(leave_type_id) {
  return Number(leave_type_id) === UNPAID_LEAVE_TYPE_ID;
}

export async function isUnpaidLeaveType(connection, leave_type_id, org_id) {
  if (isUnpaidLeaveTypeId(leave_type_id)) {
    return true;
  }

  const [rows] = await connection.query(
    `SELECT id FROM leave_types
     WHERE id = ? AND org_id = ? AND LOWER(leave_type_name) = LOWER(?)
     LIMIT 1`,
    [leave_type_id, org_id, UNPAID_LEAVE_TYPE_NAME],
  );
  return rows.length > 0;
}

/** Takes the days of an approved leave from the balance. Returns how many, so a later rejection can give them back. */
export async function deductEmployeeLeaveBalances(
  connection,
  { org_id, user_id, leave_type_id, leave_days },
) {
  if (await isUnpaidLeaveType(connection, leave_type_id, org_id)) {
    return { success: true, days: 0, period: null };
  }

  const days = Number(leave_days);
  if (!Number.isFinite(days) || days <= 0) {
    return {
      success: false,
      message: "Invalid leave days for balance deduction",
    };
  }

  const [employeeBalanceRows] = await connection.query(
    `SELECT remaining_leaves, used_leaves
     FROM employee_leave_balance
     WHERE org_id = ? AND leave_type_id = ? AND user_id = ?
     LIMIT 1 FOR UPDATE`,
    [org_id, leave_type_id, user_id],
  );

  if (employeeBalanceRows.length === 0) {
    return { success: false, message: "Employee leave balance not found" };
  }

  const remainingLeaves = Number(employeeBalanceRows[0].remaining_leaves);
  const usedLeaves = Number(employeeBalanceRows[0].used_leaves);

  if (remainingLeaves < days) {
    return { success: false, message: "Insufficient leave balance" };
  }

  const [updateEmployeeBalance] = await connection.query(
    `UPDATE employee_leave_balance
     SET remaining_leaves = ?, used_leaves = ?
     WHERE org_id = ? AND leave_type_id = ? AND user_id = ?
       AND remaining_leaves >= ?`,
    [
      remainingLeaves - days,
      usedLeaves + days,
      org_id,
      leave_type_id,
      user_id,
      days,
    ],
  );

  if (!updateEmployeeBalance.affectedRows) {
    return {
      success: false,
      message: "Failed to deduct employee leave balance",
    };
  }

  const year = new Date().getFullYear();
  const month = new Date().getMonth() + 1;

  const [monthlyBalanceRows] = await connection.query(
    `SELECT used_leaves, remaining_leaves
     FROM leave_balance
     WHERE org_id = ? AND user_id = ? AND year = ? AND month = ?
     LIMIT 1 FOR UPDATE`,
    [org_id, user_id, year, month],
  );

  // The leave balance above is what counts; a monthly cap applies only where HR has set one up.
  if (monthlyBalanceRows.length === 0) {
    return { success: true, days, period: null };
  }

  const monthlyRemaining = Number(monthlyBalanceRows[0].remaining_leaves);
  const monthlyUsed = Number(monthlyBalanceRows[0].used_leaves);

  if (monthlyRemaining < days) {
    return { success: false, message: "Insufficient monthly leave balance" };
  }

  const [updateMonthlyBalance] = await connection.query(
    `UPDATE leave_balance
     SET used_leaves = ?, remaining_leaves = ?, last_leave_update = CURDATE()
     WHERE org_id = ? AND user_id = ? AND year = ? AND month = ?
       AND remaining_leaves >= ?`,
    [
      monthlyUsed + days,
      monthlyRemaining - days,
      org_id,
      user_id,
      year,
      month,
      days,
    ],
  );

  if (!updateMonthlyBalance.affectedRows) {
    return {
      success: false,
      message: "Failed to deduct monthly leave balance",
    };
  }

  return { success: true, days, period: `${year}-${String(month).padStart(2, "0")}` };
}

/** Gives back what approval took, when a higher level rejects the leave afterwards. */
export async function refundEmployeeLeaveBalances(connection, leave) {
  const { org_id, user_id, leave_type_id } = leave;
  if (await isUnpaidLeaveType(connection, leave_type_id, org_id)) return;
  const days = Number(leave.balance_days ?? leave.leave_days); // approved before balance_days existed: the full leave was taken
  if (!(days > 0)) return;
  // never more than was used: a new leave cycle may have started since
  await connection.query(
    `UPDATE employee_leave_balance SET remaining_leaves = remaining_leaves + LEAST(used_leaves, ?), used_leaves = used_leaves - LEAST(used_leaves, ?)
     WHERE org_id = ? AND leave_type_id = ? AND user_id = ?`, [days, days, org_id, leave_type_id, user_id]);
  if (leave.balance_period) {
    const [year, month] = leave.balance_period.split("-").map(Number);
    await connection.query(
      `UPDATE leave_balance SET remaining_leaves = remaining_leaves + LEAST(used_leaves, ?), used_leaves = used_leaves - LEAST(used_leaves, ?)
       WHERE org_id = ? AND user_id = ? AND year = ? AND month = ?`, [days, days, org_id, user_id, year, month]);
  }
}
