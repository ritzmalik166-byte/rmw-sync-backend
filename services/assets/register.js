/**
 * The company's asset register: what it owns, who has it, and moving items between people.
 * Every function takes the caller's connection, so one request is saved completely or not at all.
 */
import { workingSql } from "../org/activity.js";
import { ASSET_CONDITIONS, ASSET_TYPES } from "../../db/ensureAssetSchema.js";

export const fail = (status, message) => Object.assign(new Error(message), { status });
export const dt = (col, as = col.split(".").pop()) => `DATE_FORMAT(${col}, '%Y-%m-%d %H:%i:%s') AS ${as}`;
/** A row of employee_assets that is still with its employee (alias a). */
export const HELD = "a.is_returned = 0 AND a.asset_status = 'active'";
export const SOFTWARE_TYPES = ["software", "email"];
export const kindOf = (type) => (SOFTWARE_TYPES.includes(type) ? "software" : "hardware");

export const text = (value, max, label, required = true) => {
  const v = String(value ?? "").trim();
  if (!v && required) throw fail(400, `${label} is required`);
  if (v.length > max) throw fail(400, `${label} must be ${max} characters or less`);
  return v || null;
};

export async function notifyAsset(conn, orgId, userId, { key, title, body, type = "asset" }) {
  await conn.query(
    `INSERT INTO portal_notifications (org_id, user_id, type, title, body, dedupe_key) VALUES (?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE title = VALUES(title), body = VALUES(body), read_at = NULL`,
    [orgId, userId, type, title.slice(0, 200), body.slice(0, 600), key]);
}

export const logActivity = (conn, by, affected, orgId, action, value, reason) => conn.query(
  `INSERT INTO apt_user_activity_logs (performed_by, affected_user_id, org_id, action_type, old_value, new_value, action_reason)
   VALUES (?, ?, ?, ?, NULL, ?, ?)`, [by, affected, orgId, action, JSON.stringify(value), reason]);

// The exit screens also take assets back without touching the register, so the state is read from the last person who had the item
// unless someone set it by hand after that.
const ITEM_SQL = `
  SELECT c.id, c.asset_kind, c.asset_type, c.asset_name, c.serial_number, c.asset_condition, c.asset_image_url, c.notes,
         DATE_FORMAT(c.purchased_on, '%Y-%m-%d') AS purchased_on, DATE_FORMAT(c.expires_on, '%Y-%m-%d') AS expires_on, ${dt("c.created_at")},
         h.id AS assignment_id, h.employee_id AS holder_id, u.user_name AS holder_name, u.user_image AS holder_image,
         ${dt("COALESCE(h.handover_date_time, h.created_at)", "assigned_at")}, pu.user_name AS last_holder_name,
         CASE WHEN h.id IS NOT NULL THEN 'assigned'
              WHEN l.asset_status = 'damaged' AND l.id > COALESCE(c.status_after, 0) THEN 'repair'
              WHEN l.asset_status = 'lost' AND l.id > COALESCE(c.status_after, 0) THEN 'lost'
              ELSE c.stock_status END AS status
  FROM company_assets c
  LEFT JOIN employee_assets h ON h.id = (SELECT MAX(a.id) FROM employee_assets a WHERE a.company_asset_id = c.id AND ${HELD})
  LEFT JOIN employee_assets l ON l.id = (SELECT MAX(a.id) FROM employee_assets a WHERE a.company_asset_id = c.id AND NOT (${HELD}))
  LEFT JOIN apt_users u ON u.id = h.employee_id
  LEFT JOIN apt_users pu ON pu.id = l.employee_id`;

export const listItems = async (conn, orgId) => (await conn.query(`${ITEM_SQL} WHERE c.org_id = ? ORDER BY c.id DESC`, [orgId]))[0];

/** Everyone who can be given an asset, with how many they have. */
export const listPeople = async (conn, orgId) => (await conn.query(
  `SELECT u.id, u.user_name AS name, u.user_image AS image, m.emp_code AS code,
          (SELECT GROUP_CONCAT(DISTINCT r.role_name ORDER BY r.role_name SEPARATOR ', ') FROM apt_user_roles ur JOIN apt_roles r ON r.id = ur.role_id
            WHERE ur.user_id = u.id AND ur.org_id = m.org_id) AS role,
          (SELECT COUNT(*) FROM employee_assets a WHERE a.employee_id = u.id AND a.org_id = m.org_id AND ${HELD}) AS held
   FROM apt_org_members m JOIN apt_users u ON u.id = m.user_id WHERE m.org_id = ? AND m.is_active = 1 AND ${workingSql("m.user_id", "m.org_id")} ORDER BY u.user_name, u.id`, [orgId]))[0];

