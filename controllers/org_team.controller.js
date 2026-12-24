import db from "../db/connect.js";
import { addToTeam, removeFromTeam, updateTeam } from "../services/org/structure.js";

/** Older team pages. The rules, log and notifications are in services/org/structure.js, shared with the Teams & departments page. */
const teamChange = (message, fn) => async (req, res) => {
  try {
    await fn(req.org_id, req.user.user_id, req.body ?? {});
    return res.status(200).json({ success: true, message });
  } catch (err) {
    if (!err.status) console.error("Error changing org team:", err);
    return res.status(err.status || 500).json({ success: false, message: err.status ? err.message : "Internal server error" });
  }
};

export const update_org_team_controller = teamChange("Team updated successfully", (org, user, b) =>
  updateTeam(org, user, b.team_id, { name: b.team_name, info: b.team_info, lead_id: b.new_admin_id }));
export const add_member_to_org_team_controller = teamChange("Member added to team successfully", (org, user, b) =>
  addToTeam(org, user, b.team_id, [b.member_user_id]));
export const remove_member_from_org_team_controller = teamChange("Member removed from team successfully", (org, user, b) =>
  removeFromTeam(org, user, b.team_id, b.member_user_id));

export const get_all_org_team_members_controller = async (req, res) => {
  try {
    const { org_id } = req;
    const { user_id: action_user_id } = req.user;

    // ---------------- VALIDATIONS ----------------

    if (!org_id || !action_user_id) {
      return res.status(400).json({
        success: false,
        message: "org_id and action_user_id are required",
      });
    }

    // ---------------- CHECK USER MEMBERSHIP ----------------

    const [actionUser] = await db.promise().query(
      `
        SELECT id
        FROM apt_org_members
        WHERE org_id = ?
        AND user_id = ?
        `,
      [org_id, action_user_id],
    );

    if (actionUser.length === 0) {
      return res.status(403).json({
        success: false,
        message: "You are not a member of this organization",
      });
    }

    // ---------------- FETCH TEAMS WITH MEMBERS ----------------

    const [rows] = await db.promise().query(
      `
        SELECT
          ot.id AS team_id,
          ot.team_name,
          ot.team_info,
          ot.total_number_of_members,
          COALESCE(ot.admin_id, od.manager_id) AS admin_id,
  
          admin_user.user_name AS admin_name,
  
          tm.id AS team_member_id,
          tm.user_id,
          tm.joined_date,
          tm.leave_date,
          tm.added_by_id,
          tm.added_by_name,
          tm.removed_by_id,
          tm.removed_by_name,
  
          au.user_name,
          au.user_email,
          au.user_phone
  
        FROM org_teams ot
  
        -- a team without a lead is looked after by its department manager
        LEFT JOIN org_departments od
          ON od.id = ot.department_id

        LEFT JOIN apt_users admin_user
          ON admin_user.id = COALESCE(ot.admin_id, od.manager_id)
  
        LEFT JOIN team_members tm
          ON ot.id = tm.team_id
          AND tm.leave_date IS NULL
  
        LEFT JOIN apt_users au
          ON au.id = tm.user_id
  
        WHERE ot.org_id = ? AND ot.archived_at IS NULL
  
        ORDER BY ot.id DESC
        `,
      [org_id],
    );

    // ---------------- GROUP DATA ----------------

    const groupedTeams = {};

    for (const row of rows) {
      if (!groupedTeams[row.team_id]) {
        groupedTeams[row.team_id] = {
          team_id: row.team_id,
          team_name: row.team_name,
          team_info: row.team_info,
          total_number_of_members: row.total_number_of_members,
          admin_id: row.admin_id,
          admin_name: row.admin_name,
          members: [],
        };
      }

      // Add member only if exists
      if (row.user_id) {
        groupedTeams[row.team_id].members.push({
          team_member_id: row.team_member_id,
          user_id: row.user_id,
          user_name: row.user_name,
          user_email: row.user_email,
          user_phone: row.user_phone,
          joined_date: row.joined_date,
          leave_date: row.leave_date,
          added_by_id: row.added_by_id,
          added_by_name: row.added_by_name,
          removed_by_id: row.removed_by_id,
          removed_by_name: row.removed_by_name,
        });
      }
    }

    // Org members who are not in any active team in this org (for onboarding / add flows)
    const [users] = await db.promise().query(
      `
      SELECT
        au.id,
        au.user_name,
        au.user_email,
        au.user_phone
      FROM apt_org_members aom
      INNER JOIN apt_users au
        ON au.id = aom.user_id
      WHERE aom.org_id = ?
        AND NOT EXISTS (
          SELECT 1
          FROM team_members tm
          WHERE tm.org_id = aom.org_id
            AND tm.user_id = aom.user_id
            AND tm.leave_date IS NULL
        )
      ORDER BY au.user_name ASC
      `,
      [org_id],
    );

    const users_not_in_teams = users.map((user) => ({
      user_id: user.id,
      user_name: user.user_name,
      user_email: user.user_email,
      user_phone: user.user_phone,
    }));

    return res.status(200).json({
      success: true,
      message: "All organization teams fetched successfully",
      data: {
        teams: Object.values(groupedTeams),
        users_not_in_teams,
      },
    });
  } catch (error) {
    console.error("Error getting all org team members:", error);

    return res.status(500).json({
      success: false,
      message: "Internal server error",
    });
  }
};

