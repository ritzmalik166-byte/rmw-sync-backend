/** What management does with punching: places, approving devices and faces, and the list of punches and refused tries. */
import { pool } from "../../db/connect.js";
import { fail } from "./fail.js";
import { similarity } from "./faceMath.js";
import { localAllowed, onOfficeNetwork } from "./network.js";
import { proofSettings } from "./settings.js";
import { unlock } from "./proof.js";
import { METHODS, faceOwner, officeTime, unpackVector } from "./punch.js";

const db = () => pool.promise();
const time = (c) => `DATE_FORMAT(${c},'%Y-%m-%d %H:%i:%s')`;
export const RADIUS = { min: 20, max: 5000 };

async function inTransaction(work) {
  const conn = await db().getConnection();
  try { await conn.beginTransaction(); const r = await work(conn); await conn.commit(); return r; }
  catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }
}
async function log(conn, orgId, actorId, type, text) {
  const [[u]] = await conn.query("SELECT user_name FROM apt_users WHERE id = ?", [actorId]);
  await conn.query("INSERT INTO management_activity_log (org_id, activity_type, activity_overview, performed_by, performed_by_name) VALUES (?, ?, ?, ?, ?)", [orgId, type, text, actorId, u?.user_name ?? "Unknown"]);
}
const nameOf = async (conn, id) => (await conn.query("SELECT user_name FROM apt_users WHERE id = ?", [id]))[0][0]?.user_name ?? "Unknown";

export async function overview(orgId, actorId, ip) {
  const [[places], [people], [devices], [faces], [networks], [[org]], known] = await Promise.all([
    db().query("SELECT id, name, lat + 0 AS lat, lng + 0 AS lng, radius_m, methods, network, everyone, is_active FROM punch_locations WHERE org_id = ? ORDER BY is_active DESC, name", [orgId]),
    db().query(
      `SELECT u.id AS user_id, u.user_name AS name, u.user_image AS image, om.emp_code FROM apt_org_members om JOIN apt_users u ON u.id = om.user_id
        WHERE om.org_id = ? AND om.is_active = 1 ORDER BY u.user_name`, [orgId]),
    db().query(`SELECT id, user_id, platform, os, device_name AS name, finger_key IS NOT NULL AS fingerprint, status, office, ip, ${time("created_at")} created_at, ${time("last_used_at")} last_used_at
                  FROM punch_devices WHERE org_id = ? AND status IN ('pending','approved') ORDER BY created_at`, [orgId]),
    db().query(`SELECT id, user_id, status, vector, ${time("created_at")} created_at FROM punch_faces WHERE org_id = ? ORDER BY created_at`, [orgId]),
    db().query("SELECT id, ip_address, label FROM organization_ips WHERE org_id = ? ORDER BY id", [orgId]),
    db().query("SELECT owner_id FROM apt_organizations WHERE id = ?", [orgId]),
    onOfficeNetwork(orgId, ip)]);
  const [assigned] = places.length ? await db().query("SELECT location_id, user_id FROM punch_location_people WHERE location_id IN (?)", [places.map((p) => p.id)]) : [[]];
  // the same face for two people: one of them would punch for the other
  const open = (f) => { try { return unpackVector(f.vector, faceOwner(orgId, f.user_id)); } catch { return null; } };
  const vectors = faces.some((f) => f.status === "pending") ? faces.map((f) => ({ user_id: f.user_id, v: open(f) })) : [];
  const names = new Map(people.map((p) => [p.user_id, p.name]));
  const twin = (f) => { const v = vectors.find((x, i) => faces[i] === f)?.v; const o = v && vectors.find((x) => x.user_id !== f.user_id && x.v && similarity(x.v, v) >= proofSettings.sameFace()); return o ? names.get(o.user_id) ?? "somebody else" : null; };
  return {
    is_owner: org?.owner_id === actorId, me: actorId, radius: RADIUS,
    places: places.map((p) => ({ ...p, lat: Number(p.lat), lng: Number(p.lng), methods: String(p.methods).split(","), everyone: Boolean(p.everyone), is_active: Boolean(p.is_active), user_ids: assigned.filter((a) => a.location_id === p.id).map((a) => a.user_id) })),
    people, networks, my_network: { ip, known, local: localAllowed() },
    devices: devices.map((d) => ({ ...d, fingerprint: Boolean(d.fingerprint), office: Boolean(d.office) })),
    faces: faces.map((f) => ({ id: f.id, user_id: f.user_id, status: f.status, created_at: f.created_at, looks_like: f.status === "pending" ? twin(f) : null })),
  };
}

