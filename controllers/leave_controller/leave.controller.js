import { pool } from "../../db/connect.js";
import { isEmployeeExists } from "../../helper/employee_checker.js";
import { getReviewerOptions, pickReviewers } from "../../services/leave/leavePeople.js";
import { UNPAID_LEAVE_TYPE_NAME, isUnpaidLeaveType, isUnpaidLeaveTypeId } from "../../services/leave/leaveBalance.js";

const VALID_LEAVE_DURATIONS = ["half_day", "full_day"];

async function resolveLeaveTypeIdForStorage(connection, leave_type_id, org_id) {
  if (!isUnpaidLeaveTypeId(leave_type_id)) {
    return Number(leave_type_id);
  }

  const [existing] = await connection.query(
    `SELECT id FROM leave_types
     WHERE org_id = ? AND LOWER(leave_type_name) = LOWER(?)
     LIMIT 1`,
    [org_id, UNPAID_LEAVE_TYPE_NAME],
  );
  if (existing.length > 0) {
    return existing[0].id;
  }

  const [insertResult] = await connection.query(
    `INSERT INTO leave_types (org_id, leave_type_name) VALUES (?, ?)`,
    [org_id, UNPAID_LEAVE_TYPE_NAME],
  );
  return insertResult.insertId;
}

function isMissingLeaveTypeId(leave_type_id) {
  return (
    leave_type_id === undefined ||
    leave_type_id === null ||
    leave_type_id === ""
  );
}

function toDbNullable(value) {
  if (value === undefined || value === null || value === "") return null;
  return value;
}

function calculateCalendarDays(start_date, end_date) {
  const start = new Date(`${start_date}T00:00:00`);
  const end = new Date(`${end_date}T00:00:00`);
  const diffMs = end.getTime() - start.getTime();
  return Math.floor(diffMs / (1000 * 60 * 60 * 24)) + 1;
}

/** "YYYY-MM-DD" from a request string or a database date. */
const toYmd = (v) => (v instanceof Date ? v.toLocaleDateString("en-CA") : String(v).slice(0, 10));

async function validate_leave_type_and_employee_leave_balance(
  connection,
  leave_type_id,
  org_id,
  user_id,
  leave_days,
  end_date,
) {
  if (await isUnpaidLeaveType(connection, leave_type_id, org_id)) {
    return {
      success: true,
      message: "Unpaid leave does not require balance validation",
    };
  }

  const [rows] = await connection.query(
    "SELECT id FROM leave_types WHERE id = ? AND org_id = ?",
    [leave_type_id, org_id],
  );
  if (rows.length === 0) {
    return { success: false, message: "Leave type not found" };
  }

  const [leave_balance] = await connection.query(
    "SELECT remaining_leaves, DATE_FORMAT(valid_to, '%Y-%m-%d') AS valid_to FROM employee_leave_balance WHERE user_id = ? AND org_id = ? AND leave_type_id = ?",
    [user_id, org_id, leave_type_id],
  );
  if (leave_balance.length === 0) {
    return { success: false, message: "Employee leave balance not found" };
  }
  if (leave_balance[0].valid_to && toYmd(end_date) > leave_balance[0].valid_to) {
    return { success: false, message: `Your current leaves are valid until ${leave_balance[0].valid_to}. Choose an earlier date.` };
  }
  if (Number(leave_balance[0].remaining_leaves) < Number(leave_days)) {
    return { success: false, message: "Employee leave balance is not enough" };
  }

  return {
    success: true,
    message: "Leave type and employee leave balance is valid",
  };
}

function validateLeaveQuery(query) {
  const {
    leave_type_id,
    leave_duration,
    start_date,
    end_date,
    leave_days,
    session_info,
    timing,
    reason,
  } = query;

  if (isMissingLeaveTypeId(leave_type_id)) {
    return { success: false, message: "Leave type is required" };
  }
  if (!VALID_LEAVE_DURATIONS.includes(leave_duration)) {
    return { success: false, message: "Invalid leave duration" };
  }
  if (!start_date || !end_date) {
    return { success: false, message: "Start date and end date are required" };
  }
  if (start_date > end_date) {
    return { success: false, message: "Start date is greater than end date" };
  }
  if (!reason || !String(reason).trim()) {
    return { success: false, message: "Reason is required" };
  }
  if (
    leave_days === undefined ||
    leave_days === null ||
    Number.isNaN(Number(leave_days)) ||
    Number(leave_days) <= 0
  ) {
    return { success: false, message: "Leave days must be a positive number" };
  }

  const parsedLeaveDays = Number(leave_days);

  if (leave_duration === "half_day") {
    if (!session_info) {
      return {
        success: false,
        message: "Session info is required for half day leave",
      };
    }
    if (session_info !== "session_1" && session_info !== "session_2") {
      return {
        success: false,
        message: "Session info must be either session_1 or session_2",
      };
    }
    if (start_date !== end_date) {
      return {
        success: false,
        message: "Half day leave must be for a single day",
      };
    }
    if (parsedLeaveDays !== 0.5) {
      return {
        success: false,
        message: "Leave days must be 0.5 for half day leave",
      };
    }
  }

  if (leave_duration === "full_day") {
    const expectedDays = calculateCalendarDays(start_date, end_date);
    if (parsedLeaveDays !== expectedDays) {
      return {
        success: false,
        message: `Leave days must be ${expectedDays} for the selected date range`,
      };
    }
  }

  return { success: true, parsedLeaveDays };
}

