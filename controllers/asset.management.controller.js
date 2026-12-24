/**
 * Asset Management page: the register of everything the company owns, giving it out, taking it back and passing it to a colleague.
 * Tickets and the steps of a handover are shared with the employee's Assets page (assets.portal.controller.js).
 */
import { pool } from "../db/connect.js";
import uploadToCloudinary, { destroyFromCloudinary } from "../config/cloudinary.js";
import { isAssetManager } from "../helper/asset_access.js";
import { EXIT_SQL, handle, REQUEST_SQL, TICKET_SQL, transaction, withMessages } from "./assets.portal.controller.js";
import {
  activePerson, assignItem, checkSerial, closeAssignment, createItem, fail, HELD, listItems, listPeople, logActivity, notifyAsset, openHandover, readDueAt, readItem, text,
} from "../services/assets/register.js";

const db = () => pool.promise();
const MAX_AT_ONCE = 100;

const idList = (value, message) => {
  let raw = value;
  if (typeof raw === "string") try { raw = JSON.parse(raw); } catch { raw = null; }
  const ids = [...new Set((Array.isArray(raw) ? raw : []).map(Number))];
  if (ids.some((n) => !Number.isInteger(n) || n < 1)) throw fail(400, message);
  if (ids.length > MAX_AT_ONCE) throw fail(400, `Choose ${MAX_AT_ONCE} or fewer at a time`);
  return ids;
};
const givenAtOf = (value) => {
  if (!value) return null;
  const m = String(value).match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})/);
  if (!m || Number.isNaN(new Date(`${m[1]}T${m[2]}`).getTime())) throw fail(400, "The date it was given is not valid");
  return `${m[1]} ${m[2]}:00`;
};

/** Uploads the photo, runs the save, and removes the photo again when the save is refused. */
async function withPhoto(file, save) {
  const photo = file ? await uploadToCloudinary(file.buffer, "employee_assets", "auto") : null;
  try {
    return await transaction((conn) => save(conn, photo?.secure_url ?? null));
  } catch (err) {
    if (photo) await destroyFromCloudinary(photo.public_id, photo.resource_type || "image").catch(() => {});
    throw err;
  }
}

/** GET /api/asset-management/access */
export const getAccess = handle("assetAccess", async (req) => ({ allowed: await isAssetManager(req.org_id, Number(req.user.user_id)) }));

/** GET /api/asset-management/overview */
export const getOverview = handle("assetOverview", async (req) => {
  const orgId = req.org_id, me = Number(req.user.user_id);
  const rows = (sql, params) => db().query(sql, params).then(([r]) => r);
  const [items, people, tickets, requests, exits] = await Promise.all([
    listItems(db(), orgId),
    listPeople(db(), orgId),
    rows(`${TICKET_SQL} WHERE t.org_id = ? ORDER BY t.status IN ('open','in_progress') DESC, t.urgent DESC, t.id DESC LIMIT 400`, [orgId]),
    rows(`${REQUEST_SQL} WHERE r.org_id = ? ORDER BY r.status IN ('pending','handed_over') DESC, r.id DESC LIMIT 400`, [orgId]),
    rows(`${EXIT_SQL} WHERE h.org_id = ? AND h.manager_id = ? ORDER BY h.id DESC LIMIT 200`, [orgId, me]),
  ]);
  return { me, items, people, tickets: await withMessages(db(), tickets), requests, exits };
});

