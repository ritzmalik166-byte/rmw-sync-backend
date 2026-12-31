/**
 * Punching in and out from the app or the website (/api/punch). Employee side; what management does is in manage.js.
 *
 * Nothing the phone or browser says is believed on its own. For every punch the server itself checks, in this order:
 *   1. a one-time question it asked this person less than two minutes ago, so an old request cannot be sent again
 *   2. the signature of a device that HR approved. The key cannot leave the device, so the password alone is worth nothing at home
 *   3. (Android, when set up) that Google confirms the real app on an unchanged phone
 *   4. the place: a sharp position, not faked by the phone, inside a place this person may use
 *   5. the office network, which no fake position can get around
 *   6. the fingerprint or the face, when that way was chosen
 * The time is always the time of the server. How the day counts (late, half day, ...) is left to the same code as for the machine.
 */
import crypto from "node:crypto";
import { pool } from "../../db/connect.js";
import { updateAttendanceFromPunches } from "../sync/attendanceAllSync.js";
import { appCheckProject, checkApp } from "./appCheck.js";
import { compare, judge, lookAt, randomPoses, setupPoses } from "./face.js";
import { fail } from "./fail.js";
import { onOfficeNetwork } from "./network.js";
import { checkPasskey, lock, metres, newPasskey, readKey, sha, signed, unlock } from "./proof.js";

const db = () => pool.promise();
export const METHODS = ["button", "fingerprint", "face"];
const SECONDS = 120;
/** A position less sharp than this says too little about where somebody is. */
export const MAX_ACCURACY = 100;
/** The same as DOUBLE_TAP_MIN in policyDays.js: an earlier punch-out would not count there. */
const MIN_MINUTES = 10;
/** Tries that look like cheating. Too many of them, and the person has to wait. */
const SUSPICIOUS = ["face_other", "face_not_live", "face_changed", "finger_bad", "bad_signature", "mocked", "app_not_original", "question_used"];
const MAX_SUSPICIOUS = 8;

/** The clock of the office, whatever time zone the server runs in: "YYYY-MM-DD HH:mm:ss". */
export const officeTime = (at = new Date()) => at.toLocaleString("sv-SE", { timeZone: "Asia/Kolkata" });

// ---------------------------------------------------------------- what is signed

const POSITION = /^-?\d{1,3}(\.\d{1,8})?$/, ACCURACY = /^\d{1,7}(\.\d{1,3})?$/;
/** Exactly this text is signed. The app and the website build the same one: mobile/src/features/punch/device.ts, client/lib/punch/device.ts. */
export const textToSign = (q, p, extra) => ["hrms-punch-1", q.purpose, q.id, q.nonce, q.action ?? "", q.method ?? "", p.lat ?? "", p.lng ?? "", p.accuracy ?? "", p.mocked ? "1" : "0", extra ?? ""].join("\n");
export const framesHash = (frames) => sha(frames.map((f) => sha(f)).join(""));

// ---------------------------------------------------------------- reading

export async function devicesOf(orgId, userId, conn = db()) {
  const [rows] = await conn.query("SELECT * FROM punch_devices WHERE org_id = ? AND user_id = ? AND status IN ('pending','approved') ORDER BY id DESC", [orgId, userId]);
  return rows;
}
async function placesOf(orgId, userId) {
  const [rows] = await db().query(
    `SELECT l.id, l.name, l.lat + 0 AS lat, l.lng + 0 AS lng, l.radius_m, l.methods, l.network FROM punch_locations l
      WHERE l.org_id = ? AND l.is_active = 1 AND (l.everyone = 1 OR EXISTS (SELECT 1 FROM punch_location_people p WHERE p.location_id = l.id AND p.user_id = ?)) ORDER BY l.name`, [orgId, userId]);
  return rows.map((r) => ({ ...r, lat: Number(r.lat), lng: Number(r.lng), methods: String(r.methods).split(",") }));
}
async function dayOf(orgId, userId, conn = db()) {
  const [[row]] = await conn.query(
    `SELECT DATE_FORMAT(check_in,'%Y-%m-%d %H:%i:%s') check_in, DATE_FORMAT(check_out,'%Y-%m-%d %H:%i:%s') check_out
       FROM attendance WHERE org_id = ? AND user_id = ? AND attendance_date = ? LIMIT 1`, [orgId, userId, officeTime().slice(0, 10)]);
  return { check_in: row?.check_in ?? null, check_out: row?.check_out ?? null };
}
const nextOf = (day) => (day.check_in ? "out" : "in");
const needsNetwork = (place, platform) => place.network === "always" || platform === "web";

