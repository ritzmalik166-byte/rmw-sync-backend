import { pool } from "../../db/connect.js";
import { ACTIONS, FINAL_ROLE, LEVEL, applicantKind, currentDecision, leaveStatusOf, needsRemark, reviewerTurn } from "../../services/leave/approvalRules.js";
import { getApplicantKind, getRoleHolders, getRoleNames, hrPlaceSql, managesSql } from "../../services/leave/leavePeople.js";
import { deductEmployeeLeaveBalances, refundEmployeeLeaveBalances } from "../../services/leave/leaveBalance.js";

const fail = (status, message) => Object.assign(new Error(message), { status });
const ROLE_LABEL = { reporting_manager: "Reporting manager", hr: "HR", admin: "Admin" };

const REVIEW_COLUMNS = `lr.id, lr.leave_query_id, lr.reviewer_id, lr.query_status, lr.approval_role, lr.approval_role_id, lr.review_comment, lr.reviewed_at,
  u.user_name AS reviewer_name, u.user_email AS reviewer_email`;

async function reviewsOf(conn, leaveIds) {
  const [rows] = await conn.query(
    `SELECT ${REVIEW_COLUMNS} FROM leave_reviewer lr JOIN apt_users u ON u.id = lr.reviewer_id WHERE lr.leave_query_id IN (?) ORDER BY lr.id`, [leaveIds]);
  const by = new Map(leaveIds.map((id) => [id, []]));
  for (const r of rows) by.get(r.leave_query_id)?.push(r);
  return by;
}

/**
 * Every leave request this person may see, newest first. HR and admin see the whole organization; a manager or team lead
 * sees their people plus whatever was sent to them; anyone else sees only what was sent to them.
 */
export const get_managed_leaves = async (req, res) => {
  const conn = pool.promise();
  const me = req.user.user_id, org = req.org_id;
  try {
    const roles = await getRoleNames(conn, me, org);
    const wide = roles.includes("hr") || roles.includes("admin");
    const [[{ today, people }]] = await conn.query(
      "SELECT DATE_FORMAT(CURDATE(), '%Y-%m-%d') AS today, (SELECT COUNT(*) FROM org_reporting_lines WHERE org_id = ? AND manager_id = ?) AS people", [org, me]);
    const [leaves] = await conn.query(
      `SELECT el.id, el.user_id, el.leave_type_id, COALESCE(lt.leave_type_name, 'Unpaid Leave') AS leave_type_name, el.leave_duration, el.session_info, el.reason, el.leave_status,
              DATE_FORMAT(el.start_date, '%Y-%m-%d') AS start_date, DATE_FORMAT(COALESCE(el.end_date, el.start_date), '%Y-%m-%d') AS end_date, el.leave_days, el.created_at,
              u.user_name AS employee_name, u.user_email AS employee_email, u.user_phone AS employee_phone, u.user_image AS employee_image,
              (SELECT m.emp_code FROM apt_org_members m WHERE m.user_id = el.user_id AND m.org_id = el.org_id LIMIT 1) AS emp_code,
              (SELECT GROUP_CONCAT(DISTINCT r.role_name) FROM apt_user_roles ur JOIN apt_roles r ON r.id = ur.role_id WHERE ur.user_id = el.user_id AND ur.org_id = el.org_id) AS role_names,
              ${managesSql("el.user_id", "el.org_id")} AS manages, ${hrPlaceSql("el.user_id", "el.org_id")} AS hr_place,
              (SELECT GROUP_CONCAT(DISTINCT t.team_name ORDER BY t.team_name SEPARATOR ', ') FROM team_members tm JOIN org_teams t ON t.id = tm.team_id
                WHERE tm.user_id = el.user_id AND tm.org_id = el.org_id AND tm.leave_date IS NULL) AS team_name
       FROM employee_leave el
       JOIN apt_users u ON u.id = el.user_id
       LEFT JOIN leave_types lt ON lt.id = el.leave_type_id AND lt.org_id = el.org_id
       WHERE el.org_id = ? ${wide ? "" : `AND el.user_id <> ? AND (
         EXISTS (SELECT 1 FROM leave_reviewer lr WHERE lr.leave_query_id = el.id AND lr.reviewer_id = ?)
         OR EXISTS (SELECT 1 FROM org_reporting_lines l WHERE l.user_id = el.user_id AND l.org_id = el.org_id AND l.manager_id = ?))`}
       ORDER BY el.created_at DESC, el.id DESC`, wide ? [org] : [org, me, me, me]);

    const reviews = leaves.length ? await reviewsOf(conn, leaves.map((l) => l.id)) : new Map();
    const result = leaves.map(({ role_names, manages, hr_place, ...l }) => {
      const list = reviews.get(l.id);
      const kind = applicantKind(String(role_names ?? "").split(","), Boolean(manages), hr_place);
      const by = l.leave_status === "pending" ? null : currentDecision(list);
      const turn = reviewerTurn({ viewerId: me, viewerRoles: roles, applicantId: l.user_id, kind, reviews: list });
      return {
        ...l, leave_days: Number(l.leave_days), applicant_kind: kind, final_role: FINAL_ROLE[kind], reviewers_info: list, my_turn: turn,
        decision: by && { by: by.reviewer_name, role: by.approval_role, comment: by.review_comment, at: by.reviewed_at },
      };
    });
    // who a regularization request can be sent on to
    const seniors = (await Promise.all(["hr", "admin"].map((r) => getRoleHolders(conn, org, r)))).flat()
      .filter((p, i, all) => Number(p.reviewer_id) !== Number(me) && all.findIndex((x) => x.reviewer_id === p.reviewer_id) === i)
      .map((p) => ({ id: p.reviewer_id, name: p.reviewer_name, role: p.approval_role }));
    return res.json({ result, today, seniors, viewer: { scope: wide ? "organization" : "team", leads_team: people > 0 } });
  } catch (error) {
    console.error("get_managed_leaves:", error);
    return res.status(500).json({ message: "Could not load the leave requests" });
  }
};