/** POST /api/asset-management/items (multipart, optional `photo`): adds items; with employee_ids each person gets one, otherwise `quantity` go to stock */
export const addItems = handle("addAssetItems", async (req) => {
  const orgId = req.org_id, me = Number(req.user.user_id), b = req.body ?? {};
  const item = readItem(b);
  const employees = idList(b.employee_ids || "[]", "One of the chosen people is not valid");
  const quantity = employees.length || Number(String(b.quantity ?? "").trim() || 1);
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_AT_ONCE) throw fail(400, `Quantity must be from 1 to ${MAX_AT_ONCE}`);
  if (quantity > 1 && item.serial_number) throw fail(400, "A serial number belongs to one item. Leave it empty to add several");
  const givenAt = givenAtOf(b.given_at);
  const check = async (conn) => {
    await checkSerial(conn, orgId, item.serial_number);
    for (const id of employees) await activePerson(conn, orgId, id);
  };
  await check(db()); // before the upload, so a refused request leaves no file behind
  return withPhoto(req.file, async (conn, url) => {
    await check(conn);
    const ids = [];
    for (let i = 0; i < quantity; i++) {
      const id = await createItem(conn, orgId, me, item, url);
      ids.push(id);
      if (employees[i]) await assignItem(conn, orgId, me, id, employees[i], { givenAt });
    }
    await logActivity(conn, me, employees.length === 1 ? employees[0] : null, orgId, "ADD_COMPANY_ASSETS", { ids, employees }, `Added ${quantity} × ${item.asset_name}${employees.length ? ` and gave ${employees.length === 1 ? "it" : "them"} out` : ""}`.slice(0, 250));
    return { ids, assigned: employees.length };
  });
});

/** PATCH /api/asset-management/items/:id (multipart): details, photo, or `status` of an item nobody has */
export const updateItem = handle("updateAssetItem", async (req) => {
  const orgId = req.org_id, me = Number(req.user.user_id), b = req.body ?? {}, id = Number(req.params.id) || 0;
  const details = b.asset_name === undefined ? null : readItem(b);
  const status = b.status ? String(b.status) : null;
  if (status && !["available", "repair", "lost", "retired"].includes(status)) throw fail(400, "Unknown status");
  if (!details && !status && !req.file) throw fail(400, "Nothing to change");
  const [[known]] = await db().query("SELECT id FROM company_assets WHERE id = ? AND org_id = ?", [id, orgId]);
  if (!known) throw fail(404, "This asset was not found");
  if (details) await checkSerial(db(), orgId, details.serial_number, id);
  return withPhoto(req.file, async (conn, url) => {
    const [[item]] = await conn.query("SELECT * FROM company_assets WHERE id = ? AND org_id = ? FOR UPDATE", [id, orgId]);
    const [[held]] = await conn.query(`SELECT a.id FROM employee_assets a WHERE a.company_asset_id = ? AND ${HELD} LIMIT 1 FOR UPDATE`, [id]);
    if (status && held) throw fail(409, `${item.asset_name} is with someone. Take it back first`);
    const next = { ...(details ?? {}), ...(url ? { asset_image_url: url } : {}) };
    if (Object.keys(next).length) await conn.query("UPDATE company_assets SET ? WHERE id = ?", [next, id]);
    // from now on this status counts, not how the last person returned it
    if (status) await conn.query("UPDATE company_assets SET stock_status = ?, status_after = (SELECT MAX(id) FROM employee_assets WHERE company_asset_id = ?) WHERE id = ?", [status, id, id]);
    // the person who has it sees the corrected details too
    if (held && Object.keys(next).length) {
      const now = { ...item, ...next };
      await conn.query("UPDATE employee_assets SET asset_name = ?, asset_summary = ?, asset_type = ?, serial_number = ?, asset_condition = ?, asset_image_url = ? WHERE id = ?",
        [now.asset_name, now.notes, now.asset_type, now.serial_number, now.asset_condition, now.asset_image_url, held.id]);
    }
    await logActivity(conn, me, null, orgId, "UPDATE_COMPANY_ASSET", { id, status, ...(details ?? {}) }, status ? `${item.asset_name} is now ${status}`.slice(0, 250) : `Changed ${item.asset_name}`.slice(0, 250));
    return { id };
  });
});

/** POST /api/asset-management/assign { item_ids, employee_id, given_at }: available items to one person */
export const assignItems = handle("assignAssetItems", async (req) => {
  const orgId = req.org_id, me = Number(req.user.user_id), b = req.body ?? {};
  const ids = idList(b.item_ids, "One of the chosen assets is not valid").sort((x, y) => x - y);
  if (!ids.length) throw fail(400, "Choose at least one asset");
  const givenAt = givenAtOf(b.given_at);
  return transaction(async (conn) => {
    const person = await activePerson(conn, orgId, b.employee_id, "Choose an employee");
    for (const id of ids) await assignItem(conn, orgId, me, id, person.id, { givenAt });
    await logActivity(conn, me, person.id, orgId, "ASSIGN_COMPANY_ASSETS", { ids, employee_id: person.id }, `Gave ${ids.length} asset(s) to ${person.name}`.slice(0, 250));
    return { assigned: ids.length };
  });
});

