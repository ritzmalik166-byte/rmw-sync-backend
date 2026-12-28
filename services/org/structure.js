/**
 * Departments, their managers, and the teams and team leads inside them.
 *
 *   HR and admins   everything: departments, managers, who is in which department, every team
 *   Managers        create a department of their own, and arrange the teams, leads and members inside their departments
 *   Everyone else   may only look
 *
 * Rules kept here, whichever page or old endpoint the change comes from:
 *   - a person is in one department, and in one team of that department
 *   - the manager stands above the teams, so is not a member of one
 *   - leaving a team or department also gives up leading a team in it
 * Every change is logged and every admin is told (except about their own changes).
 */
import { pool } from "../../db/connect.js";
import { getSocketIo } from "../../sockets/io.instance.js";
import { workingSql } from "./activity.js";
import { PERSON_COLUMNS, PERSON_FROM, toPerson } from "./people.js";

export const fail = (status, message) => Object.assign(new Error(message), { status });

export const STRUCTURE_ACTIONS = [
  "CREATE_DEPARTMENT", "UPDATE_DEPARTMENT", "DELETE_DEPARTMENT", "SET_DEPARTMENT_MANAGER", "ADD_TO_DEPARTMENT", "REMOVE_FROM_DEPARTMENT",
  "CREATE_ORG_TEAM", "UPDATE_ORG_TEAM", "DELETE_ORG_TEAM", "MOVE_ORG_TEAM", "SET_TEAM_LEAD", "ADD_MEMBER_TO_TEAM", "REMOVE_MEMBER_FROM_TEAM",
];

// ---------------------------------------------------------------- who may do what

/** Read from the database, not the login token, so a removed role stops working at once. */
export async function getAccess(orgId, userId, conn = pool.promise()) {
  const [[me]] = await conn.query(
    `SELECT u.id, u.user_name AS name, o.owner_id = u.id AS is_owner,
       (SELECT GROUP_CONCAT(LOWER(r.role_name)) FROM apt_user_roles ur JOIN apt_roles r ON r.id = ur.role_id AND r.org_id = ur.org_id
         WHERE ur.user_id = u.id AND ur.org_id = om.org_id) AS roles,
       EXISTS (SELECT 1 FROM org_employee_sub_features_access a JOIN apt_sub_features s ON s.id = a.sub_feature_id
                JOIN org_employee_feature_access f ON f.employee_id = a.employee_id AND f.org_id = a.org_id AND f.feature_id = a.feature_id
                WHERE a.employee_id = u.id AND a.org_id = om.org_id AND a.access_permission = 1 AND f.access_permission = 1
                  AND s.sub_feature_path = 'team-management' AND a.feature_access LIKE '%update%') AS granted
     FROM apt_org_members om JOIN apt_users u ON u.id = om.user_id JOIN apt_organizations o ON o.id = om.org_id
     WHERE om.org_id = ? AND om.user_id = ? AND om.is_active = 1`, [orgId, userId]);
  if (!me) throw fail(403, "You are not an active member of this organization");
  const [departments] = await conn.query("SELECT id FROM org_departments WHERE org_id = ? AND manager_id = ?", [orgId, userId]);
  const roles = String(me.roles ?? "").split(",");
  const full = Boolean(me.is_owner) || roles.includes("admin") || roles.includes("hr") || Boolean(me.granted);
  const managed = departments.map((d) => d.id);
  return { user_id: me.id, name: me.name, full, managed, can_create: full || managed.length > 0 || roles.some((r) => /^man(a)?ger$/.test(r.trim())) };
}

// ---------------------------------------------------------------- reading

