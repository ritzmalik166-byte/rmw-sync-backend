/**
 * Sign-in for the mobile app.
 * The phone gets a short access token, which every existing API accepts, and a long refresh token that is swapped for a
 * new one each time it is used. Each phone is a row in mobile_sessions, so it can be signed out from anywhere at once.
 */
import crypto from "crypto";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { pool } from "../db/connect.js";
import { otpEnabled, startLogin, verifyLoginOtp } from "./loginOtp.js";

const db = () => pool.promise();
export const ACCESS_SECONDS = 15 * 60;
const REFRESH_DAYS = 60;
/** A phone that lost the answer to a refresh may repeat it with the old token for this long. */
const RETRY_SECONDS = 60;
const MAX_SESSIONS = 5;
const TRIES = 5;
const LOCK_MS = 15 * 60_000;

const fail = (status, message, code) => Object.assign(new Error(message), { status, code });
const sha = (v) => crypto.createHash("sha256").update(v).digest("hex");
/** Changes when the password changes, without storing anything about the password itself. */
const passwordMark = (user) => crypto.createHmac("sha256", `${process.env.JWT_SECRET}:mobile-password`).update(user.user_password).digest("hex");
const text = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "") || null;
const signedOut = () => fail(401, "Your session has ended. Please sign in again.", "session_ended");

// ---------------------------------------------------------------- wrong passwords

const failures = new Map(); // "email|address" -> { count, until }
const NO_USER_HASH = bcrypt.hashSync(crypto.randomBytes(16).toString("hex"), 10);

function checkLock(key) {
  const f = failures.get(key);
  if (!f) return;
  if (f.until <= Date.now()) failures.delete(key);
  else if (f.count >= TRIES) throw fail(429, `Too many wrong passwords. Try again in ${Math.ceil((f.until - Date.now()) / 60_000)} minutes.`, "locked");
}
function countTry(key) {
  if (failures.size > 5000) for (const [k, f] of failures) if (f.until <= Date.now()) failures.delete(k);
  failures.set(key, { count: (failures.get(key)?.count ?? 0) + 1, until: Date.now() + LOCK_MS });
}

// ---------------------------------------------------------------- who is signing in

/** The organizations this person can open, with their role in each. Empty when they have left. */
async function organizationsOf(userId) {
  const [rows] = await db().query(
    `SELECT o.id AS org_id, o.org_name, r.id AS role_id, r.role_name, o.owner_id = u.id AS is_owner,
            IF(LOWER(r.role_name) = 'manager', 'management', COALESCE(dm.dashboard_type, IF(LOWER(r.role_name) = 'admin', 'management', 'employee'))) AS dashboard_type
     FROM apt_users u
     JOIN apt_user_roles ur ON ur.user_id = u.id
     JOIN apt_roles r ON r.id = ur.role_id
     JOIN apt_organizations o ON o.id = ur.org_id
     LEFT JOIN apt_org_members m ON m.user_id = u.id AND m.org_id = o.id
     LEFT JOIN dashboard_management dm ON dm.employee_id = u.id AND dm.org_id = o.id
     WHERE u.id = ? AND (m.is_active = 1 OR o.owner_id = u.id)
     ORDER BY o.id`, [userId]);
  const seen = new Set();
  return rows.filter((r) => !seen.has(r.org_id) && seen.add(r.org_id)).map((r) => ({ ...r, is_owner: Boolean(r.is_owner) }));
}

async function activeOrganizations(userId) {
  const organizations = await organizationsOf(userId);
  if (!organizations.length) throw fail(403, "Your account is not active in any organization. Please contact HR.", "no_organization");
  return organizations;
}

async function describe(user, sid) {
  const organizations = await activeOrganizations(user.id);
  const first = organizations[0];
  const access_token = jwt.sign(
    { user_id: user.id, user_email: user.user_email, user_role_id: first.role_id, user_role_name: first.role_name, sid, client: "mobile" },
    process.env.JWT_SECRET, { expiresIn: ACCESS_SECONDS });
  return {
    access_token, expires_in: ACCESS_SECONDS, organizations,
    user: { user_id: user.id, user_name: user.user_name, user_email: user.user_email, user_image: user.user_image ?? null },
  };
}

// ---------------------------------------------------------------- sign in, refresh, sign out

/** Checks the password. Answers with a login token for the code step, or with the session when codes are switched off. */
export async function signIn({ email, password, device }, address) {
  const name = typeof email === "string" ? email.trim().toLowerCase() : "";
  if (!name || typeof password !== "string" || !password) throw fail(400, "Enter your email and password.");
  const key = `${name}|${address}`;
  checkLock(key);
  countTry(key); // counted first, so many guesses at the same moment cannot slip past the limit

  const [[user]] = await db().query("SELECT * FROM apt_users WHERE user_email = ?", [name]);
  // compare even when the email is unknown, so the time taken gives nothing away
  const right = await bcrypt.compare(password, user?.user_password ?? NO_USER_HASH);
  if (!user || !right) throw fail(401, "The email or password is not right.", "wrong_password");
  if (Number(user.is_super_admin) === 1) throw fail(403, "This account can only be used on the website.", "web_only");

  await activeOrganizations(user.id);
  failures.delete(key);
  return otpEnabled() ? startLogin(user, "mobile") : openSession(user, device);
}