function formatDateValue(value) {
  if (!value) return value;
  return toYmd(value); // local date: going through UTC would show India's dates one day early
}

function normalizeLeaveByDuration(leave) {
  const normalized = { ...leave };

  if (normalized.leave_duration === "full_day") {
    normalized.session_info = null;
    normalized.timing = null;
  } else if (normalized.leave_duration === "half_day") {
    normalized.timing = null;
  }

  return normalized;
}

function mergeLeaveUpdate(existing, updates) {
  const merged = normalizeLeaveByDuration({
    leave_type_id: updates.leave_type_id ?? existing.leave_type_id,
    leave_duration: updates.leave_duration ?? existing.leave_duration,
    start_date: updates.start_date ?? formatDateValue(existing.start_date),
    end_date: updates.end_date ?? formatDateValue(existing.end_date),
    leave_days: updates.leave_days ?? existing.leave_days,
    reason: updates.reason ?? existing.reason,
    team_id: updates.team_id !== undefined ? updates.team_id : existing.team_id,
    session_info:
      updates.session_info !== undefined
        ? updates.session_info
        : existing.session_info,
    timing: updates.timing !== undefined ? updates.timing : existing.timing,
  });

  if (
    merged.leave_duration === "half_day" &&
    updates.leave_days === undefined
  ) {
    merged.leave_days = 0.5;
  }

  if (
    merged.leave_duration === "full_day" &&
    updates.leave_days === undefined &&
    (updates.start_date !== undefined || updates.end_date !== undefined)
  ) {
    merged.leave_days = calculateCalendarDays(
      merged.start_date,
      merged.end_date,
    );
  }

  return merged;
}

function hasLeaveFieldUpdates(updates) {
  const leaveFields = [
    "reason",
    "start_date",
    "end_date",
    "leave_duration",
    "leave_type_id",
    "leave_days",
    "session_info",
    "timing",
    "team_id",
  ];
  return leaveFields.some((field) => updates[field] !== undefined);
}

const REVIEWER_MESSAGE =
  "Employees can send leave to their reporting manager or HR, managers to HR or admin, HR to the HR department's manager, and the HR manager to admin only";

async function isUnderReview(connection, leaveId) {
  const [rows] = await connection.query("SELECT id FROM leave_reviewer WHERE leave_query_id = ? AND query_status <> 'pending' LIMIT 1", [leaveId]);
  return rows.length > 0;
}