/** Everyone who is active (activity.js), the departments and the teams. Open to every active member. */
export async function loadStructure(orgId) {
  const db = pool.promise();
  const [[people], [departments], [department_members], [teams], [memberships]] = await Promise.all([
    db.query(`SELECT ${PERSON_COLUMNS} ${PERSON_FROM} AND ${workingSql("u.id", "om.org_id")} ORDER BY u.user_name`, [orgId]),
    db.query("SELECT id, department_name, department_info, manager_id FROM org_departments WHERE org_id = ? ORDER BY department_name", [orgId]),
    db.query("SELECT user_id, department_id FROM org_department_members WHERE org_id = ? ORDER BY joined_at, id", [orgId]),
    db.query("SELECT id, team_name, team_info, admin_id AS lead_id, department_id FROM org_teams WHERE org_id = ? AND archived_at IS NULL ORDER BY team_name", [orgId]),
    db.query("SELECT user_id, team_id FROM team_members WHERE org_id = ? AND leave_date IS NULL ORDER BY joined_date, id", [orgId]),
  ]);
  const shown = new Set(people.map((p) => p.user_id)), listed = (m) => shown.has(m.user_id);
  return { people: people.map(toPerson), departments, department_members: department_members.filter(listed), teams, memberships: memberships.filter(listed) };
}

/** Newest first. HR and admins see every change, a manager the changes in their own departments. */
export async function loadActivity(orgId, userId, { before, by } = {}) {
  const db = pool.promise();
  const access = await getAccess(orgId, userId);
  if (!access.can_create) throw fail(403, "Only HR, admins and managers can see the activity");
  let where = "l.org_id = ? AND l.action_type IN (?)";
  const params = [orgId, STRUCTURE_ACTIONS];
  if (!access.full) {
    if (!access.managed.length) return { items: [], people: [], more: false };
    where += " AND (JSON_VALUE(l.new_value, '$.department_id') IN (?) OR JSON_VALUE(l.old_value, '$.department_id') IN (?))";
    const ids = access.managed.map(String);
    params.push(ids, ids);
  }
  const [people] = await db.query(
    `SELECT u.id AS user_id, u.user_name, COUNT(*) AS changes FROM apt_user_activity_logs l JOIN apt_users u ON u.id = l.performed_by
     WHERE ${where} GROUP BY u.id, u.user_name ORDER BY u.user_name`, params);
  if (Number(before)) { where += " AND l.id < ?"; params.push(Number(before)); }
  if (Number(by)) { where += " AND l.performed_by = ?"; params.push(Number(by)); }
  const [rows] = await db.query(
    `SELECT l.id, l.action_type, l.action_reason AS text, DATE_FORMAT(l.created_at, '%Y-%m-%d %H:%i:%s') AS created_at,
            u.id AS user_id, u.user_name, u.user_image
     FROM apt_user_activity_logs l LEFT JOIN apt_users u ON u.id = l.performed_by
     WHERE ${where} ORDER BY l.id DESC LIMIT 41`, params);
  return { items: rows.slice(0, 40), people, more: rows.length > 40 };
}

// ---------------------------------------------------------------- changing

/** Runs one change: permission data, the change itself, its log and notifications, all in one transaction. */
async function change(orgId, userId, fn) {
  const conn = await pool.promise().getConnection();
  let result;
  try {
    await conn.beginTransaction();
    // one structure change at a time per organization, so two people dragging the same person cannot clash
    await conn.query("SELECT id FROM apt_organizations WHERE id = ? FOR UPDATE", [orgId]);
    const ctx = { conn, orgId, actor: await getAccess(orgId, userId, conn), events: [] };
    result = await fn(ctx);
    await record(ctx);
    await conn.commit();
  } catch (err) {
    await conn.rollback().catch(() => {});
    if (err.code === "ER_DUP_ENTRY") throw fail(409, "That name is already used. Choose another one.");
    throw err;
  } finally {
    conn.release();
  }
  getSocketIo()?.to(`org:${orgId}`).emit("org_structure_updated", { by: Number(userId) });
  return result;
}

const notify = (ctx, userId, title, body, key) => ctx.conn.query(
  `INSERT INTO portal_notifications (org_id, user_id, type, title, body, dedupe_key) VALUES (?, ?, 'structure', ?, ?, ?)
   ON DUPLICATE KEY UPDATE title = VALUES(title), body = VALUES(body), read_at = NULL`,
  [ctx.orgId, userId, title.slice(0, 200), body.slice(0, 600), key]);