function readPlace(b) {
  const name = String(b.name ?? "").trim(), lat = Number(b.lat), lng = Number(b.lng), radius = Number(b.radius_m);
  const methods = METHODS.filter((m) => Array.isArray(b.methods) && b.methods.includes(m)), userIds = [...new Set((Array.isArray(b.user_ids) ? b.user_ids : []).map(Number))].filter((n) => Number.isInteger(n) && n > 0);
  if (!name || name.length > 120) throw fail(400, "Give the place a name of up to 120 letters.");
  if (b.lat === "" || b.lng === "" || b.lat == null || b.lng == null || !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180 || (lat === 0 && lng === 0)) throw fail(400, "Enter a correct latitude and longitude.");
  if (!Number.isInteger(radius) || radius < RADIUS.min || radius > RADIUS.max) throw fail(400, `The distance must be between ${RADIUS.min} and ${RADIUS.max} metres.`);
  if (!methods.length) throw fail(400, "Choose at least one way to punch.");
  if (!["always", "web_only"].includes(b.network)) throw fail(400, "Choose who has to be on the office network.");
  const everyone = b.everyone !== false;
  if (!everyone && !userIds.length) throw fail(400, "Choose the people who may punch here, or allow everyone.");
  return { name, lat, lng, radius, methods, network: b.network, everyone, active: b.is_active !== false, userIds };
}
export const savePlace = (orgId, actorId, id, body) => inTransaction(async (conn) => {
  const p = readPlace(body), values = { name: p.name, lat: p.lat.toFixed(7), lng: p.lng.toFixed(7), radius_m: p.radius, methods: p.methods.join(","), network: p.network, everyone: p.everyone ? 1 : 0, is_active: p.active ? 1 : 0 };
  let placeId = Number(id);
  if (id) {
    const [[old]] = await conn.query("SELECT id FROM punch_locations WHERE id = ? AND org_id = ? FOR UPDATE", [placeId, orgId]);
    if (!old) throw fail(404, "This place was not found.");
    await conn.query("UPDATE punch_locations SET ? WHERE id = ?", [values, placeId]);
    await conn.query("DELETE FROM punch_location_people WHERE location_id = ?", [placeId]);
  } else placeId = (await conn.query("INSERT INTO punch_locations SET ?", [{ ...values, org_id: orgId, created_by: actorId }]))[0].insertId;
  if (!p.everyone) {
    const [members] = await conn.query("SELECT user_id FROM apt_org_members WHERE org_id = ? AND is_active = 1 AND user_id IN (?)", [orgId, p.userIds]);
    if (!members.length) throw fail(400, "The chosen people were not found.");
    await conn.query("INSERT INTO punch_location_people (location_id, user_id) VALUES ?", [members.map((m) => [placeId, m.user_id])]);
  }
  await log(conn, orgId, actorId, id ? "UPDATE_PUNCH_LOCATION" : "ADD_PUNCH_LOCATION", `Punch location '${p.name}' ${id ? "changed" : "added"} (${values.lat}, ${values.lng}, ${p.radius} m)`);
  return { id: placeId };
});
export const removePlace = (orgId, actorId, id) => inTransaction(async (conn) => {
  const [[p]] = await conn.query("SELECT name FROM punch_locations WHERE id = ? AND org_id = ?", [Number(id) || 0, orgId]);
  if (!p) throw fail(404, "This place was not found.");
  await conn.query("DELETE FROM punch_locations WHERE id = ?", [Number(id)]);
  await log(conn, orgId, actorId, "DELETE_PUNCH_LOCATION", `Punch location '${p.name}' deleted`);
});

export const addMyNetwork = (orgId, actorId, ip, label) => inTransaction(async (conn) => {
  if (!ip) throw fail(400, "Your network could not be read.");
  if (await onOfficeNetwork(orgId, ip, conn)) throw fail(409, "This network is already an office network.");
  await conn.query("INSERT INTO organization_ips (org_id, ip_address, ip_added_by_id, ip_added_by_name, label) VALUES (?, ?, ?, ?, ?)", [orgId, ip, actorId, await nameOf(conn, actorId), String(label ?? "").trim().slice(0, 100) || null]);
  await log(conn, orgId, actorId, "ADD_IP", `IP ${ip} added as office network for punching`);
});