export const get_single_org_team_member_controller = async (req, res) => {
  try {
    const { org_id } = req;
    const { user_id: action_user_id } = req.user;

    // ---------------- VALIDATIONS ----------------

    if (!org_id || !action_user_id) {
      return res.status(400).json({
        success: false,
        message: "org_id and action_user_id are required",
      });
    }

    // ---------------- CHECK MEMBERSHIP ----------------

    const [actionUser] = await db.promise().query(
      `
        SELECT id
        FROM apt_org_members
        WHERE org_id = ?
        AND user_id = ?
        `,
      [org_id, action_user_id],
    );

    if (actionUser.length === 0) {
      return res.status(403).json({
        success: false,
        message: "You are not a member of this organization",
      });
    }

    // ---------------- GET USER TEAM ----------------

    const requestedTeamId = req.query?.team_id;

    let team_id;

    if (requestedTeamId != null && String(requestedTeamId).trim() !== "") {
      const [membership] = await db.promise().query(
        `
        SELECT team_id
        FROM team_members
        WHERE user_id = ?
          AND org_id = ?
          AND team_id = ?
          AND leave_date IS NULL
        `,
        [action_user_id, org_id, requestedTeamId],
      );

      if (membership.length === 0) {
        return res.status(404).json({
          success: false,
          message: "Member not found in this team",
        });
      }

      team_id = membership[0].team_id;
    } else {
      const [team] = await db.promise().query(
        `
        SELECT team_id
        FROM team_members
        WHERE user_id = ?
          AND org_id = ?
          AND leave_date IS NULL
        ORDER BY joined_date ASC
        LIMIT 1
        `,
        [action_user_id, org_id],
      );

      if (team.length === 0) {
        return res.status(404).json({
          success: false,
          message: "Member not found in any active team",
        });
      }

      team_id = team[0].team_id;
    }

    // ---------------- FETCH TEAM WITH MEMBERS (same shape as get-team/:id) ----------------

    const [rows] = await db.promise().query(
      `
        SELECT
          ot.id AS team_id,
          ot.team_name,
          ot.team_info,
          ot.total_number_of_members,
          ot.admin_id,
          ot.created_at,
          ot.updated_at,
          ot.created_by,

          creator.user_name AS created_by_name,
          admin.user_name AS admin_name,

          tm.id AS team_member_id,
          tm.user_id,
          au.user_name,
          au.user_email,
          au.user_image,
          au.user_phone,
          tm.joined_date,
          tm.leave_date,
          tm.added_by_id,
          tm.added_by_name,
          tm.removed_by_id,
          tm.removed_by_name

        FROM org_teams ot

        LEFT JOIN apt_users admin
          ON admin.id = ot.admin_id

        LEFT JOIN apt_users creator
          ON creator.id = ot.created_by

        LEFT JOIN team_members tm
          ON tm.team_id = ot.id
          AND tm.leave_date IS NULL
          AND EXISTS (
            SELECT 1
            FROM apt_org_members aom
            WHERE aom.user_id = tm.user_id
              AND aom.org_id = ot.org_id
              AND aom.is_active = 1
          )

        LEFT JOIN apt_users au
          ON au.id = tm.user_id

        WHERE ot.id = ?
          AND ot.org_id = ?
        `,
      [team_id, org_id],
    );

    if (rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Team not found",
      });
    }

    const head = rows[0];

    const members = [];
    for (const row of rows) {
      if (row.user_id != null) {
        members.push({
          team_member_id: row.team_member_id,
          user_id: row.user_id,
          user_name: row.user_name,
          user_email: row.user_email,
          user_image: row.user_image,
          user_phone: row.user_phone,
          joined_date: row.joined_date,
          leave_date: row.leave_date,
          added_by_id: row.added_by_id,
          added_by_name: row.added_by_name,
          removed_by_id: row.removed_by_id,
          removed_by_name: row.removed_by_name,
        });
      }
    }

    // Fetch all the leave and attendance related queries of the employee inside the team ::
    const [leave_queries] = await db.promise().query(`
      SELECT leave_queries.*,
  
      leave_type.leave_type_name,
      leave_approval.user_name as approved_by


      FROM leave_quiry as leave_queries
      LEFT JOIN leave_types as leave_type
        ON leave_type.id = leave_queries.leave_type_id AND leave_type.org_id = leave_queries.org_id
      LEFT JOIN apt_users as leave_approval
        ON leave_approval.id = leave_queries.approved_by
      WHERE leave_queries.user_id = ? AND leave_queries.org_id = ? AND leave_queries.team_id = ?
      `, [action_user_id, org_id, team_id]);
    
    const [attendance_related_queries_records] = await db.promise().query(`
      SELECT employee_attendance_queries.*

      FROM attendance_related_queries as employee_attendance_queries

      WHERE employee_attendance_queries.user_id = ? AND employee_attendance_queries.org_id = ? AND employee_attendance_queries.team_id = ?
      `, [action_user_id, org_id, team_id]);


    const adminMembership = members.find(
      (m) => Number(m.user_id) === Number(head.admin_id),
    );

    const formattedTeam = {
      team_id: head.team_id,
      team_name: head.team_name,
      team_info: head.team_info,
      total_number_of_members: head.total_number_of_members,
      admin_id: head.admin_id,
      admin_name: head.admin_name,
      created_at: head.created_at,
      updated_at: head.updated_at,
      created_by: head.created_by,
      created_by_name: head.created_by_name ?? null,
      admin_joined_date: adminMembership?.joined_date ?? null,
      admin_added_by_id: adminMembership?.added_by_id ?? null,
      admin_added_by_name: adminMembership?.added_by_name ?? null,
      is_admin: Number(head.admin_id) === Number(action_user_id),

      members,
      my_leave_queries: leave_queries ?? [],
      my_attendance_related_queries: attendance_related_queries_records ?? [],
    };

    return res.status(200).json({
      success: true,
      message: "Team fetched successfully",
      data: formattedTeam,
    });
  } catch (error) {
    console.error("Error getting single org team member:", error);

    return res.status(500).json({
      success: false,
      message: "Internal server error",
    });
  }
};