async function record(ctx) {
  const { conn, orgId, actor, events } = ctx;
  if (!events.length) return;
  const [admins] = await conn.query(
    `SELECT om.user_id FROM apt_org_members om JOIN apt_organizations o ON o.id = om.org_id
     WHERE om.org_id = ? AND om.is_active = 1 AND om.user_id <> ? AND (o.owner_id = om.user_id OR EXISTS (
       SELECT 1 FROM apt_user_roles ur JOIN apt_roles r ON r.id = ur.role_id AND r.org_id = ur.org_id
        WHERE ur.user_id = om.user_id AND ur.org_id = om.org_id AND LOWER(r.role_name) = 'admin'))`, [orgId, actor.user_id]);
  for (const e of events) {
    const [log] = await conn.query(
      `INSERT INTO apt_user_activity_logs (performed_by, affected_user_id, org_id, action_type, old_value, new_value, action_reason) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [actor.user_id, e.affected ?? null, orgId, e.action, e.old ? JSON.stringify(e.old) : null, JSON.stringify(e.value), e.text]);
    const told = new Set([actor.user_id]);
    // the person concerned gets their own wording, even when they are an admin
    for (const t of e.tell ?? []) {
      if (told.has(t.user_id)) continue;
      told.add(t.user_id);
      await notify(ctx, t.user_id, t.title, `${t.body ?? ""} Changed by ${actor.name}.`.trim(), `structure:${log.insertId}`);
    }
    for (const a of admins) if (!told.has(a.user_id)) await notify(ctx, a.user_id, `${actor.name} changed the company structure`, e.text, `structure:${log.insertId}`);
  }
}

const cleanText = (value, max, label, required = false) => {
  const v = String(value ?? "").trim().replace(/\s+/g, " ");
  if (!v && required) throw fail(400, `${label} is required`);
  if (v.length > max) throw fail(400, `${label} can have at most ${max} characters`);
  return v || null;
};
const toId = (value, label) => {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw fail(400, `${label} is not valid`);
  return n;
};
const names = (people) => (people.length > 3 ? `${people.slice(0, 2).map((p) => p.user_name).join(", ")} and ${people.length - 2} others` : people.map((p) => p.user_name).join(", "));

async function findPeople(ctx, list) {
  if (list != null && !Array.isArray(list)) throw fail(400, "The list of people is not valid");
  const ids = [...new Set((list ?? []).map((i) => toId(i, "Person")))];
  if (!ids.length) return [];
  const [rows] = await ctx.conn.query(
    `SELECT u.id, u.user_name, dm.department_id, d.department_name, d.manager_id FROM apt_org_members om JOIN apt_users u ON u.id = om.user_id
     LEFT JOIN org_department_members dm ON dm.user_id = om.user_id AND dm.org_id = om.org_id LEFT JOIN org_departments d ON d.id = dm.department_id
     WHERE om.org_id = ? AND om.is_active = 1 AND om.user_id IN (?) ORDER BY u.user_name`, [ctx.orgId, ids]);
  if (rows.length !== ids.length) throw fail(400, "One of these people is no longer active in your organization");
  return rows;
}
const findPerson = async (ctx, id) => (await findPeople(ctx, [id]))[0];

async function findDepartment(ctx, id) {
  const [[row]] = await ctx.conn.query("SELECT * FROM org_departments WHERE id = ? AND org_id = ?", [toId(id, "Department"), ctx.orgId]);
  if (!row) throw fail(404, "This department no longer exists");
  return row;
}
async function findTeam(ctx, id) {
  const [[row]] = await ctx.conn.query(
    `SELECT t.*, d.department_name, d.manager_id FROM org_teams t LEFT JOIN org_departments d ON d.id = t.department_id
     WHERE t.id = ? AND t.org_id = ? AND t.archived_at IS NULL`, [toId(id, "Team"), ctx.orgId]);
  if (!row) throw fail(404, "This team no longer exists");
  return row;
}
const mustBeHr = (ctx, what) => { if (!ctx.actor.full) throw fail(403, `Only HR or an admin can ${what}`); };
const mustManage = (ctx, departmentId) => {
  if (!ctx.actor.full && !ctx.actor.managed.includes(departmentId)) throw fail(403, "You can only change your own department");
};

/** Takes people out of department teams (old teams that belong to no department are left alone). */
async function leaveTeams(ctx, ids, { keepTeam = 0, notDepartment = 0 } = {}) {
  if (!ids.length) return;
  const [teams] = await ctx.conn.query(
    `SELECT DISTINCT t.id FROM org_teams t LEFT JOIN team_members tm ON tm.team_id = t.id AND tm.leave_date IS NULL AND tm.user_id IN (?)
     WHERE t.org_id = ? AND t.department_id IS NOT NULL AND t.id <> ? AND t.department_id <> ? AND (tm.id IS NOT NULL OR t.admin_id IN (?))`,
    [ids, ctx.orgId, keepTeam, notDepartment, ids]);
  for (const { id } of teams) await leaveTeam(ctx, id, ids);
}
async function leaveTeam(ctx, teamId, ids) {
  await ctx.conn.query(
    "UPDATE team_members SET leave_date = NOW(), removed_by_id = ?, removed_by_name = ? WHERE team_id = ? AND leave_date IS NULL AND user_id IN (?)",
    [ctx.actor.user_id, ctx.actor.name, teamId, ids]);
  await ctx.conn.query("UPDATE org_teams SET admin_id = NULL WHERE id = ? AND admin_id IN (?)", [teamId, ids]);
  await recount(ctx, teamId);
}
const recount = (ctx, teamId) => ctx.conn.query(
  "UPDATE org_teams SET total_number_of_members = (SELECT COUNT(*) FROM team_members WHERE team_id = ? AND leave_date IS NULL) WHERE id = ?", [teamId, teamId]);

/** Puts people in a department. Returns those who were not in it yet. */
async function enterDepartment(ctx, department, people) {
  const moving = people.filter((p) => p.department_id !== department.id);
  const manager = moving.find((p) => p.department_id && p.manager_id === p.id);
  if (manager) throw fail(409, `${manager.user_name} manages ${manager.department_name}. Choose another manager for it first.`);
  if (!moving.length) return moving;
  await leaveTeams(ctx, moving.map((p) => p.id), { notDepartment: department.id });
  await ctx.conn.query(
    `INSERT INTO org_department_members (org_id, department_id, user_id, added_by) VALUES ?
     ON DUPLICATE KEY UPDATE department_id = VALUES(department_id), added_by = VALUES(added_by), joined_at = CURRENT_TIMESTAMP`,
    [moving.map((p) => [ctx.orgId, department.id, p.id, ctx.actor.user_id])]);
  return moving;
}

async function changeManager(ctx, department, managerId) {
  if (managerId === department.manager_id) return;
  const person = managerId ? await findPerson(ctx, managerId) : null;
  if (person) {
    // someone who already manages their own department may run a second one without leaving the first
    if (!(person.department_id && person.manager_id === person.id)) await enterDepartment(ctx, department, [person]);
    const [own] = await ctx.conn.query("SELECT id FROM org_teams WHERE org_id = ? AND department_id = ?", [ctx.orgId, department.id]);
    for (const t of own) await leaveTeam(ctx, t.id, [person.id]);
  }
  await ctx.conn.query("UPDATE org_departments SET manager_id = ? WHERE id = ?", [managerId, department.id]);
  ctx.events.push({
    action: "SET_DEPARTMENT_MANAGER", affected: managerId ?? department.manager_id, old: { department_id: department.id, manager_id: department.manager_id },
    value: { department_id: department.id, manager_id: managerId },
    text: person ? `Made ${person.user_name} the manager of ${department.department_name}` : `Removed the manager of ${department.department_name}`,
    tell: [
      ...(person ? [{ user_id: person.id, title: `You now manage ${department.department_name}`, body: "You are the reporting manager of this department and can create its teams." }] : []),
      ...(department.manager_id ? [{ user_id: department.manager_id, title: `You no longer manage ${department.department_name}` }] : []),
    ],
  });
}

const joinedDepartment = (department, people) => people.map((p) => ({ user_id: p.id, title: `You are now in ${department.department_name}` }));

export const createDepartment = (orgId, userId, input) => change(orgId, userId, async (ctx) => {
  const { actor, conn } = ctx;
  if (!actor.can_create) throw fail(403, "Only HR, admins and managers can create a department");
  const name = cleanText(input.name, 100, "Department name", true), info = cleanText(input.info, 300, "Description");
  let managerId = input.manager_id ? toId(input.manager_id, "Manager") : null;
  if (!actor.full) {
    if ((managerId && managerId !== actor.user_id) || input.member_ids?.length) throw fail(403, "HR decides who manages and who joins a department. You will be the manager of this one.");
    managerId = actor.user_id;
  }
  const members = await findPeople(ctx, input.member_ids);
  const [{ insertId }] = await conn.query("INSERT INTO org_departments (org_id, department_name, department_info, created_by) VALUES (?, ?, ?, ?)", [orgId, name, info, actor.user_id]);
  const department = await findDepartment(ctx, insertId);
  const joined = await enterDepartment(ctx, department, members.filter((p) => p.id !== managerId));
  ctx.events.push({
    action: "CREATE_DEPARTMENT", value: { department_id: insertId, name, members: joined.map((p) => p.id) },
    text: `Created the department ${name}${joined.length ? ` with ${names(joined)}` : ""}`, tell: joinedDepartment(department, joined),
  });
  if (managerId) await changeManager(ctx, department, managerId);
  return { id: insertId };
});

export const updateDepartment = (orgId, userId, id, input) => change(orgId, userId, async (ctx) => {
  const department = await findDepartment(ctx, id);
  mustManage(ctx, department.id);
  const name = input.name === undefined ? department.department_name : cleanText(input.name, 100, "Department name", true);
  const info = input.info === undefined ? department.department_info : cleanText(input.info, 300, "Description");
  if (name !== department.department_name || info !== department.department_info) {
    await ctx.conn.query("UPDATE org_departments SET department_name = ?, department_info = ? WHERE id = ?", [name, info, department.id]);
    ctx.events.push({
      action: "UPDATE_DEPARTMENT", old: { department_id: department.id, name: department.department_name, info: department.department_info }, value: { department_id: department.id, name, info },
      text: name !== department.department_name ? `Renamed the department ${department.department_name} to ${name}` : `Changed the description of ${name}`,
    });
  }
  if (input.manager_id !== undefined) {
    const managerId = input.manager_id ? toId(input.manager_id, "Manager") : null;
    if (managerId !== department.manager_id) mustBeHr(ctx, "choose the manager of a department");
    await changeManager(ctx, { ...department, department_name: name }, managerId);
  }
});

export const deleteDepartment = (orgId, userId, id) => change(orgId, userId, async (ctx) => {
  mustBeHr(ctx, "delete a department");
  const department = await findDepartment(ctx, id);
  const [[{ teams }]] = await ctx.conn.query("SELECT COUNT(*) AS teams FROM org_teams WHERE department_id = ?", [department.id]);
  if (teams) throw fail(409, `${department.department_name} still has ${teams} team${teams === 1 ? "" : "s"}. Move or delete ${teams === 1 ? "it" : "them"} first.`);
  await ctx.conn.query("DELETE FROM org_departments WHERE id = ?", [department.id]);
  ctx.events.push({
    action: "DELETE_DEPARTMENT", old: { department_id: department.id, name: department.department_name, manager_id: department.manager_id }, value: { department_id: department.id },
    text: `Deleted the department ${department.department_name}`,
    tell: department.manager_id ? [{ user_id: department.manager_id, title: `The department ${department.department_name} was deleted` }] : [],
  });
});

export const addToDepartment = (orgId, userId, id, list) => change(orgId, userId, async (ctx) => {
  mustBeHr(ctx, "move people between departments");
  const department = await findDepartment(ctx, id);
  const people = await findPeople(ctx, list);
  if (!people.length) throw fail(400, "Choose at least one person");
  const joined = await enterDepartment(ctx, department, people);
  if (!joined.length) return;
  ctx.events.push({
    action: "ADD_TO_DEPARTMENT", affected: joined.length === 1 ? joined[0].id : null, value: { department_id: department.id, members: joined.map((p) => p.id) },
    old: { from: joined.map((p) => ({ user_id: p.id, department_id: p.department_id })) },
    text: `Added ${names(joined)} to ${department.department_name}`,
    tell: [...joinedDepartment(department, joined), ...(department.manager_id ? [{ user_id: department.manager_id, title: `${names(joined)} joined ${department.department_name}` }] : [])],
  });
});

export const removeFromDepartment = (orgId, userId, id, personId) => change(orgId, userId, async (ctx) => {
  mustBeHr(ctx, "remove people from a department");
  const department = await findDepartment(ctx, id);
  const person = await findPerson(ctx, personId);
  if (person.department_id !== department.id) throw fail(409, `${person.user_name} is not in ${department.department_name}`);
  if (department.manager_id === person.id) throw fail(409, `${person.user_name} manages ${department.department_name}. Choose another manager first.`);
  await leaveTeams(ctx, [person.id]);
  await ctx.conn.query("DELETE FROM org_department_members WHERE org_id = ? AND user_id = ?", [orgId, person.id]);
  ctx.events.push({
    action: "REMOVE_FROM_DEPARTMENT", affected: person.id, value: { department_id: department.id, user_id: person.id }, text: `Removed ${person.user_name} from ${department.department_name}`,
    tell: [{ user_id: person.id, title: `You are no longer in ${department.department_name}` }],
  });
});

/** Puts people in a team and out of any other team of a department. Returns those who were not in it yet. */
async function enterTeam(ctx, team, people) {
  if (!people.length) return [];
  if (team.department_id) {
    const manager = people.find((p) => p.id === team.manager_id);
    if (manager) throw fail(409, `${manager.user_name} manages ${team.department_name}, so stands above its teams`);
    const outside = people.filter((p) => p.department_id !== team.department_id);
    if (outside.length && !ctx.actor.full) throw fail(403, `${names(outside)} ${outside.length === 1 ? "is" : "are"} not in ${team.department_name}. HR can add them.`);
    await enterDepartment(ctx, { id: team.department_id }, people);
    await leaveTeams(ctx, people.map((p) => p.id), { keepTeam: team.id });
  }
  const [already] = await ctx.conn.query("SELECT user_id FROM team_members WHERE team_id = ? AND leave_date IS NULL", [team.id]);
  const inside = new Set(already.map((m) => m.user_id));
  const joined = people.filter((p) => !inside.has(p.id));
  if (joined.length) {
    await ctx.conn.query(
      `INSERT INTO team_members (user_id, team_id, org_id, joined_date, added_by_id, added_by_name) VALUES ?
       ON DUPLICATE KEY UPDATE joined_date = VALUES(joined_date), leave_date = NULL, added_by_id = VALUES(added_by_id), added_by_name = VALUES(added_by_name), removed_by_id = NULL, removed_by_name = NULL`,
      [joined.map((p) => [p.id, team.id, ctx.orgId, new Date(), ctx.actor.user_id, ctx.actor.name])]);
    await recount(ctx, team.id);
  }
  return joined;
}

async function changeLead(ctx, team, leadId) {
  if (leadId === team.admin_id) return;
  const person = leadId ? await findPerson(ctx, leadId) : null;
  if (person) await enterTeam(ctx, team, [person]);
  await ctx.conn.query("UPDATE org_teams SET admin_id = ? WHERE id = ?", [leadId, team.id]);
  ctx.events.push({
    action: "SET_TEAM_LEAD", affected: leadId ?? team.admin_id, old: { team_id: team.id, lead_id: team.admin_id }, value: { department_id: team.department_id, team_id: team.id, lead_id: leadId },
    text: person ? `Made ${person.user_name} the lead of ${team.team_name}` : `Removed the lead of ${team.team_name}`,
    tell: [
      ...(person ? [{ user_id: person.id, title: `You now lead ${team.team_name}` }] : []),
      ...(team.admin_id ? [{ user_id: team.admin_id, title: `You no longer lead ${team.team_name}` }] : []),
    ],
  });
}

const joinedTeam = (team, people) => people.map((p) => ({ user_id: p.id, title: `You are now in the team ${team.team_name}` }));

export const createTeam = (orgId, userId, input) => change(orgId, userId, async (ctx) => {
  const department = await findDepartment(ctx, input.department_id);
  mustManage(ctx, department.id);
  const name = cleanText(input.name, 150, "Team name", true), info = cleanText(input.info, 350, "Description");
  const leadId = input.lead_id ? toId(input.lead_id, "Team lead") : null;
  const members = await findPeople(ctx, input.member_ids);
  const [{ insertId }] = await ctx.conn.query(
    "INSERT INTO org_teams (org_id, department_id, created_by, team_name, team_info, total_number_of_members) VALUES (?, ?, ?, ?, ?, 0)",
    [orgId, department.id, ctx.actor.user_id, name, info]);
  const team = await findTeam(ctx, insertId);
  const joined = await enterTeam(ctx, team, members.filter((p) => p.id !== leadId));
  ctx.events.push({
    action: "CREATE_ORG_TEAM", value: { department_id: department.id, team_id: insertId, name, members: joined.map((p) => p.id) },
    text: `Created the team ${name} in ${department.department_name}${joined.length ? ` with ${names(joined)}` : ""}`, tell: joinedTeam(team, joined),
  });
  if (leadId) await changeLead(ctx, team, leadId);
  return { id: insertId };
});

export const updateTeam = (orgId, userId, id, input) => change(orgId, userId, async (ctx) => {
  const { conn } = ctx;
  let team = await findTeam(ctx, id);
  mustManage(ctx, team.department_id);
  const name = input.name === undefined ? team.team_name : cleanText(input.name, 150, "Team name", true);
  const info = input.info === undefined ? team.team_info : cleanText(input.info, 350, "Description");
  if (name !== team.team_name || info !== team.team_info) {
    await conn.query("UPDATE org_teams SET team_name = ?, team_info = ? WHERE id = ?", [name, info, team.id]);
    ctx.events.push({
      action: "UPDATE_ORG_TEAM", old: { team_id: team.id, name: team.team_name, info: team.team_info }, value: { department_id: team.department_id, team_id: team.id, name, info },
      text: name !== team.team_name ? `Renamed the team ${team.team_name} to ${name}` : `Changed the description of ${name}`,
    });
    team = await findTeam(ctx, id);
  }
  if (input.department_id !== undefined && Number(input.department_id) !== team.department_id) {
    mustBeHr(ctx, "move a team to another department");
    const department = await findDepartment(ctx, input.department_id);
    const [rows] = await conn.query(
      `SELECT tm.user_id FROM team_members tm JOIN apt_org_members om ON om.user_id = tm.user_id AND om.org_id = tm.org_id AND om.is_active = 1
       WHERE tm.team_id = ? AND tm.leave_date IS NULL`, [team.id]);
    await conn.query("UPDATE org_teams SET department_id = ? WHERE id = ?", [department.id, team.id]);
    const all = await findPeople(ctx, rows.map((r) => r.user_id));
    if (all.some((p) => p.id === department.manager_id)) await leaveTeam(ctx, team.id, [department.manager_id]);
    const people = all.filter((p) => p.id !== department.manager_id);
    await enterDepartment(ctx, department, people);
    await leaveTeams(ctx, people.map((p) => p.id), { keepTeam: team.id });
    ctx.events.push({
      action: "MOVE_ORG_TEAM", old: { department_id: team.department_id, team_id: team.id }, value: { department_id: department.id, team_id: team.id },
      text: `Moved the team ${team.team_name} to ${department.department_name}`,
      tell: [...people.map((p) => ({ user_id: p.id, title: `Your team ${team.team_name} is now in ${department.department_name}` })), ...(department.manager_id ? [{ user_id: department.manager_id, title: `The team ${team.team_name} joined ${department.department_name}` }] : [])],
    });
    team = await findTeam(ctx, id);
  }
  if (input.lead_id !== undefined) await changeLead(ctx, team, input.lead_id ? toId(input.lead_id, "Team lead") : null);
});

/** The team row stays (leave requests and tasks point at it) but is hidden everywhere and has no members. */
export const deleteTeam = (orgId, userId, id) => change(orgId, userId, async (ctx) => {
  const team = await findTeam(ctx, id);
  mustManage(ctx, team.department_id);
  const [rows] = await ctx.conn.query("SELECT user_id FROM team_members WHERE team_id = ? AND leave_date IS NULL", [team.id]);
  if (rows.length) await leaveTeam(ctx, team.id, rows.map((r) => r.user_id));
  await ctx.conn.query("UPDATE org_teams SET archived_at = NOW(), department_id = NULL, admin_id = NULL WHERE id = ?", [team.id]);
  ctx.events.push({
    action: "DELETE_ORG_TEAM", old: { department_id: team.department_id, team_id: team.id, name: team.team_name, lead_id: team.admin_id, members: rows.map((r) => r.user_id) }, value: { department_id: team.department_id, team_id: team.id },
    text: `Deleted the team ${team.team_name}${team.department_name ? ` in ${team.department_name}` : ""}`,
    tell: rows.map((r) => ({ user_id: r.user_id, title: `Your team ${team.team_name} was closed` })),
  });
});

export const addToTeam = (orgId, userId, id, list) => change(orgId, userId, async (ctx) => {
  const team = await findTeam(ctx, id);
  mustManage(ctx, team.department_id);
  const people = await findPeople(ctx, list);
  if (!people.length) throw fail(400, "Choose at least one person");
  const joined = await enterTeam(ctx, team, people);
  if (!joined.length) return;
  ctx.events.push({
    action: "ADD_MEMBER_TO_TEAM", affected: joined.length === 1 ? joined[0].id : null, value: { department_id: team.department_id, team_id: team.id, members: joined.map((p) => p.id) },
    text: `Added ${names(joined)} to the team ${team.team_name}`,
    tell: [...joinedTeam(team, joined), ...(team.admin_id ? [{ user_id: team.admin_id, title: `${names(joined)} joined ${team.team_name}` }] : [])],
  });
});

export const removeFromTeam = (orgId, userId, id, personId) => change(orgId, userId, async (ctx) => {
  const team = await findTeam(ctx, id);
  mustManage(ctx, team.department_id);
  const [[person]] = await ctx.conn.query(
    "SELECT u.id, u.user_name FROM team_members tm JOIN apt_users u ON u.id = tm.user_id WHERE tm.team_id = ? AND tm.user_id = ? AND tm.leave_date IS NULL", [team.id, toId(personId, "Person")]);
  if (!person) throw fail(409, `This person is not in ${team.team_name}`);
  await leaveTeam(ctx, team.id, [person.id]);
  ctx.events.push({
    action: "REMOVE_MEMBER_FROM_TEAM", affected: person.id, value: { department_id: team.department_id, team_id: team.id, user_id: person.id },
    text: `Removed ${person.user_name} from the team ${team.team_name}`, tell: [{ user_id: person.id, title: `You are no longer in the team ${team.team_name}` }],
  });
});