/** POST /api/asset-management/items/:id/take-back { condition, note }: received on the spot, without asking first */
export const takeBack = handle("takeBackAsset", async (req) => {
  const orgId = req.org_id, me = Number(req.user.user_id), b = req.body ?? {};
  if (!["good", "damaged", "missing"].includes(b.condition)) throw fail(400, "Choose the condition you received it in");
  const note = text(b.note, 500, "Note", false);
  return transaction(async (conn) => {
    const [[asset]] = await conn.query(`SELECT a.* FROM employee_assets a WHERE a.company_asset_id = ? AND a.org_id = ? AND ${HELD} FOR UPDATE`, [Number(req.params.id) || 0, orgId]);
    if (!asset) throw fail(409, "Nobody has this asset at the moment");
    if (asset.employee_id === me) throw fail(403, "Someone else must take back an asset that is with you");
    const [[open]] = await conn.query("SELECT id, receiver_id FROM asset_handover_requests WHERE asset_id = ? AND status IN ('pending','handed_over') LIMIT 1 FOR UPDATE", [asset.id]);
    if (open?.receiver_id) throw fail(409, "A colleague is taking this over. Finish or cancel that handover first");
    await closeAssignment(conn, asset.id, b.condition, me);
    if (open) await conn.query("UPDATE asset_handover_requests SET status = 'completed', received_condition = ?, closing_note = ?, closed_by = ?, closed_at = NOW() WHERE id = ?", [b.condition, note, me, open.id]);
    else await conn.query(
      `INSERT INTO asset_handover_requests (org_id, asset_id, employee_id, requested_by, reason, due_at, status, received_condition, closing_note, closed_by, closed_at)
       VALUES (?, ?, ?, ?, 'Taken back directly', NOW(), 'completed', ?, ?, ?, NOW())`, [orgId, asset.id, asset.employee_id, me, b.condition, note, me]);
    await notifyAsset(conn, orgId, asset.employee_id, { key: `asset:${asset.id}`, title: `${asset.asset_name} was taken back`, body: note ?? `Recorded as ${{ good: "in good condition", damaged: "damaged", missing: "missing" }[b.condition]}.` });
    await logActivity(conn, me, asset.employee_id, orgId, "TAKE_BACK_ASSET", { asset_id: asset.id, condition: b.condition }, `Took back ${asset.asset_name}`.slice(0, 250));
    return { id: asset.id };
  });
});

/** POST /api/asset-management/handovers { asset_ids, receiver_id, purpose: return | transfer, due_at, reason }: one person's assets, back to the company or to a colleague */
export const createHandovers = handle("createAssetHandovers", async (req) => {
  const orgId = req.org_id, me = Number(req.user.user_id), b = req.body ?? {};
  const ids = idList(b.asset_ids, "One of the chosen assets is not valid");
  if (!ids.length) throw fail(400, "Choose at least one asset");
  const reason = text(b.reason, 500, "Reason"), dueAt = readDueAt(b.due_at);
  const purpose = b.purpose === "transfer" ? "transfer" : "return";
  return transaction(async (conn) => {
    const receiver = b.receiver_id ? await activePerson(conn, orgId, b.receiver_id) : null;
    const [assets] = await conn.query(`SELECT a.* FROM employee_assets a WHERE a.id IN (?) AND a.org_id = ? AND ${HELD} ORDER BY a.id FOR UPDATE`, [ids, orgId]);
    if (assets.length !== ids.length) throw fail(409, "Some of these assets are not in use any more. Refresh the page");
    if (new Set(assets.map((a) => a.employee_id)).size > 1) throw fail(400, "Choose assets of one person at a time");
    for (const asset of assets) await openHandover(conn, orgId, me, asset, { reason, dueAt, receiver, purpose });
    return { requested: assets.length };
  });
});
