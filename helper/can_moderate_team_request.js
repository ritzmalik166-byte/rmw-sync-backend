import user_role_checker from "./user_role_checker.js";
import check_team_lead from "./check_team_lead.js";

/** HR can always act; otherwise the manager of the person's department, or the lead of this team. */
export async function canModerateTeamScopedRequest(
  connection,
  action_user_id,
  org_id,
  { employee_id, team_id } = {},
) {
  const isHr = await user_role_checker(connection, action_user_id, org_id, "hr");
  if (isHr) return true;
  if (employee_id == null) return false;
  const [manager] = await connection.query(
    "SELECT 1 FROM org_reporting_lines WHERE org_id = ? AND user_id = ? AND manager_id = ? AND kind = 'department_manager' LIMIT 1",
    [org_id, employee_id, action_user_id],
  );
  if (manager.length > 0) return true;
  if (team_id == null) return false;
  return check_team_lead(
    connection,
    employee_id,
    action_user_id,
    org_id,
    team_id,
  );
}

export async function canModerateOrgWideAsHr(
  connection,
  action_user_id,
  org_id,
) {
  return user_role_checker(connection, action_user_id, org_id, "hr");
}