/** Nobody approves their own phone or face, except the owner. */
async function notOwn(conn, orgId, actorId, userId) {
  if (userId !== actorId) return;
  const [[org]] = await conn.query("SELECT owner_id FROM apt_organizations WHERE id = ?", [orgId]);
  if (org?.owner_id !== actorId) throw fail(403, "Somebody else has to approve your own request.");
}
export const decideDevice = (orgId, actorId, id, approve) => inTransaction(async (conn) => {
  const [[d]] = await conn.query("SELECT * FROM punch_devices WHERE id = ? AND org_id = ? AND status = 'pending' FOR UPDATE", [Number(id) || 0, orgId]);
  if (!d) throw fail(404, "This request is not waiting any more.");
  await notOwn(conn, orgId, actorId, d.user_id);
  // one phone and one browser per person: the new one takes the place of the old one
  if (approve) await conn.query("UPDATE punch_devices SET status = 'removed', key_in_use = NULL, decided_by = ?, decided_at = NOW() WHERE org_id = ? AND user_id = ? AND platform = ? AND status = 'approved'", [actorId, orgId, d.user_id, d.platform]);
  await conn.query("UPDATE punch_devices SET status = ?, key_in_use = IF(?, key_in_use, NULL), decided_by = ?, decided_at = NOW() WHERE id = ?", [approve ? "approved" : "rejected", approve ? 1 : 0, actorId, d.id]);
  await log(conn, orgId, actorId, approve ? "APPROVE_PUNCH_DEVICE" : "REJECT_PUNCH_DEVICE", `${d.platform === "app" ? "Phone" : "Browser"} '${d.device_name ?? "unknown"}' of '${await nameOf(conn, d.user_id)}' ${approve ? "approved" : "rejected"} for punching`);
});
export const removeDevice = (orgId, actorId, id) => inTransaction(async (conn) => {
  const [[d]] = await conn.query("SELECT * FROM punch_devices WHERE id = ? AND org_id = ? AND status = 'approved' FOR UPDATE", [Number(id) || 0, orgId]);
  if (!d) throw fail(404, "This device was not found.");
  await conn.query("UPDATE punch_devices SET status = 'removed', key_in_use = NULL, decided_by = ?, decided_at = NOW() WHERE id = ?", [actorId, d.id]);
  await log(conn, orgId, actorId, "REMOVE_PUNCH_DEVICE", `Device '${d.device_name ?? "unknown"}' of '${await nameOf(conn, d.user_id)}' removed from punching`);
});
export const decideFace = (orgId, actorId, id, approve) => inTransaction(async (conn) => {
  const [[f]] = await conn.query("SELECT id, user_id FROM punch_faces WHERE id = ? AND org_id = ? AND status = 'pending' FOR UPDATE", [Number(id) || 0, orgId]);
  if (!f) throw fail(404, "This request is not waiting any more.");
  await notOwn(conn, orgId, actorId, f.user_id);
  if (approve) {
    await conn.query("DELETE FROM punch_faces WHERE org_id = ? AND user_id = ? AND status = 'approved'", [orgId, f.user_id]);
    await conn.query("UPDATE punch_faces SET status = 'approved', photo = NULL, decided_by = ?, decided_at = NOW() WHERE id = ?", [actorId, f.id]);
  } else await conn.query("DELETE FROM punch_faces WHERE id = ?", [f.id]);
  await log(conn, orgId, actorId, approve ? "APPROVE_PUNCH_FACE" : "REJECT_PUNCH_FACE", `Face of '${await nameOf(conn, f.user_id)}' ${approve ? "approved" : "rejected"} for punching`);
});
export const removeFace = (orgId, actorId, id) => inTransaction(async (conn) => {
  const [[f]] = await conn.query("SELECT id, user_id FROM punch_faces WHERE id = ? AND org_id = ? AND status = 'approved'", [Number(id) || 0, orgId]);
  if (!f) throw fail(404, "This face was not found.");
  await conn.query("DELETE FROM punch_faces WHERE id = ?", [f.id]);
  await log(conn, orgId, actorId, "REMOVE_PUNCH_FACE", `Face of '${await nameOf(conn, f.user_id)}' deleted`);
});
export async function facePhoto(orgId, id) {
  const [[f]] = await db().query("SELECT user_id, photo FROM punch_faces WHERE id = ? AND org_id = ? AND status = 'pending'", [Number(id) || 0, orgId]);
  if (!f?.photo) throw fail(404, "This picture is not kept any more.");
  return { picture: `data:image/jpeg;base64,${unlock(f.photo, faceOwner(orgId, f.user_id)).toString("base64")}` };
}

export async function dayLog(orgId, date) {
  const day = /^\d{4}-\d{2}-\d{2}$/.test(String(date)) ? String(date) : officeTime().slice(0, 10);
  const [[punches], [refusals]] = await Promise.all([
    db().query(
      `SELECT p.id, p.user_id, u.user_name AS name, u.user_image AS image, ${time("p.punch_at")} at, p.action, p.method, p.platform, p.location_name AS place, p.lat + 0 AS lat, p.lng + 0 AS lng, p.distance_m, p.accuracy_m, p.app_checked
         FROM location_punches p JOIN apt_users u ON u.id = p.user_id WHERE p.org_id = ? AND p.punch_date = ? ORDER BY p.punch_at DESC, p.id DESC LIMIT 2000`, [orgId, day]),
    db().query(
      `SELECT r.id, r.user_id, u.user_name AS name, u.user_image AS image, ${time("r.created_at")} at, r.purpose, r.message, r.platform, r.lat + 0 AS lat, r.lng + 0 AS lng
         FROM punch_refusals r JOIN apt_users u ON u.id = r.user_id WHERE r.org_id = ? AND r.created_at >= ? AND r.created_at < ? + INTERVAL 1 DAY ORDER BY r.id DESC LIMIT 500`, [orgId, day, day])]);
  const point = (r) => ({ ...r, lat: r.lat == null ? null : Number(r.lat), lng: r.lng == null ? null : Number(r.lng) });
  return { date: day, punches: punches.map((p) => ({ ...point(p), app_checked: Boolean(p.app_checked) })), refusals: refusals.map(point) };
}