/** Everything the punch card shows. `key`: hash of the public key of this phone or browser. */
export async function getMine({ orgId, userId, platform, ip, key }) {
  const [places, day, devices, [faces], office] = await Promise.all([
    placesOf(orgId, userId), dayOf(orgId, userId), devicesOf(orgId, userId),
    db().query("SELECT status FROM punch_faces WHERE org_id = ? AND user_id = ?", [orgId, userId]), onOfficeNetwork(orgId, ip)]);
  const mine = devices.find((d) => d.platform === platform && d.key_in_use === key);
  const show = (d) => ({ id: d.id, name: d.device_name, status: d.status, fingerprint: Boolean(d.finger_key), passkey: d.finger_id });
  const other = devices.find((d) => d.platform === platform && d.status === "approved" && d !== mine);
  return {
    now: officeTime(), day, next: nextOf(day), on_office_network: office,
    places: places.map((p) => ({ id: p.id, name: p.name, radius_m: p.radius_m, methods: p.methods, needs_network: needsNetwork(p, platform) })),
    methods: METHODS.filter((m) => places.some((p) => p.methods.includes(m))),
    device: mine ? show(mine) : null, other_device: other ? show(other) : null,
    face: { approved: faces.some((f) => f.status === "approved"), pending: faces.some((f) => f.status === "pending") },
    app_check_project: platform === "app" ? appCheckProject() : null,
  };
}

// ---------------------------------------------------------------- one-time questions

async function mayTry(orgId, userId) {
  const [[r]] = await db().query("SELECT COUNT(*) n FROM punch_refusals WHERE org_id = ? AND user_id = ? AND code IN (?) AND created_at > NOW() - INTERVAL 15 MINUTE", [orgId, userId, SUSPICIOUS]);
  if (r.n >= MAX_SUSPICIOUS) throw fail(429, "Too many failed tries. Wait 15 minutes, or ask HR for help.", "too_many");
}

export async function ask({ orgId, userId, platform, purpose, method }) {
  if (!["punch", "device", "finger", "face"].includes(purpose)) throw fail(400, "Unknown request.", "bad_request");
  await mayTry(orgId, userId);
  let action = null, poses = null;
  if (purpose === "punch") {
    if (!METHODS.includes(method)) throw fail(400, "Choose how you want to punch.", "bad_request");
    action = nextOf(await dayOf(orgId, userId));
    if (method === "face") poses = randomPoses();
  }
  if (purpose === "face") poses = setupPoses();
  const q = { id: crypto.randomUUID(), nonce: crypto.randomBytes(32).toString("base64url"), purpose, action, method: purpose === "punch" ? method : null, poses };
  await db().query("DELETE FROM punch_challenges WHERE expires_at < NOW() - INTERVAL 1 DAY");
  await db().query("INSERT INTO punch_challenges (id, org_id, user_id, purpose, action, method, nonce, poses, platform, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NOW() + INTERVAL ? SECOND)",
    [q.id, orgId, userId, purpose, action, q.method, q.nonce, poses?.join(",") ?? null, platform, SECONDS]);
  return { ...q, seconds: SECONDS };
}
/** Each question can be answered once, whatever the answer is worth. */
async function answered({ orgId, userId, platform }, id, purpose) {
  const [done] = await db().query("UPDATE punch_challenges SET used_at = NOW() WHERE id = ? AND org_id = ? AND user_id = ? AND platform = ? AND purpose = ? AND used_at IS NULL AND expires_at > NOW()",
    [String(id ?? ""), orgId, userId, platform, purpose]);
  const [[q]] = await db().query("SELECT id, purpose, action, method, nonce, poses, used_at FROM punch_challenges WHERE id = ? AND user_id = ?", [String(id ?? ""), userId]);
  if (done.affectedRows !== 1) throw q?.used_at ? fail(409, "This request was already used. Please try again.", "question_used") : fail(409, "This took too long. Please try again.", "question_old");
  return { ...q, poses: q.poses ? q.poses.split(",") : null };
}