export const get_single_org_team_controller = async (req, res) => {
  try {
    const { org_id } = req;
    const { user_id: action_user_id } = req.user;
    const { team_id } = req.params;

    // Validate Inputs
    if (!team_id) {
      return res.status(400).json({
        success: false,
        message: "team_id is required",
      });
    }

    if (!org_id || !action_user_id) {
      return res.status(400).json({
        success: false,
        message: "org_id and action_user_id are required",
      });
    }

    // Check Action User Membership
    const [member] = await db.promise().query(
      `
        SELECT id
        FROM apt_org_members
        WHERE org_id = ? AND user_id = ?
        `,
      [org_id, action_user_id],
    );

    if (member.length === 0) {
      return res.status(403).json({
        success: false,
        message: "You are not a member of this organization",
      });
    }

    // Fetch team + active members (leave filter on JOIN so empty rosters still return)
    const [rows] = await db.promise().query(
      `
        SELECT
          ot.id AS team_id,
          ot.team_name,
          ot.team_info,
          ot.total_number_of_members,
          ot.admin_id,
          ot.created_at,
          ot.updated_at,
          ot.created_by,

          creator.user_name AS created_by_name,
          admin.user_name AS admin_name,

          tm.id AS team_member_id,
          tm.user_id,
          au.user_name,
          au.user_email,
          au.user_phone,
          tm.joined_date,
          tm.leave_date,
          tm.added_by_id,
          tm.added_by_name,
          tm.removed_by_id,
          tm.removed_by_name,

          eep.action_type AS exit_process_action_type,
          eep.application_status AS exit_process_application_status

        FROM org_teams ot

        LEFT JOIN apt_users admin
          ON admin.id = ot.admin_id

        LEFT JOIN apt_users creator
          ON creator.id = ot.created_by

        LEFT JOIN team_members tm
          ON tm.team_id = ot.id
          AND tm.leave_date IS NULL

        LEFT JOIN apt_users au
          ON au.id = tm.user_id

        LEFT JOIN employee_exit_process eep
          ON eep.employee_id = tm.user_id
          AND eep.org_id = ot.org_id
          AND eep.id = (
            SELECT eep2.id
            FROM employee_exit_process eep2
            WHERE eep2.employee_id = tm.user_id
              AND eep2.org_id = ot.org_id
            ORDER BY
              CASE
                WHEN eep2.application_status IN ('pending', 'in_progress') THEN 0
                ELSE 1
              END,
              eep2.created_at DESC
            LIMIT 1
          )

        WHERE ot.id = ?
          AND ot.org_id = ?
        `,
      [team_id, org_id],
    );

    if (rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Team not found",
      });
    }

    const head = rows[0];

    const members = [];
    for (const row of rows) {
      if (row.user_id != null) {
        members.push({
          team_member_id: row.team_member_id,
          user_id: row.user_id,
          user_name: row.user_name,
          user_email: row.user_email,
          user_phone: row.user_phone,
          joined_date: row.joined_date,
          leave_date: row.leave_date,
          added_by_id: row.added_by_id,
          added_by_name: row.added_by_name,
          removed_by_id: row.removed_by_id,
          removed_by_name: row.removed_by_name,
          exit_process_action_type: row.exit_process_action_type ?? null,
          exit_process_application_status:
            row.exit_process_application_status ?? null,
        });
      }
    }

    const adminMembership = members.find(
      (m) => Number(m.user_id) === Number(head.admin_id),
    );

    const formattedTeam = {
      team_id: head.team_id,
      team_name: head.team_name,
      team_info: head.team_info,
      total_number_of_members: head.total_number_of_members,
      admin_id: head.admin_id,
      admin_name: head.admin_name,
      created_at: head.created_at,
      updated_at: head.updated_at,
      created_by: head.created_by,
      created_by_name: head.created_by_name ?? null,
      admin_joined_date: adminMembership?.joined_date ?? null,
      admin_added_by_id: adminMembership?.added_by_id ?? null,
      admin_added_by_name: adminMembership?.added_by_name ?? null,
      members,
    };

    return res.status(200).json({
      success: true,
      message: "Team fetched successfully",
      data: formattedTeam,
    });
  } catch (error) {
    console.error("Error getting single org team:", error);

    return res.status(500).json({
      success: false,
      message: "Internal server error",
    });
  }
};