/** Approve, reject or forward one request. The leave row is locked first, so two reviewers can never both change it. */
export const perform_leave_review = async (req, res) => {
  const me = req.user.user_id, org = req.org_id;
  const leaveId = Number(req.body.leave_id), action = req.body.action, remark = String(req.body.review_comment ?? "").trim().slice(0, 1000);
  let conn;
  try {
    if (!Number.isInteger(leaveId) || leaveId <= 0) throw fail(400, "Valid leave ID is required");
    if (!ACTIONS.includes(action)) throw fail(400, "Action must be approved, rejected or forwarded");
    conn = await pool.promise().getConnection();
    await conn.beginTransaction();

    const [[leave]] = await conn.query("SELECT * FROM employee_leave WHERE id = ? AND org_id = ? FOR UPDATE", [leaveId, org]);
    if (!leave) throw fail(404, "Leave not found");
    const viewerRoles = await getRoleNames(conn, me, org);
    const kind = await getApplicantKind(conn, leave.user_id, org);
    const list = (await reviewsOf(conn, [leaveId])).get(leaveId);
    const turn = reviewerTurn({ viewerId: me, viewerRoles, applicantId: leave.user_id, kind, reviews: list });
    if (!turn) {
      const top = list.filter((r) => r.query_status !== "pending").sort((a, b) => LEVEL[b.approval_role] - LEVEL[a.approval_role])[0];
      throw top ? fail(409, `${ROLE_LABEL[top.approval_role]} has already ${top.query_status} this request`) : fail(403, "You cannot review this leave request");
    }
    if (!turn.actions.includes(action)) throw fail(400, "There is nobody above you to forward this to");
    if (needsRemark(turn, action) && !remark) throw fail(400, "Please add a remark");

    if (action === "forwarded") {
      const targets = (await getRoleHolders(conn, org, turn.forward_to)).filter((p) => Number(p.reviewer_id) !== Number(leave.user_id) && Number(p.reviewer_id) !== Number(me));
      if (!targets.length) throw fail(400, `There is no ${ROLE_LABEL[turn.forward_to]} to forward this to`);
      for (const t of targets) {
        if (list.some((r) => Number(r.reviewer_id) === Number(t.reviewer_id) && r.approval_role === turn.forward_to)) continue;
        await conn.query("INSERT INTO leave_reviewer (leave_query_id, reviewer_id, approval_role, approval_role_id) VALUES (?, ?, ?, ?)", [leaveId, t.reviewer_id, turn.forward_to, t.approval_role_id]);
      }
    }

    let mine = list.find((r) => Number(r.reviewer_id) === Number(me) && r.approval_role === turn.role);
    if (mine) await conn.query("UPDATE leave_reviewer SET query_status = ?, review_comment = ?, reviewed_at = NOW() WHERE id = ?", [action, remark || null, mine.id]);
    else {
      const holder = (await getRoleHolders(conn, org, turn.role)).find((p) => Number(p.reviewer_id) === Number(me));
      if (!holder) throw fail(403, "You cannot review this leave request");
      await conn.query("INSERT INTO leave_reviewer (leave_query_id, reviewer_id, approval_role, approval_role_id, query_status, review_comment, reviewed_at) VALUES (?, ?, ?, ?, ?, ?, NOW())",
        [leaveId, me, turn.role, holder.approval_role_id, action, remark || null]);
      mine = { reviewer_id: me, approval_role: turn.role };
      list.push(mine);
    }
    mine.query_status = action;

    // the balance moves only when the outcome changes, so HR confirming a manager's approval never charges twice
    const was = leave.leave_status, now = leaveStatusOf(list);
    if (now !== was) {
      let days = null, period = null;
      if (now === "approved") {
        const taken = await deductEmployeeLeaveBalances(conn, leave);
        if (!taken.success) throw fail(400, taken.message);
        days = taken.days; period = taken.period;
      } else if (was === "approved") await refundEmployeeLeaveBalances(conn, leave);
      await conn.query("UPDATE employee_leave SET leave_status = ?, balance_days = ?, balance_period = ? WHERE id = ?", [now, days, period, leaveId]);
    }
    if (action === "forwarded") {
      const to = ROLE_LABEL[turn.forward_to];
      await conn.query(
        `INSERT INTO portal_notifications (org_id, user_id, type, title, body, dedupe_key) VALUES (?, ?, 'leave_forwarded', ?, ?, ?)
         ON DUPLICATE KEY UPDATE read_at = NULL, title = VALUES(title), body = VALUES(body)`,
        [org, leave.user_id, `Your leave was sent to ${to}`, `${ROLE_LABEL[turn.role]} forwarded your request to ${to}: ${remark}`.slice(0, 600), `leave-forwarded:${leaveId}:${turn.role}`]);
    }
    await conn.commit();
    return res.json({ message: action === "forwarded" ? `Forwarded to ${ROLE_LABEL[turn.forward_to]}` : `Leave ${action}`, leave_status: now });
  } catch (error) {
    if (conn) await conn.rollback().catch(() => {});
    if (!error.status) console.error("perform_leave_review:", error);
    return res.status(error.status ?? 500).json({ message: error.status ? error.message : "Could not save the decision" });
  } finally {
    conn?.release();
  }
};