/** The approved device of this person that signed `text`. */
async function signedBy(who, body, text, statuses = ["approved"]) {
  const device = (await devicesOf(who.orgId, who.userId)).find((d) => d.id === Number(body.device_id) && d.platform === who.platform);
  if (!device) throw fail(403, "This device is not registered for you. Register it first.", "device_unknown");
  if (!statuses.includes(device.status)) throw fail(403, "HR has not approved this device yet.", "device_pending");
  if (!signed(device.device_key, text, body.signature, who.platform)) throw fail(403, "This request does not come from your registered device.", "bad_signature");
  return device;
}

// ---------------------------------------------------------------- setting up: device, fingerprint, face

export async function addDevice(who, body) {
  const q = await answered(who, body.question_id, "device"), key = String(body.device_key ?? "");
  readKey(key);
  if (!signed(key, textToSign(q, {}, key), body.signature, who.platform)) throw fail(403, "This device could not be confirmed. Please try again.", "bad_signature");
  await checkApp({ platform: who.platform, os: body.os, data: textToSign(q, {}, key), token: body.app_token });
  const inUse = sha(Buffer.from(key, "base64"));
  const [[taken]] = await db().query("SELECT user_id, status FROM punch_devices WHERE org_id = ? AND key_in_use = ?", [who.orgId, inUse]);
  if (taken && taken.user_id !== who.userId) throw fail(409, "This device is registered for somebody else. Everyone needs a device of their own.", "device_shared");
  if (taken) return getMine({ ...who, key: inUse });
  const office = await onOfficeNetwork(who.orgId, who.ip);
  const conn = await db().getConnection();
  try {
    await conn.beginTransaction();
    // only the newest request of a kind waits for HR
    await conn.query("UPDATE punch_devices SET status = 'removed', key_in_use = NULL WHERE org_id = ? AND user_id = ? AND platform = ? AND status = 'pending'", [who.orgId, who.userId, who.platform]);
    await conn.query("INSERT INTO punch_devices (org_id, user_id, platform, os, device_name, device_key, key_in_use, office, ip) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [who.orgId, who.userId, who.platform, String(body.os ?? "").slice(0, 20) || null, String(body.name ?? "").trim().slice(0, 120) || null, key, inUse, office ? 1 : 0, who.ip || null]);
    await conn.commit();
  } catch (e) {
    await conn.rollback();
    if (e.code === "ER_DUP_ENTRY") throw fail(409, "This device is already registered.", "device_shared");
    throw e;
  } finally { conn.release(); }
  return getMine({ ...who, key: inUse });
}

/** The fingerprint itself stays in the phone or laptop: neither Android, Apple nor Windows gives it to anybody. It unlocks a key, and that key is what is registered here. */
export async function addFingerprint(who, body) {
  const q = await answered(who, body.question_id, "finger");
  const key = who.platform === "app" ? String(body.finger_key ?? "") : "";
  if (key) readKey(key);
  const text = textToSign(q, {}, key), device = await signedBy(who, body, text);
  if (device.finger_key) throw fail(409, "A fingerprint is already set up on this device. To change it, ask HR to remove the device and register it again.", "finger_exists");
  let finger = { id: null, key, count: 0 };
  if (who.platform === "web") finger = await newPasskey(body.passkey, text);
  else if (!signed(key, text, body.finger_signature, "app")) throw fail(403, "The fingerprint could not be confirmed. Please try again.", "finger_bad");
  await db().query("UPDATE punch_devices SET finger_key = ?, finger_id = ?, finger_count = ? WHERE id = ? AND finger_key IS NULL", [finger.key, finger.id, finger.count, device.id]);
  return getMine({ ...who, key: device.key_in_use });
}

export const faceOwner = (orgId, userId) => `${orgId}:${userId}`;
export const packVector = (v, owner) => lock(Buffer.from(Float32Array.from(v).buffer), owner).toString("base64");
export const unpackVector = (text, owner) => { const b = unlock(Buffer.from(text, "base64"), owner); return Array.from({ length: b.length / 4 }, (_, i) => b.readFloatLE(i * 4)); };

export async function addFace(who, body, frames) {
  const q = await answered(who, body.question_id, "face");
  if (String(body.consent) !== "1") throw fail(400, "Agree to the use of your face for attendance first.", "no_consent");
  const device = await signedBy(who, body, textToSign(q, {}, framesHash(frames)));
  const vector = judge(await lookAt(frames, [0]), q.poses), owner = faceOwner(who.orgId, who.userId);
  await db().query("REPLACE INTO punch_faces (org_id, user_id, vector, photo, status, consent_at) VALUES (?, ?, ?, ?, 'pending', NOW())", [who.orgId, who.userId, packVector(vector, owner), lock(frames[0], owner)]);
  return getMine({ ...who, key: device.key_in_use });
}
/** Everybody may take their face back at any time. */
export async function removeMyFace(who, key) {
  await db().query("DELETE FROM punch_faces WHERE org_id = ? AND user_id = ?", [who.orgId, who.userId]);
  return getMine({ ...who, key });
}

// ---------------------------------------------------------------- the punch

export function readPosition(body) {
  const lat = String(body.lat ?? ""), lng = String(body.lng ?? ""), accuracy = String(body.accuracy ?? "");
  if (!POSITION.test(lat) || !POSITION.test(lng) || !ACCURACY.test(accuracy) || Math.abs(lat) > 90 || Math.abs(lng) > 180) throw fail(400, "Your location could not be read. Turn on location and try again.", "no_position");
  return { lat, lng, accuracy, mocked: String(body.mocked) === "1", at: { lat: Number(lat), lng: Number(lng) }, wide: Math.ceil(Number(accuracy)) };
}
const far = (m) => (m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m)} m`);

/** The place somebody is in, or a clear reason why there is none. */
export function choosePlace(places, { at, wide }, { method, platform, office }) {
  if (!places.length) throw fail(403, "No punch location is set for you. Please ask HR.", "no_place");
  if (wide > MAX_ACCURACY) throw fail(422, `Your location is not exact enough (within ${far(wide)}). Turn on GPS and Wi-Fi, go near a window and try again.`, "not_exact");
  const near = places.map((p) => ({ ...p, distance: metres(at, p) })).sort((a, b) => a.distance - b.distance);
  const inside = near.filter((p) => p.distance <= p.radius_m);
  if (!inside.length) throw fail(403, `You are ${far(near[0].distance)} from ${near[0].name}. You can punch within ${far(near[0].radius_m)} of it.`, "outside");
  const right = inside.filter((p) => p.methods.includes(method));
  if (!right.length) throw fail(403, `At ${inside[0].name} this way of punching is not allowed.`, "method_off");
  const place = right.find((p) => office || !needsNetwork(p, platform));
  if (!place) throw fail(403, "Connect to the office Wi-Fi or network first, then punch.", "not_on_network");
  return place;
}

export async function punch(who, body, frames = []) {
  await mayTry(who.orgId, who.userId);
  const q = await answered(who, body.question_id, "punch"), position = readPosition(body);
  const text = textToSign(q, position, q.method === "face" ? framesHash(frames) : "");
  const device = await signedBy(who, body, text);
  const appChecked = await checkApp({ platform: who.platform, os: device.os, data: text, token: body.app_token });
  if (position.mocked) throw fail(403, "Your phone is using a fake location. Turn off the fake location app and try again.", "mocked");
  const [places, office] = await Promise.all([placesOf(who.orgId, who.userId), onOfficeNetwork(who.orgId, who.ip)]);
  const place = choosePlace(places, position, { method: q.method, platform: who.platform, office });

  let score = null;
  if (q.method === "fingerprint") {
    if (!device.finger_key) throw fail(403, "Set up your fingerprint on this device first.", "finger_missing");
    if (who.platform === "web") {
      const count = await checkPasskey(body.passkey, text, device);
      await db().query("UPDATE punch_devices SET finger_count = ? WHERE id = ?", [count, device.id]);
    } else if (!signed(device.finger_key, text, body.finger_signature, "app")) throw fail(403, "The fingerprint could not be confirmed. Please try again.", "finger_bad");
  } else if (q.method === "face") {
    const [[face]] = await db().query("SELECT vector FROM punch_faces WHERE org_id = ? AND user_id = ? AND status = 'approved'", [who.orgId, who.userId]);
    if (!face) throw fail(403, "Your face is not set up, or HR has not approved it yet.", "face_missing");
    score = compare(judge(await lookAt(frames, [0]), q.poses), unpackVector(face.vector, faceOwner(who.orgId, who.userId)));
  }

  const conn = await db().getConnection();
  try {
    await conn.beginTransaction();
    await conn.query("SELECT id FROM apt_users WHERE id = ? FOR UPDATE", [who.userId]); // two punches at once wait for each other
    const day = await dayOf(who.orgId, who.userId, conn), at = officeTime();
    if (nextOf(day) !== q.action) throw fail(409, q.action === "in" ? "You are already punched in." : "Punch in first.", "wrong_turn");
    if (q.action === "out") {
      const minutes = (new Date(at.replace(" ", "T")) - new Date(day.check_in.replace(" ", "T"))) / 60000;
      if (minutes < MIN_MINUTES) throw fail(409, `You punched in only ${Math.max(0, Math.floor(minutes))} min ago. You can punch out after ${MIN_MINUTES} minutes.`, "too_soon");
    }
    await conn.query(
      `INSERT INTO location_punches (org_id, user_id, punch_at, punch_date, action, method, platform, location_id, location_name, lat, lng, accuracy_m, distance_m, device_id, face_score, app_checked, ip)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [who.orgId, who.userId, at, at.slice(0, 10), q.action, q.method, who.platform, place.id, place.name, position.lat, position.lng, position.wide, Math.round(place.distance), device.id, score, appChecked ? 1 : 0, who.ip || null]);
    // the machine's own rules decide late, half day and so on
    const r = await updateAttendanceFromPunches(who.userId, who.orgId, [...new Set([day.check_in, day.check_out, at].filter(Boolean))].sort(), conn);
    if (!r?.synced) throw new Error(`attendance was not written (${r?.reason})`);
    await conn.query("UPDATE punch_devices SET last_used_at = NOW() WHERE id = ?", [device.id]);
    await conn.commit();
    return { action: q.action, at, place: place.name, method: q.method };
  } catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }
}

/** Kept so management can see who tried what. Never stops the answer to the person. */
export async function noteRefusal(who, purpose, body, error) {
  let at = { lat: null, lng: null };
  try { at = readPosition(body ?? {}).at; } catch { /* no position was sent */ }
  await db().query("INSERT INTO punch_refusals (org_id, user_id, purpose, code, message, platform, lat, lng, ip) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [who.orgId, who.userId, purpose, error.code ?? "refused", error.message.slice(0, 255), who.platform, at.lat, at.lng, who.ip || null]).catch((e) => console.error("[punch] refusal not saved:", e.message));
}