export async function activePerson(conn, orgId, userId, message = "This employee is not active any more") {
  const [[p]] = await conn.query("SELECT u.id, u.user_name AS name FROM apt_org_members m JOIN apt_users u ON u.id = m.user_id WHERE m.org_id = ? AND m.user_id = ? AND m.is_active = 1", [orgId, Number(userId) || 0]);
  if (!p) throw fail(400, message);
  return p;
}

const day = (value, label) => {
  const v = String(value ?? "").trim();
  if (!v) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(new Date(`${v}T00:00:00Z`).getTime()) || new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) !== v) throw fail(400, `${label} is not a valid date`);
  return v;
};

/** Clean details of an item, or an error the user can act on. */
export function readItem(b) {
  const type = String(b?.asset_type ?? "").trim().toLowerCase();
  if (!ASSET_TYPES.includes(type)) throw fail(400, "Choose the type of asset");
  const condition = String(b.asset_condition ?? "").trim().toLowerCase() || null;
  if (condition && !ASSET_CONDITIONS.includes(condition)) throw fail(400, "Choose new, good or fair");
  const item = {
    asset_kind: kindOf(type), asset_type: type, asset_name: text(b.asset_name, 250, "Name"), serial_number: text(b.serial_number, 120, "Serial number", false),
    asset_condition: condition, notes: text(b.notes, 600, "Notes", false), purchased_on: day(b.purchased_on, "Purchase date"), expires_on: day(b.expires_on, "Expiry date"),
  };
  if (item.purchased_on && item.expires_on && item.expires_on < item.purchased_on) throw fail(400, "The expiry date is before the purchase date");
  return item;
}

export async function checkSerial(conn, orgId, serial, exceptId = 0) {
  if (!serial) return;
  const [[same]] = await conn.query("SELECT asset_name FROM company_assets WHERE org_id = ? AND serial_number = ? AND id <> ? AND stock_status <> 'retired' LIMIT 1", [orgId, serial, exceptId]);
  if (same) throw fail(409, `This serial number is already used by ${same.asset_name}`);
}

export async function createItem(conn, orgId, actorId, item, imageUrl = null) {
  const [{ insertId }] = await conn.query("INSERT INTO company_assets SET ?", [{ ...item, org_id: orgId, asset_image_url: imageUrl, created_by: actorId }]);
  return insertId;
}

/** Gives an available item to someone. Returns the new employee_assets id. */
export async function assignItem(conn, orgId, actorId, itemId, employeeId, { givenAt = null, notify = true } = {}) {
  const [[item]] = await conn.query("SELECT * FROM company_assets WHERE id = ? AND org_id = ? FOR UPDATE", [Number(itemId) || 0, orgId]);
  if (!item) throw fail(404, "This asset was not found");
  const [[held]] = await conn.query(`SELECT a.id FROM employee_assets a WHERE a.company_asset_id = ? AND ${HELD} LIMIT 1 FOR UPDATE`, [item.id]);
  if (held) throw fail(409, `${item.asset_name} is already with someone`);
  const [[{ status }]] = await conn.query(`${ITEM_SQL} WHERE c.id = ?`, [item.id]);
  if (["repair", "lost", "retired"].includes(status)) throw fail(409, `${item.asset_name} is not available. Mark it as available first`);
  const [{ insertId }] = await conn.query(
    `INSERT INTO employee_assets (employee_id, org_id, asset_given_by_id, asset_name, asset_summary, asset_type, serial_number, asset_condition, asset_image_url, handover_date_time, company_asset_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, NOW()), ?)`,
    [employeeId, orgId, actorId, item.asset_name, item.notes, item.asset_type, item.serial_number, item.asset_condition, item.asset_image_url, givenAt, item.id]);
  if (notify) await notifyAsset(conn, orgId, employeeId, { key: `asset:${insertId}`, title: `${item.asset_name} was assigned to you`, body: "See its details on your Assets page." });
  return insertId;
}