function parseActivityJson(value) {
  if (value == null) return null;
  if (typeof value === "object") return value;
  try {
    return JSON.parse(String(value));
  } catch {
    return null;
  }
}

function activityRowMatchesTeam(row, teamIdNum) {
  const n = Number(teamIdNum);
  if (Number.isNaN(n)) return false;
  for (const key of ["new_value", "old_value"]) {
    const o = parseActivityJson(row[key]);
    if (o && o.team_id != null && Number(o.team_id) === n) return true;
  }
  return false;
}

/** Recent org activity rows for this team (from apt_user_activity_logs). */
export const get_team_activity_feed_controller = async (req, res) => {
  try {
    const { org_id } = req;
    const { user_id: action_user_id } = req.user;
    const { team_id } = req.params;

    if (!org_id || !action_user_id) {
      return res.status(400).json({
        success: false,
        message: "org_id and action_user_id are required",
      });
    }

    if (!team_id) {
      return res.status(400).json({
        success: false,
        message: "team_id is required",
      });
    }

    const [memberOk] = await db.promise().query(
      `
      SELECT 1
      FROM team_members
      WHERE team_id = ?
        AND org_id = ?
        AND user_id = ?
        AND leave_date IS NULL
      LIMIT 1
      `,
      [team_id, org_id, action_user_id],
    );

    if (memberOk.length === 0) {
      return res.status(403).json({
        success: false,
        message: "You are not an active member of this team",
      });
    }

    const TEAM_ACTIONS = [
      "CREATE_ORG_TEAM",
      "UPDATE_ORG_TEAM",
      "ADD_MEMBER_TO_TEAM",
      "REMOVE_MEMBER_FROM_TEAM",
    ];

    const [exitProcessRows] = await db.promise().query(
      `
      SELECT
        ee.id,
        ee.employee_id,
        ee.action_type,
        ee.exit_date,
        ee.last_working_day,
        au.user_name AS employee_name,
        au.user_email AS employee_email,
        ap.user_name AS action_performed_by_name
      FROM employee_exit_process ee
      LEFT JOIN apt_users au ON au.id = ee.employee_id
      LEFT JOIN apt_users ap ON ap.id = ee.action_performed_by
      WHERE ee.team_id = ?
        AND ee.org_id = ?
        AND ee.application_status = 'in_progress'
      ORDER BY ee.updated_at DESC
      `,
      [team_id, org_id],
    );

    const exit_processes_reports = Array.isArray(exitProcessRows)
      ? exitProcessRows.map((row) => ({
          id: row.id,
          employee_id: row.employee_id,
          action_type: row.action_type ?? null,
          exit_date: row.exit_date ?? null,
          last_working_day: row.last_working_day ?? null,
          employee_name: row.employee_name ?? null,
          employee_email: row.employee_email ?? null,
          action_performed_by_name: row.action_performed_by_name ?? null,
        }))
      : [];
    const [rows] = await db.promise().query(
      `
      SELECT
        l.id,
        l.performed_by,
        l.affected_user_id,
        l.action_type,
        l.old_value,
        l.new_value,
        l.action_reason,
        l.created_at,
        
        p.user_name AS performed_by_name,
        a.user_name AS affected_user_name
      FROM apt_user_activity_logs l
      LEFT JOIN apt_users p ON p.id = l.performed_by
      LEFT JOIN apt_users a ON a.id = l.affected_user_id
      WHERE l.org_id = ?
        AND l.action_type IN (?, ?, ?, ?)
      ORDER BY l.created_at DESC
      LIMIT 120
      `,
      [org_id, ...TEAM_ACTIONS],
    );

    const [leaveQueries] = await db.promise().query(
      `
      SELECT
        lq.id,
        lq.user_id,
        lq.user_name,
        lq.user_email,
        lq.org_id,
        lq.leave_type,
        lq.start_date,
        lq.end_date,
        lq.reason,
        lq.status,
        lq.team_id,
        lq.created_at,
        lq.updated_at,
        au.user_phone AS user_phone
      FROM leave_quiry lq
      LEFT JOIN apt_users au ON au.id = lq.user_id
      WHERE lq.team_id = ? AND lq.org_id = ?
      ORDER BY lq.created_at DESC
      LIMIT 80
      `,
      [team_id, org_id],
    );

    const leave_queries = Array.isArray(leaveQueries)
      ? leaveQueries.map((query) => ({
          id: query.id,
          user_id: query.user_id,
          user_name: query.user_name,
          user_email: query.user_email,
          user_phone: query.user_phone ?? null,
          org_id: query.org_id,
          leave_type: query.leave_type,
          start_date: query.start_date,
          end_date: query.end_date,
          reason: query.reason,
          status: query.status,
          team_id: query.team_id,
          created_at: query.created_at,
          updated_at: query.updated_at ?? null,
        }))
      : [];
    const teamIdNum = Number(team_id);
    const filtered = rows.filter((r) => activityRowMatchesTeam(r, teamIdNum));

    const notifications = filtered.slice(0, 50).map((r) => ({
      id: r.id,
      action_type: r.action_type,
      action_reason: r.action_reason,
      created_at: r.created_at,
      performed_by_name: r.performed_by_name,
      affected_user_name: r.affected_user_name,
    }));

    return res.status(200).json({
      success: true,
      message: "Team activity loaded",
      data: {
        notifications,
        leave_queries,
        exit_processes_reports,
      },
    });
  } catch (error) {
    console.error("Error getting team activity feed:", error);

    return res.status(500).json({
      success: false,
      message: "Internal server error",
    });
  }
};