export const createLeave = async (req, res) => {
  let connection;
  try {
    connection = await pool.promise().getConnection();
    await connection.beginTransaction();

    const { leave_query, leave_reviewer } = req.body;
    const { user_id } = req.user;
    const org_id = req.org_id;

    if (!(await isEmployeeExists(connection, user_id, org_id))) {
      await connection.rollback();
      return res.status(404).json({ message: "Employee not found" });
    }

    if (!Array.isArray(leave_query) || leave_query.length === 0) {
      await connection.rollback();
      return res.status(400).json({ message: "Leave query is required" });
    }

    if (!Array.isArray(leave_reviewer) || leave_reviewer.length === 0) {
      await connection.rollback();
      return res.status(400).json({ message: "Leave reviewer is required" });
    }

    const validatedReviewers = await pickReviewers(connection, user_id, org_id, leave_reviewer);
    if (validatedReviewers.includes(null)) {
      await connection.rollback();
      return res.status(400).json({ message: REVIEWER_MESSAGE });
    }

    const createdLeaveIds = [];

    for (const query of leave_query) {
      const fieldValidation = validateLeaveQuery(query);
      if (!fieldValidation.success) {
        await connection.rollback();
        return res.status(400).json({ message: fieldValidation.message });
      }

      const {
        team_id,
        leave_type_id,
        leave_duration,
        start_date,
        end_date,
        leave_days,
        session_info,
        timing,
        reason,
      } = query;

      const balanceValidation = isUnpaidLeaveTypeId(leave_type_id)
        ? { success: true }
        : await validate_leave_type_and_employee_leave_balance(
            connection,
            leave_type_id,
            org_id,
            user_id,
            fieldValidation.parsedLeaveDays,
            end_date || start_date,
          );
      if (!balanceValidation.success) {
        await connection.rollback();
        return res.status(400).json({ message: balanceValidation.message });
      }

      // No team_id → employee is not on a team and reports directly to HR.
      // If team_id is sent by the client, use it as-is (no team lookup on create).
      const resolvedTeamId =
        team_id !== undefined && team_id !== null && team_id !== ""
          ? Number(team_id)
          : null;

      const storedLeaveTypeId = await resolveLeaveTypeIdForStorage(
        connection,
        leave_type_id,
        org_id,
      );

      const [insertLeaveResult] = await connection.query(
        `INSERT INTO employee_leave
          (user_id, org_id, team_id, leave_type_id, leave_duration, start_date, end_date, leave_days, session_info, timing, reason)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          user_id,
          org_id,
          resolvedTeamId,
          storedLeaveTypeId,
          leave_duration,
          start_date,
          end_date,
          leave_days,
          toDbNullable(session_info),
          toDbNullable(timing),
          reason,
        ],
      );

      const leaveId = insertLeaveResult.insertId;
      createdLeaveIds.push(leaveId);

      for (const reviewer of validatedReviewers) {
        await connection.query(
          `INSERT INTO leave_reviewer
            (leave_query_id, reviewer_id, approval_role, approval_role_id)
           VALUES (?, ?, ?, ?)`,
          [
            leaveId,
            reviewer.reviewer_id,
            reviewer.approval_role,
            reviewer.approval_role_id,
          ],
        );
      }
    }

    await connection.commit();
    return res.status(201).json({
      message: "Leave query created successfully",
      leave_ids: createdLeaveIds,
    });
  } catch (error) {
    if (connection) await connection.rollback();
    return res.status(500).json({ message: error.message });
  } finally {
    if (connection) connection.release();
  }
};

export const updateLeave = async (req, res) => {
  let connection;
  try {
    connection = await pool.promise().getConnection();
    await connection.beginTransaction();

    const { id } = req.params;
    const { user_id } = req.user;
    const org_id = req.org_id;
    const { leave_reviewer, ...leaveUpdates } = req.body;

    if (!(await isEmployeeExists(connection, user_id, org_id))) {
      await connection.rollback();
      return res.status(404).json({ message: "Employee not found" });
    }

    const [existingRows] = await connection.query(
      `SELECT id, user_id, org_id, team_id, leave_type_id, leave_duration,
              start_date, end_date, leave_days, session_info, timing, reason, leave_status
       FROM employee_leave
       WHERE id = ? AND user_id = ? AND org_id = ? FOR UPDATE`,
      [id, user_id, org_id],
    );

    if (existingRows.length === 0) {
      await connection.rollback();
      return res.status(404).json({ message: "Leave not found" });
    }

    const existingLeave = existingRows[0];

    if (existingLeave.leave_status !== "pending") {
      await connection.rollback();
      return res.status(400).json({
        message: "Only pending leave requests can be updated",
      });
    }

    if (await isUnderReview(connection, id)) {
      await connection.rollback();
      return res.status(400).json({ message: "An approver has already acted on this request, so it can no longer be changed" });
    }

    const hasReviewerUpdates =
      Array.isArray(leave_reviewer) && leave_reviewer.length > 0;
    const hasFieldUpdates = hasLeaveFieldUpdates(leaveUpdates);

    if (!hasReviewerUpdates && !hasFieldUpdates) {
      await connection.rollback();
      return res.status(400).json({ message: "No valid fields to update" });
    }

    if (hasFieldUpdates) {
      const mergedLeave = mergeLeaveUpdate(existingLeave, leaveUpdates);
      const fieldValidation = validateLeaveQuery(mergedLeave);

      if (!fieldValidation.success) {
        await connection.rollback();
        return res.status(400).json({ message: fieldValidation.message });
      }

      const leaveTypeChanged =
        mergedLeave.leave_type_id !== existingLeave.leave_type_id;
      const leaveDaysChanged =
        Number(mergedLeave.leave_days) !== Number(existingLeave.leave_days);

      if (leaveTypeChanged || leaveDaysChanged) {
        const balanceValidation =
          isUnpaidLeaveTypeId(mergedLeave.leave_type_id) ||
          (await isUnpaidLeaveType(
            connection,
            mergedLeave.leave_type_id,
            org_id,
          ))
            ? { success: true }
            : await validate_leave_type_and_employee_leave_balance(
                connection,
                mergedLeave.leave_type_id,
                org_id,
                user_id,
                fieldValidation.parsedLeaveDays,
                mergedLeave.end_date || mergedLeave.start_date,
              );
        if (!balanceValidation.success) {
          await connection.rollback();
          return res.status(400).json({ message: balanceValidation.message });
        }
      }

      if (mergedLeave.team_id) {
        const [team] = await connection.query(
          "SELECT id FROM org_teams WHERE id = ? AND org_id = ?",
          [mergedLeave.team_id, org_id],
        );
        if (team.length === 0) {
          await connection.rollback();
          return res.status(404).json({ message: "Team not found" });
        }
      }

      const storedLeaveTypeId = await resolveLeaveTypeIdForStorage(
        connection,
        mergedLeave.leave_type_id,
        org_id,
      );

      const [updateResult] = await connection.query(
        `UPDATE employee_leave
         SET team_id = ?, leave_type_id = ?, leave_duration = ?, start_date = ?,
             end_date = ?, leave_days = ?, session_info = ?, timing = ?, reason = ?
         WHERE id = ? AND user_id = ? AND org_id = ? AND leave_status = 'pending'`,
        [
          mergedLeave.team_id ?? null,
          storedLeaveTypeId,
          mergedLeave.leave_duration,
          mergedLeave.start_date,
          mergedLeave.end_date,
          mergedLeave.leave_days,
          toDbNullable(mergedLeave.session_info),
          toDbNullable(mergedLeave.timing),
          mergedLeave.reason,
          id,
          user_id,
          org_id,
        ],
      );

      if (!updateResult.affectedRows) {
        await connection.rollback();
        return res.status(400).json({ message: "Failed to update leave" });
      }
    }

    const addedReviewerIds = [];

    if (hasReviewerUpdates) {
      const validated = await pickReviewers(connection, user_id, org_id, leave_reviewer);
      if (validated.includes(null)) {
        await connection.rollback();
        return res.status(400).json({ message: REVIEWER_MESSAGE });
      }

      const [existingReviewers] = await connection.query(
        "SELECT reviewer_id FROM leave_reviewer WHERE leave_query_id = ?",
        [id],
      );
      const existingReviewerIds = new Set(
        existingReviewers.map((row) => row.reviewer_id),
      );

      for (const reviewerValidation of validated) {
        if (existingReviewerIds.has(reviewerValidation.reviewer_id)) {
          await connection.rollback();
          return res.status(400).json({
            message: `Reviewer ${reviewerValidation.reviewer_id} is already assigned to this leave`,
          });
        }

        await connection.query(
          `INSERT INTO leave_reviewer
            (leave_query_id, reviewer_id, approval_role, approval_role_id)
           VALUES (?, ?, ?, ?)`,
          [
            id,
            reviewerValidation.reviewer_id,
            reviewerValidation.approval_role,
            reviewerValidation.approval_role_id,
          ],
        );

        existingReviewerIds.add(reviewerValidation.reviewer_id);
        addedReviewerIds.push(reviewerValidation.reviewer_id);
      }
    }

    await connection.commit();
    return res.status(200).json({
      message: "Leave updated successfully",
      leave_id: Number(id),
      added_reviewer_ids: addedReviewerIds,
    });
  } catch (error) {
    if (connection) await connection.rollback();
    return res.status(500).json({ message: error.message });
  } finally {
    if (connection) connection.release();
  }
};

export const deleteLeave = async (req, res) => {
  let connection;
  try {
    connection = await pool.promise().getConnection();
    await connection.beginTransaction();

    const { id } = req.params;
    const { user_id } = req.user;
    const org_id = req.org_id;

    if (!id || Number.isNaN(Number(id))) {
      await connection.rollback();
      return res.status(400).json({ message: "Valid leave ID is required" });
    }

    if (!(await isEmployeeExists(connection, user_id, org_id))) {
      await connection.rollback();
      return res.status(404).json({ message: "Employee not found" });
    }

    const [existingRows] = await connection.query(
      `SELECT id, leave_status
       FROM employee_leave
       WHERE id = ? AND user_id = ? AND org_id = ? FOR UPDATE`,
      [id, user_id, org_id],
    );

    if (existingRows.length === 0) {
      await connection.rollback();
      return res.status(404).json({ message: "Leave not found" });
    }

    // decided requests stay as history for HR
    if (existingRows[0].leave_status !== "pending") {
      await connection.rollback();
      return res.status(400).json({ message: "Only pending leave requests can be deleted" });
    }

    if (await isUnderReview(connection, id)) {
      await connection.rollback();
      return res.status(400).json({ message: "An approver has already acted on this request, so it can no longer be changed" });
    }

    await connection.query(
      "DELETE FROM leave_reviewer WHERE leave_query_id = ?",
      [id],
    );

    const [deleteResult] = await connection.query(
      `DELETE FROM employee_leave
       WHERE id = ? AND user_id = ? AND org_id = ? AND leave_status = 'pending'`,
      [id, user_id, org_id],
    );

    if (!deleteResult.affectedRows) {
      await connection.rollback();
      return res.status(400).json({ message: "Failed to delete leave" });
    }

    await connection.commit();
    return res.status(200).json({
      message: "Leave deleted successfully",
      leave_id: Number(id),
    });
  } catch (error) {
    if (connection) await connection.rollback();
    return res.status(500).json({ message: error.message });
  } finally {
    if (connection) connection.release();
  }
};

function formatTimeValue(value) {
  if (!value) return null;
  if (typeof value === "string") return value.slice(0, 8);
  if (value instanceof Date) {
    return value.toISOString().slice(11, 19);
  }
  return String(value);
}

function mapReviewerRow(reviewer) {
  return {
    reviewer_id: reviewer.reviewer_id,
    leave_query_id: reviewer.leave_query_id,
    query_status: reviewer.query_status,
    approval_role: reviewer.approval_role,
    approval_role_id: reviewer.approval_role_id,
    review_comment: reviewer.review_comment ?? null,
    reviewed_at: reviewer.reviewed_at ?? null,
    reviewer_name: reviewer.reviewer_name,
    reviewer_code: reviewer.reviewer_code ?? null,
    reviewer_email: reviewer.reviewer_email,
    reviewer_role_name: reviewer.reviewer_role_name ?? null,
    reviewer_emp_code: reviewer.reviewer_emp_code ?? null,
  };
}

function mapLeaveRow(leave, employeeInfo, reviewers) {
  return {
    id: leave.id,
    user_id: leave.user_id,
    org_id: leave.org_id,
    team_id: leave.team_id ?? null,
    team_name: leave.team_name ?? null,
    team_leader_id: leave.team_leader_id ?? null,
    team_leader_name: leave.team_leader_name ?? null,
    leave_type_id: leave.leave_type_id,
    leave_type_name: leave.leave_type_name,
    leave_duration: leave.leave_duration,
    start_date: formatDateValue(leave.start_date),
    end_date: formatDateValue(leave.end_date),
    leave_days: Number(leave.leave_days),
    session_info: leave.session_info ?? null,
    timing: formatTimeValue(leave.timing),
    reason: leave.reason,
    leave_status: leave.leave_status,
    created_at: leave.created_at,
    updated_at: leave.updated_at,
    employee_name: employeeInfo.employee_name ?? null,
    employee_code: employeeInfo.employee_code ?? null,
    employee_email: employeeInfo.employee_email ?? null,
    employee_role_name: employeeInfo.employee_role_name ?? null,
    emp_code: employeeInfo.emp_code ?? null,
    reviewers_info: reviewers,
  };
}

export const get_my_all_leaves = async (req, res) => {
  let connection;
  try {
    connection = await pool.promise().getConnection();

    const { user_id } = req.user;
    const org_id = req.org_id;

    if (!(await isEmployeeExists(connection, user_id, org_id))) {
      return res.status(404).json({ message: "Employee not found" });
    }

    const [employeeRows] = await connection.query(
      `SELECT
        emp.user_name AS employee_name,
        emp.user_email AS employee_email,
        om.emp_code AS employee_code,
        om.emp_code AS emp_code,
        ar.role_name AS employee_role_name
      FROM apt_users emp
      INNER JOIN apt_org_members om
        ON om.user_id = emp.id AND om.org_id = ? AND om.is_active = 1
      LEFT JOIN apt_user_roles aur
        ON aur.user_id = emp.id AND aur.org_id = ?
      LEFT JOIN apt_roles ar
        ON ar.id = aur.role_id AND ar.org_id = ?
      WHERE emp.id = ?
      LIMIT 1`,
      [org_id, org_id, org_id, user_id],
    );

    const employeeInfo = employeeRows[0] ?? {};

    const [leaveRows] = await connection.query(
      `SELECT
        el.id,
        el.user_id,
        el.org_id,
        el.team_id,
        ot.team_name,
        ot.admin_id AS team_leader_id,
        team_leader.user_name AS team_leader_name,
        el.leave_type_id,
        COALESCE(lt.leave_type_name, 'Unpaid Leave') AS leave_type_name,
        el.leave_duration,
        el.start_date,
        el.end_date,
        el.leave_days,
        el.session_info,
        el.timing,
        el.reason,
        el.leave_status,
        el.created_at,
        el.updated_at
      FROM employee_leave el
      LEFT JOIN org_teams ot
        ON ot.id = el.team_id AND ot.org_id = el.org_id
      LEFT JOIN apt_users team_leader
        ON team_leader.id = ot.admin_id
      LEFT JOIN leave_types lt
        ON lt.id = el.leave_type_id AND lt.org_id = el.org_id
      WHERE el.user_id = ? AND el.org_id = ?
      ORDER BY el.created_at DESC`,
      [user_id, org_id],
    );

    if (leaveRows.length === 0) {
      return res.status(200).json({ result: [] });
    }

    const leaveIds = leaveRows.map((leave) => leave.id);

    const [reviewerRows] = await connection.query(
      `SELECT
        lr.reviewer_id,
        lr.leave_query_id,
        lr.query_status,
        lr.approval_role,
        lr.approval_role_id,
        lr.review_comment,
        lr.reviewed_at,
        reviewer.user_name AS reviewer_name,
        reviewer.user_email AS reviewer_email,
        rom.emp_code AS reviewer_code,
        rom.emp_code AS reviewer_emp_code,
        rr.role_name AS reviewer_role_name
      FROM leave_reviewer lr
      INNER JOIN apt_users reviewer
        ON reviewer.id = lr.reviewer_id
      LEFT JOIN apt_org_members rom
        ON rom.user_id = lr.reviewer_id AND rom.org_id = ?
      LEFT JOIN apt_user_roles rur
        ON rur.user_id = lr.reviewer_id AND rur.org_id = ?
      LEFT JOIN apt_roles rr
        ON rr.id = rur.role_id AND rr.org_id = ?
      WHERE lr.leave_query_id IN (?)
      ORDER BY lr.created_at ASC`,
      [org_id, org_id, org_id, leaveIds],
    );

    const reviewersByLeaveId = reviewerRows.reduce((acc, reviewer) => {
      const leaveId = reviewer.leave_query_id;
      if (!acc[leaveId]) {
        acc[leaveId] = [];
      }
      acc[leaveId].push(mapReviewerRow(reviewer));
      return acc;
    }, {});

    const result = leaveRows.map((leave) =>
      mapLeaveRow(leave, employeeInfo, reviewersByLeaveId[leave.id] ?? []),
    );

    return res.status(200).json({ result });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  } finally {
    if (connection) connection.release();
  }
};

function mapReviewerLeaveRow(leave, employeeInfo, reviewers, myReview) {
  return {
    ...mapLeaveRow(leave, employeeInfo, reviewers),
    my_reviewer_row_id: myReview.id,
    my_approval_role: myReview.approval_role,
    my_query_status: myReview.query_status,
    my_designation:
      myReview.designation_name ?? myReview.approval_role ?? null,
    my_review_comment: myReview.review_comment ?? null,
  };
}

export const get_leave_reviewers = async (req, res) => {
  let connection;
  try {
    connection = await pool.promise().getConnection();

    const { user_id } = req.user;
    const org_id = req.org_id;

    if (!(await isEmployeeExists(connection, user_id, org_id))) {
      return res.status(404).json({ message: "Employee not found" });
    }
    const reviewers = await getReviewerOptions(connection, user_id, org_id, Number(req.query.team_id) || null);
    return res.status(200).json({ result: reviewers });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  } finally {
    if (connection) connection.release();
  }
};

export const get_single_leave = async (req, res) => {
  let connection;
  try {
    connection = await pool.promise().getConnection();

    const { id } = req.params;
    const { user_id } = req.user;
    const org_id = req.org_id;

    if (!id || Number.isNaN(Number(id))) {
      return res.status(400).json({ message: "Valid leave ID is required" });
    }

    if (!(await isEmployeeExists(connection, user_id, org_id))) {
      return res.status(404).json({ message: "Employee not found" });
    }

    const [leaveRows] = await connection.query(
      `SELECT
        el.id,
        el.user_id,
        el.org_id,
        el.team_id,
        ot.team_name,
        ot.admin_id AS team_leader_id,
        team_leader.user_name AS team_leader_name,
        el.leave_type_id,
        COALESCE(lt.leave_type_name, 'Unpaid Leave') AS leave_type_name,
        el.leave_duration,
        el.start_date,
        el.end_date,
        el.leave_days,
        el.session_info,
        el.timing,
        el.reason,
        el.leave_status,
        el.created_at,
        el.updated_at
      FROM employee_leave el
      LEFT JOIN org_teams ot
        ON ot.id = el.team_id AND ot.org_id = el.org_id
      LEFT JOIN apt_users team_leader
        ON team_leader.id = ot.admin_id
      LEFT JOIN leave_types lt
        ON lt.id = el.leave_type_id AND lt.org_id = el.org_id
      WHERE el.id = ? AND el.user_id = ? AND el.org_id = ?`,
      [id, user_id, org_id],
    );

    if (leaveRows.length === 0) {
      return res.status(404).json({ message: "Leave not found" });
    }

    const leave = leaveRows[0];

    const [employeeRows] = await connection.query(
      `SELECT
        emp.user_name AS employee_name,
        emp.user_email AS employee_email,
        om.emp_code AS employee_code,
        om.emp_code AS emp_code,
        ar.role_name AS employee_role_name
      FROM apt_users emp
      INNER JOIN apt_org_members om
        ON om.user_id = emp.id AND om.org_id = ? AND om.is_active = 1
      LEFT JOIN apt_user_roles aur
        ON aur.user_id = emp.id AND aur.org_id = ?
      LEFT JOIN apt_roles ar
        ON ar.id = aur.role_id AND ar.org_id = ?
      WHERE emp.id = ?
      LIMIT 1`,
      [org_id, org_id, org_id, user_id],
    );

    const [reviewerRows] = await connection.query(
      `SELECT
        lr.reviewer_id,
        lr.leave_query_id,
        lr.query_status,
        lr.approval_role,
        lr.approval_role_id,
        lr.review_comment,
        lr.reviewed_at,
        reviewer.user_name AS reviewer_name,
        reviewer.user_email AS reviewer_email,
        rom.emp_code AS reviewer_code,
        rom.emp_code AS reviewer_emp_code,
        rr.role_name AS reviewer_role_name
      FROM leave_reviewer lr
      INNER JOIN apt_users reviewer
        ON reviewer.id = lr.reviewer_id
      LEFT JOIN apt_org_members rom
        ON rom.user_id = lr.reviewer_id AND rom.org_id = ?
      LEFT JOIN apt_user_roles rur
        ON rur.user_id = lr.reviewer_id AND rur.org_id = ?
      LEFT JOIN apt_roles rr
        ON rr.id = rur.role_id AND rr.org_id = ?
      WHERE lr.leave_query_id = ?
      ORDER BY lr.created_at ASC`,
      [org_id, org_id, org_id, id],
    );

    return res.status(200).json({
      result: mapLeaveRow(
        leave,
        employeeRows[0] ?? {},
        reviewerRows.map(mapReviewerRow),
      ),
    });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  } finally {
    if (connection) connection.release();
  }
};

export const get_leaves_where_i_am_reviewer = async (req, res) => {
  let connection;
  try {
    connection = await pool.promise().getConnection();

    const { user_id } = req.user;
    const org_id = req.org_id;
    const {
      leave_duration: leaveDurationQuery,
      leave_status: leaveStatusQuery,
      my_query_status: myQueryStatusQuery,
      user_name: userNameQuery,
      created_at: createdAtQuery,
      is_ascending: isAscendingQuery,
    } = req.query;

    if (!(await isEmployeeExists(connection, user_id, org_id))) {
      return res.status(404).json({ message: "Employee not found" });
    }

    const leaveParams = [user_id, org_id];
    const leaveFilters = [
      "lr.reviewer_id = ?",
      "el.org_id = ?",
    ];

    if (leaveDurationQuery && VALID_LEAVE_DURATIONS.includes(leaveDurationQuery)) {
      leaveFilters.push("el.leave_duration = ?");
      leaveParams.push(leaveDurationQuery);
    }
    if (
      leaveStatusQuery &&
      ["pending", "approved", "rejected"].includes(leaveStatusQuery)
    ) {
      leaveFilters.push("el.leave_status = ?");
      leaveParams.push(leaveStatusQuery);
    }
    if (
      myQueryStatusQuery &&
      ["pending", "approved", "rejected", "forwarded"].includes(myQueryStatusQuery)
    ) {
      leaveFilters.push("lr.query_status = ?");
      leaveParams.push(myQueryStatusQuery);
      // waiting for me: nobody has decided yet, and nobody at or above my level has passed it on
      if (myQueryStatusQuery === "pending") {
        leaveFilters.push(`el.leave_status = 'pending' AND NOT EXISTS (
          SELECT 1 FROM leave_reviewer up WHERE up.leave_query_id = el.id AND up.query_status <> 'pending' AND up.approval_role + 0 >= lr.approval_role + 0)`);
      }
    }
    if (userNameQuery && String(userNameQuery).trim()) {
      leaveFilters.push("emp.user_name = ?");
      leaveParams.push(String(userNameQuery).trim());
    }
    if (createdAtQuery) {
      leaveFilters.push("DATE(el.created_at) = ?");
      leaveParams.push(createdAtQuery);
    }

    const sortDirection =
      String(isAscendingQuery).toUpperCase() === "ASC" ? "ASC" : "DESC";

    const [leaveRows] = await connection.query(
      `SELECT
        el.id,
        el.user_id,
        el.org_id,
        el.team_id,
        ot.team_name,
        ot.admin_id AS team_leader_id,
        team_leader.user_name AS team_leader_name,
        el.leave_type_id,
        COALESCE(lt.leave_type_name, 'Unpaid Leave') AS leave_type_name,
        el.leave_duration,
        el.start_date,
        el.end_date,
        el.leave_days,
        el.session_info,
        el.timing,
        el.reason,
        el.leave_status,
        el.created_at,
        el.updated_at,
        emp.user_name AS employee_name,
        emp.user_email AS employee_email,
        om.emp_code AS employee_code,
        om.emp_code AS emp_code,
        ear.role_name AS employee_role_name,
        lr.id AS my_reviewer_row_id,
        lr.query_status AS my_query_status,
        lr.approval_role AS my_approval_role,
        lr.review_comment AS my_review_comment,
        ar.role_name AS my_designation
      FROM leave_reviewer lr
      INNER JOIN employee_leave el
        ON el.id = lr.leave_query_id AND el.org_id = ?
      INNER JOIN apt_users emp
        ON emp.id = el.user_id
      LEFT JOIN apt_org_members om
        ON om.user_id = emp.id AND om.org_id = el.org_id AND om.is_active = 1
      LEFT JOIN apt_user_roles eaur
        ON eaur.user_id = emp.id AND eaur.org_id = el.org_id
      LEFT JOIN apt_roles ear
        ON ear.id = eaur.role_id AND ear.org_id = el.org_id
      LEFT JOIN org_teams ot
        ON ot.id = el.team_id AND ot.org_id = el.org_id
      LEFT JOIN apt_users team_leader
        ON team_leader.id = ot.admin_id
      LEFT JOIN leave_types lt
        ON lt.id = el.leave_type_id AND lt.org_id = el.org_id
      LEFT JOIN apt_roles ar
        ON ar.id = lr.approval_role_id AND ar.org_id = el.org_id
      WHERE ${leaveFilters.join(" AND ")}
      ORDER BY el.created_at ${sortDirection}`,
      [org_id, ...leaveParams],
    );

    if (leaveRows.length === 0) {
      return res.status(200).json({ result: [] });
    }

    const leaveIds = leaveRows.map((leave) => leave.id);

    const [reviewerRows] = await connection.query(
      `SELECT
        lr.id,
        lr.reviewer_id,
        lr.leave_query_id,
        lr.query_status,
        lr.approval_role,
        lr.approval_role_id,
        lr.review_comment,
        lr.reviewed_at,
        reviewer.user_name AS reviewer_name,
        reviewer.user_email AS reviewer_email,
        rom.emp_code AS reviewer_code,
        rom.emp_code AS reviewer_emp_code,
        rr.role_name AS reviewer_role_name
      FROM leave_reviewer lr
      INNER JOIN apt_users reviewer
        ON reviewer.id = lr.reviewer_id
      LEFT JOIN apt_org_members rom
        ON rom.user_id = lr.reviewer_id AND rom.org_id = ?
      LEFT JOIN apt_user_roles rur
        ON rur.user_id = lr.reviewer_id AND rur.org_id = ?
      LEFT JOIN apt_roles rr
        ON rr.id = rur.role_id AND rr.org_id = ?
      WHERE lr.leave_query_id IN (?)
      ORDER BY lr.created_at ASC`,
      [org_id, org_id, org_id, leaveIds],
    );

    const reviewersByLeaveId = reviewerRows.reduce((acc, reviewer) => {
      const leaveId = reviewer.leave_query_id;
      if (!acc[leaveId]) {
        acc[leaveId] = [];
      }
      acc[leaveId].push(mapReviewerRow(reviewer));
      return acc;
    }, {});

    const result = leaveRows.map((leave) => {
      const employeeInfo = {
        employee_name: leave.employee_name,
        employee_email: leave.employee_email,
        employee_code: leave.employee_code,
        emp_code: leave.emp_code,
        employee_role_name: leave.employee_role_name,
      };
      const myReview = {
        id: leave.my_reviewer_row_id,
        approval_role: leave.my_approval_role,
        query_status: leave.my_query_status,
        review_comment: leave.my_review_comment,
        designation_name: leave.my_designation,
      };
      const { my_reviewer_row_id, my_query_status, my_approval_role, my_review_comment, my_designation, employee_name, employee_email, employee_code, emp_code, employee_role_name, ...leaveCore } = leave;
      return mapReviewerLeaveRow(
        leaveCore,
        employeeInfo,
        reviewersByLeaveId[leave.id] ?? [],
        myReview,
      );
    });

    return res.status(200).json({ result });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  } finally {
    if (connection) connection.release();
  }
};
