/**
 * Who counts as an active employee: anyone who punched in on or after ACTIVE_SINCE. Everybody else is inactive.
 * The owner and admins do not punch in and always count as active.
 *
 * This is not `apt_org_members.is_active`: that one is switched off when somebody leaves, and then they cannot sign in.
 * An inactive person here can still sign in, and is active again from their next punch.
 *
 *   lists of employees     send `working` with every person, and the apps show active and inactive people on separate tabs
 *   sensitive pages        (feature access, roles, dashboards) and pickers leave inactive people out completely, and changes to them are refused
 *   office IPs             keep them, on their own tab: somebody who marks attendance online needs a network before the first punch
 */
import { pool } from "../../db/connect.js";

export const ACTIVE_SINCE = "2026-11-01";

/** SQL condition. `user` and `org` are column names from the surrounding query. */
export const workingSql = (user, org) => `(
  EXISTS (SELECT 1 FROM attendance wk_a WHERE wk_a.user_id = ${user} AND wk_a.org_id = ${org} AND wk_a.check_in IS NOT NULL AND wk_a.attendance_date >= '${ACTIVE_SINCE}')
  OR EXISTS (SELECT 1 FROM apt_organizations wk_o WHERE wk_o.id = ${org} AND wk_o.owner_id = ${user})
  OR EXISTS (SELECT 1 FROM apt_user_roles wk_u JOIN apt_roles wk_r ON wk_r.id = wk_u.role_id
              WHERE wk_u.user_id = ${user} AND wk_u.org_id = ${org} AND LOWER(wk_r.role_name) = 'admin'))`;

/** The ids of all active employees. */
export async function workingIds(orgId, conn = pool.promise()) {
  const [rows] = await conn.query(`SELECT om.user_id FROM apt_org_members om WHERE om.org_id = ? AND om.is_active = 1 AND ${workingSql("om.user_id", "om.org_id")}`, [orgId]);
  return new Set(rows.map((r) => Number(r.user_id)));
}

export async function isWorking(orgId, userId, conn = pool.promise()) {
  const [rows] = await conn.query(
    `SELECT om.user_id FROM apt_org_members om WHERE om.org_id = ? AND om.user_id = ? AND om.is_active = 1 AND ${workingSql("om.user_id", "om.org_id")} LIMIT 1`, [orgId, Number(userId) || 0]);
  return rows.length > 0;
}