export const get_team_member_exit_process_reports_controller = async (
  req,
  res,
) => {
  try {
    const { org_id } = req;
    const { user_id: manager_id } = req.user;
    const { employee_id } = req.params;

    if (!org_id || !manager_id || !employee_id) {
      return res.status(400).json({
        success: false,
        message:
          "org_id, manager_id and employee_id are required",
      });
    }

    // ---------------------------------------------------
    // GET EXIT PROCESS REPORTS
    // ---------------------------------------------------

    const query = `
      SELECT
        ep.*,

        org.user_id AS member_user_id,

        ut.joined_date AS team_joining_date,
        ut.team_id AS team_id,

        tm.team_name AS team_name,
        tm.admin_id AS team_admin_id,

        hq.id AS handover_query_id,
        hq.asset_id,
        hq.custom_task_name,
        hq.handover_status,
        hq.remarks,
        hq.handover_date,
        hq.created_at AS handover_created_at,

        user.user_name AS employee_name,
        user.user_email AS employee_email,
        user.user_phone AS employee_phone

      FROM employee_exit_process ep

      INNER JOIN apt_org_members org
      ON org.org_id = ep.org_id
      AND org.user_id = ep.employee_id

      INNER JOIN team_members ut
      ON ut.user_id = ep.employee_id
      AND ut.org_id = ep.org_id
      AND ut.team_id = ep.team_id

      INNER JOIN org_teams tm
      ON tm.id = ut.team_id
      AND tm.org_id = ut.org_id

      LEFT JOIN handover_query hq
      ON hq.employee_id = ep.employee_id
      AND hq.org_id = ep.org_id
      AND hq.team_id = ep.team_id

      INNER JOIN apt_users user
      ON user.id = ep.employee_id

      WHERE ep.employee_id = ?
      AND ep.org_id = ?
    `;

    const [rows] = await db
      .promise()
      .query(query, [employee_id, org_id]);

    if (rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Exit process reports not found",
      });
    }

    // ---------------------------------------------------
    // FORMAT RESPONSE
    // ---------------------------------------------------

    const formattedData = {
      exit_process: {
        exit_process_id: rows[0].id,
        employee_id: rows[0].employee_id,
        employee_name: rows[0].employee_name,
        employee_email: rows[0].employee_email,
        employee_phone: rows[0].employee_phone,

        org_id: rows[0].org_id,

        team_id: rows[0].team_id,
        team_name: rows[0].team_name,
        team_admin_id: rows[0].team_admin_id,

        application_status:
          rows[0].application_status,

        response_message:
          rows[0].response_message,

        resolved_at: rows[0].resolved_at,

        created_at: rows[0].created_at,

        updated_at: rows[0].updated_at ?? null,

        action_type: rows[0].action_type ?? null,
        action_reason: rows[0].action_reason ?? null,
        exit_date: rows[0].exit_date ?? null,
        last_working_day: rows[0].last_working_day ?? null,

        team_joining_date:
          rows[0].team_joining_date,
      },

      handover_queries: (() => {
        const byId = new Map();
        for (const item of rows) {
          const hid = item.handover_query_id;
          if (hid == null || byId.has(hid)) continue;
          byId.set(hid, {
            handover_query_id: hid,
            asset_id: item.asset_id ?? null,
            custom_task_name: item.custom_task_name ?? null,
            handover_status: item.handover_status ?? null,
            remarks: item.remarks ?? null,
            handover_date: item.handover_date ?? null,
            created_at: item.handover_created_at ?? null,
          });
        }
        return [...byId.values()];
      })(),
    };

    return res.status(200).json({
      success: true,
      message:
        "Exit process reports fetched successfully",
      data: formattedData,
    });
  } catch (error) {
    console.error(
      "Error getting team member exit process reports:",
      error,
    );

    return res.status(500).json({
      success: false,
      message: "Internal server error",
    });
  }
};