/** The code sent by SMS or email opens the session. */
export async function verifySignIn({ login_token, otp, device }) {
  return openSession(await verifyLoginOtp({ login_token, otp }, "mobile"), device);
}

async function openSession(user, device) {
  const sid = crypto.randomUUID();
  const session = await describe(user, sid);
  const refresh_token = crypto.randomBytes(48).toString("base64url");
  await db().query(
    `INSERT INTO mobile_sessions (id, user_id, refresh_hash, password_mark, device_name, platform, app_version, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, NOW() + INTERVAL ? DAY)`,
    [sid, user.id, sha(refresh_token), passwordMark(user), text(device?.name, 120), text(device?.platform, 20), text(device?.version, 20), REFRESH_DAYS]);
  // the oldest phones are signed out beyond the limit
  const [old] = await db().query("SELECT id FROM mobile_sessions WHERE user_id = ? AND revoked_at IS NULL AND id <> ? ORDER BY rotated_at DESC LIMIT 100 OFFSET ?", [user.id, sid, MAX_SESSIONS - 1]);
  if (old.length) await db().query("UPDATE mobile_sessions SET revoked_at = NOW(), revoked_reason = 'too_many' WHERE id IN (?)", [old.map((s) => s.id)]);
  return { ...session, refresh_token };
}

export async function refresh(token) {
  if (typeof token !== "string" || !token) throw signedOut();
  const hash = sha(token);
  const [[s]] = await db().query(
    `SELECT s.*, s.expires_at <= NOW() AS expired, TIMESTAMPDIFF(SECOND, s.rotated_at, NOW()) AS age
     FROM mobile_sessions s WHERE s.refresh_hash = ? OR s.previous_hash = ? LIMIT 1`, [hash, hash]);
  if (!s || s.revoked_at || s.expired) throw signedOut();
  if (s.refresh_hash !== hash && s.age > RETRY_SECONDS) {
    // an already used token has come back: somebody else may hold a copy, so nobody keeps this session
    await revoke(s.user_id, s.id, "token_reused");
    throw signedOut();
  }
  const [[user]] = await db().query("SELECT * FROM apt_users WHERE id = ?", [s.user_id]);
  if (!user || Number(user.is_super_admin) === 1) throw signedOut();
  if (passwordMark(user) !== s.password_mark) {
    await revoke(s.user_id, s.id, "password_changed");
    throw fail(401, "Your password was changed. Please sign in again.", "session_ended");
  }
  const session = await describe(user, s.id);
  const refresh_token = crypto.randomBytes(48).toString("base64url");
  const [done] = await db().query(
    `UPDATE mobile_sessions SET previous_hash = ?, refresh_hash = ?, rotated_at = NOW(), expires_at = NOW() + INTERVAL ? DAY
     WHERE id = ? AND refresh_hash = ? AND revoked_at IS NULL`, [hash, sha(refresh_token), REFRESH_DAYS, s.id, s.refresh_hash]);
  if (!done.affectedRows) throw fail(409, "The session was just refreshed. Try again.", "retry");
  return { ...session, refresh_token };
}

export async function revoke(userId, sid, reason = "signed_out") {
  const [done] = await db().query("UPDATE mobile_sessions SET revoked_at = NOW(), revoked_reason = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL", [reason, sid, userId]);
  return done.affectedRows > 0;
}

/** Signing out uses the refresh token, so it also works when the short access token has already run out. */
export async function signOut(token) {
  if (typeof token !== "string" || !token) return false;
  const [done] = await db().query("UPDATE mobile_sessions SET revoked_at = NOW(), revoked_reason = 'signed_out' WHERE (refresh_hash = ? OR previous_hash = ?) AND revoked_at IS NULL", [sha(token), sha(token)]);
  return done.affectedRows > 0;
}

/** Asked on every request made with a mobile token, so a signed-out phone stops working at once. */
export async function isSessionActive(sid, userId) {
  const [[s]] = await db().query("SELECT 1 AS ok FROM mobile_sessions WHERE id = ? AND user_id = ? AND revoked_at IS NULL AND expires_at > NOW()", [String(sid), userId]);
  return Boolean(s);
}

export async function listSessions(userId, currentSid) {
  const [rows] = await db().query(
    "SELECT id, device_name, platform, created_at, rotated_at AS last_used_at FROM mobile_sessions WHERE user_id = ? AND revoked_at IS NULL AND expires_at > NOW() ORDER BY rotated_at DESC", [userId]);
  return rows.map((r) => ({ ...r, is_current: r.id === currentSid }));
}