/** Puts something assigned from another screen (Employees page, new hires) into the register too. */
export async function registerAssignment(conn, assignmentId) {
  const [[a]] = await conn.query("SELECT * FROM employee_assets WHERE id = ? FOR UPDATE", [assignmentId]);
  if (!a || a.company_asset_id) return a?.company_asset_id ?? null;
  const id = await createItem(conn, a.org_id, a.asset_given_by_id, {
    asset_kind: kindOf(a.asset_type), asset_type: a.asset_type, asset_name: a.asset_name, serial_number: a.serial_number, asset_condition: a.asset_condition, notes: a.asset_summary,
  }, a.asset_image_url);
  await conn.query("UPDATE employee_assets SET company_asset_id = ? WHERE id = ?", [id, a.id]);
  return id;
}

/** Keeps the register in step when an assigned asset is edited from the Employees page. */
export const syncRegister = (conn, assignmentId) => conn.query(
  `UPDATE company_assets c JOIN employee_assets a ON a.company_asset_id = c.id
   SET c.asset_name = a.asset_name, c.notes = a.asset_summary, c.asset_type = a.asset_type, c.asset_kind = IF(a.asset_type IN (?), 'software', 'hardware'), c.asset_image_url = a.asset_image_url
   WHERE a.id = ? AND ${HELD}`, [SOFTWARE_TYPES, assignmentId]);

/** Ends someone's use of an asset. `condition` is good, damaged or missing. Open tickets about it are closed. */
export async function closeAssignment(conn, assignmentId, condition, returnedTo) {
  await conn.query("UPDATE employee_assets SET asset_status = ?, is_returned = 1, returned_to_id = ?, returned_at = NOW() WHERE id = ?",
    [{ good: "returned", damaged: "damaged", missing: "lost" }[condition], returnedTo, assignmentId]);
  await conn.query("UPDATE asset_tickets SET status = 'cancelled', response_note = 'The asset was handed over' WHERE asset_id = ? AND status IN ('open','in_progress')", [assignmentId]);
}

/** Asks for one held asset back, or for it to go to a colleague. `asset` is the locked employee_assets row. */
export async function openHandover(conn, orgId, actorId, asset, { reason, dueAt, receiver = null, purpose = "return" }) {
  if (asset.employee_id === actorId && !receiver) throw fail(400, "You cannot ask yourself for a handover");
  if (receiver?.id === asset.employee_id) throw fail(400, "The person taking over must be someone else");
  if (purpose === "transfer" && !receiver) throw fail(400, "Choose who takes the asset over");
  const [[open]] = await conn.query("SELECT id FROM asset_handover_requests WHERE asset_id = ? AND status IN ('pending','handed_over') LIMIT 1 FOR UPDATE", [asset.id]);
  if (open) throw fail(409, `A handover of ${asset.asset_name} is already in progress`);
  const [{ insertId }] = await conn.query(
    "INSERT INTO asset_handover_requests (org_id, asset_id, employee_id, requested_by, receiver_id, purpose, reason, due_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    [orgId, asset.id, asset.employee_id, actorId, receiver?.id ?? null, purpose, reason, dueAt]);
  const key = `asset-handover:${insertId}`;
  await notifyAsset(conn, orgId, asset.employee_id, { key, title: `Please hand over ${asset.asset_name}${receiver ? ` to ${receiver.name}` : ""}`, body: reason });
  if (receiver) await notifyReceiver(conn, orgId, receiver.id, insertId, asset, purpose, reason);
  await logActivity(conn, actorId, asset.employee_id, orgId, "CREATE_ASSET_HANDOVER_REQUEST", { id: insertId, asset_id: asset.id, receiver_id: receiver?.id ?? null, purpose }, `Asked for ${asset.asset_name} back`);
  return insertId;
}

export async function notifyReceiver(conn, orgId, receiverId, requestId, asset, purpose, reason) {
  const [[from]] = await conn.query("SELECT user_name FROM apt_users WHERE id = ?", [asset.employee_id]);
  await notifyAsset(conn, orgId, receiverId, {
    key: `asset-receive:${requestId}`, title: `Take over ${asset.asset_name} from ${from.user_name}`,
    body: `${purpose === "transfer" ? "It will be yours." : "Collect it for the company."} ${reason}`,
  });
}

/** "2026-12-24T18:00" -> "2026-12-24 18:00:00"; must be in the future. */
export function readDueAt(value) {
  const m = String(value ?? "").match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})/);
  if (!m || Number.isNaN(new Date(`${m[1]}T${m[2]}`).getTime())) throw fail(400, "Choose the date and time to hand over by");
  if (new Date(`${m[1]}T${m[2]}`) < new Date()) throw fail(400, "The hand over time must be in the future");
  return `${m[1]} ${m[2]}:00`;
}
