/**
 * Rules for employees editing their own profile.
 * Everything except the photo must be confirmed with the current password or a code emailed to the address on file.
 * Every change is written to apt_user_activity_logs and sent to the reporting manager and HR.
 */
import crypto from "crypto";
import bcrypt from "bcryptjs";
import { pool } from "../db/connect.js";
import { isRealAddress, mailConfigured, sendMail } from "./policy/mailer.js";

const db = () => pool.promise();
export const fail = (status, message) => Object.assign(new Error(message), { status });

const CODE_MINUTES = 10;
const CODE_TRIES = 5;
const CODE_WAIT_SECONDS = 60;
const CODES_PER_HOUR = 5;
const PASSWORD_TRIES = 5;
const LOCK_MS = 15 * 60_000;

export const FIELD_LABEL = {
  photo: "profile photo", email: "email address", phone: "phone number", password: "password",
  current_address: "current address", permanent_address: "permanent address",
};
const ACTION = "PROFILE_";
const ADDRESS_FIELDS = { house_number: 100, street: 255, village_name: 255, city: 100, district: 100, state: 100, country: 100, zip_code: 20 };

// ---------------------------------------------------------------- input rules

const clean = (v) => String(v ?? "").trim();

/** Returns the value to store, or throws a 400 with a message for the employee. */
export function checkValue(field, value) {
  if (field === "email") {
    const email = clean(value).toLowerCase();
    if (email.length > 350 || !isRealAddress(email)) throw fail(400, "Enter a real email address that can receive mail.");
    return email;
  }
  if (field === "phone") {
    let digits = clean(value).replace(/[\s()-]/g, "").replace(/^\+91/, "");
    if (digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);
    if (!/^[6-9]\d{9}$/.test(digits)) throw fail(400, "Enter a valid 10-digit mobile number.");
    return digits;
  }
  if (field === "password") {
    const password = typeof value === "string" ? value : "";
    if (password.length < 8) throw fail(400, "The new password needs at least 8 characters.");
    if (Buffer.byteLength(password) > 72) throw fail(400, "The new password is too long.");
    if (!/[A-Za-z]/.test(password) || !/\d/.test(password)) throw fail(400, "Use at least one letter and one number in the new password.");
    return password;
  }
  if (field === "current_address" || field === "permanent_address") {
    const src = value && typeof value === "object" ? value : {};
    const address = {};
    for (const [key, max] of Object.entries(ADDRESS_FIELDS)) {
      const v = clean(src[key]);
      if (v.length > max) throw fail(400, `${key.replace("_", " ")} must be ${max} characters or less.`);
      address[key] = v || null;
    }
    if (!address.house_number && !address.street && !address.village_name) throw fail(400, "Enter the house number, street or village.");
    if (!address.city || !address.state || !address.zip_code) throw fail(400, "City, state and PIN code are required.");
    address.country ??= "India";
    if (/^india$/i.test(address.country) && !/^[1-9]\d{5}$/.test(address.zip_code)) throw fail(400, "Enter a valid 6-digit PIN code.");
    return address;
  }
  throw fail(400, "This detail cannot be changed here.");
}

// ---------------------------------------------------------------- confirming who is asking

const wrongPasswords = new Map(); // user id -> { n, until }

async function checkPassword(userId, password, hash) {
  const state = wrongPasswords.get(userId);
  const locked = state && state.until > Date.now();
  if (locked && state.n >= PASSWORD_TRIES) throw fail(429, "Too many wrong passwords. Try again in 15 minutes.");
  // counted before the slow compare, so parallel guesses cannot slip past the limit
  const next = { n: (locked ? state.n : 0) + 1, until: Date.now() + LOCK_MS };
  wrongPasswords.set(userId, next);
  if (await bcrypt.compare(password, hash)) return void wrongPasswords.delete(userId);
  const left = PASSWORD_TRIES - next.n;
  throw fail(400, left > 0 ? `That password is not right. ${left} ${left === 1 ? "try" : "tries"} left.` : "Too many wrong passwords. Try again in 15 minutes.");
}

const hashCode = (userId, code) => crypto.createHmac("sha256", process.env.JWT_SECRET).update(`profile-code:${userId}:${code}`).digest("hex");

/** Checks a code and returns its row id. The caller marks it used together with the change. */
async function checkCode(userId, code, email) {
  const [[row]] = await db().query("SELECT id, code_hash, sent_to FROM profile_email_codes WHERE user_id = ? ORDER BY id DESC LIMIT 1", [userId]);
  const [tried] = row
    ? await db().query("UPDATE profile_email_codes SET attempts = attempts + 1 WHERE id = ? AND attempts < ? AND used_at IS NULL AND expires_at > NOW()", [row.id, CODE_TRIES])
    : [{ affectedRows: 0 }];
  if (!tried.affectedRows || row.sent_to !== email) throw fail(400, "This code has expired. Send a new one.");
  if (!crypto.timingSafeEqual(Buffer.from(row.code_hash), Buffer.from(hashCode(userId, code)))) throw fail(400, "That code is not right. Check the latest email.");
  return row.id;
}

const mask = (email) => email.replace(/^(.)(.*)(@.*)$/, (_, a, b, c) => a + "*".repeat(Math.max(2, Math.min(6, b.length))) + c);

/** Ask for the login password again before something private. Shares the wrong-password limit with profile changes. */
export async function confirmPassword(userId, password) {
  if (typeof password !== "string" || !password) throw fail(400, "Enter your password.");
  const [[account]] = await db().query("SELECT user_password FROM apt_users WHERE id = ?", [userId]);
  if (!account) throw fail(404, "Account not found.");
  await checkPassword(userId, password, account.user_password);
}

/** Whether a code can be emailed to this person, and if not, why. */
export function emailCodeStatus(email) {
  if (!isRealAddress(email)) return { available: false, sent_to: null, reason: "There is no real email address on your account yet, so a code cannot be sent. Ask HR to reset your password." };
  if (!mailConfigured()) return { available: false, sent_to: null, reason: "The portal cannot send email yet. Ask HR to reset your password." };
  return { available: true, sent_to: mask(email), reason: null };
}

export async function sendEmailCode(userId) {
  const [[user]] = await db().query("SELECT user_name, user_email FROM apt_users WHERE id = ?", [userId]);
  if (!user) throw fail(404, "Account not found.");
  const status = emailCodeStatus(user.user_email);
  if (!status.available) throw fail(409, status.reason);

  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
  const conn = await db().getConnection();
  let id;
  try {
    await conn.beginTransaction();
    await conn.query("SELECT id FROM apt_users WHERE id = ? FOR UPDATE", [userId]); // one request at a time per person
    const [[recent]] = await conn.query(
      `SELECT COUNT(*) AS hour, SUM(created_at > NOW() - INTERVAL ? SECOND) AS minute
       FROM profile_email_codes WHERE user_id = ? AND created_at > NOW() - INTERVAL 1 HOUR`, [CODE_WAIT_SECONDS, userId]);
    if (Number(recent.minute)) throw fail(429, "A code was just sent. Wait a minute before asking for another.");
    if (recent.hour >= CODES_PER_HOUR) throw fail(429, "Too many codes requested. Try again in an hour.");
    const [added] = await conn.query(
      "INSERT INTO profile_email_codes (user_id, code_hash, sent_to, expires_at) VALUES (?, ?, ?, NOW() + INTERVAL ? MINUTE)",
      [userId, hashCode(userId, code), user.user_email, CODE_MINUTES]);
    id = added.insertId;
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
  try {
    const sent = await sendMail({
      to: user.user_email, subject: "Your code to update your profile",
      text: `Hello ${user.user_name},\n\nYour code is ${code}. It works for ${CODE_MINUTES} minutes and can be used once.\n\nIf you did not ask for this, do not share the code and tell HR.`,
    });
    if (!sent) throw new Error("mail not sent");
  } catch (err) {
    console.error("sendEmailCode:", err.message);
    await db().query("DELETE FROM profile_email_codes WHERE id = ?", [id]);
    throw fail(502, "The email could not be sent. Try again later or use your password.");
  }
  return { sent_to: status.sent_to, minutes: CODE_MINUTES, wait_seconds: CODE_WAIT_SECONDS };
}

// ---------------------------------------------------------------- who is told

/** Reporting manager (department manager, else team lead, else the owner) and everyone with the HR role. Never the person themselves. */
export async function getWatchers(orgId, userId, conn = db()) {
  const [rows] = await conn.query(
    `SELECT u.id AS user_id, u.user_name, u.user_email, MAX(x.kind = 'manager') AS is_manager
     FROM (
       SELECT COALESCE(
         (SELECT l.manager_id FROM org_reporting_lines l WHERE l.user_id = ? AND l.org_id = o.id AND l.is_reporting = 1
          ORDER BY l.team_id LIMIT 1), o.owner_id) AS id, 'manager' AS kind
       FROM apt_organizations o WHERE o.id = ?
       UNION ALL
       SELECT ur.user_id, 'hr' FROM apt_user_roles ur
         JOIN apt_roles r ON r.id = ur.role_id AND r.org_id = ur.org_id
         JOIN apt_org_members om ON om.user_id = ur.user_id AND om.org_id = ur.org_id AND om.is_active = 1
        WHERE ur.org_id = ? AND LOWER(r.role_name) = 'hr'
     ) x JOIN apt_users u ON u.id = x.id
     WHERE u.id <> ? GROUP BY u.id, u.user_name, u.user_email ORDER BY is_manager DESC, u.user_name`,
    [userId, orgId, orgId, userId]);
  return rows;
}

const notify = (conn, orgId, userId, type, title, body, key) => conn.query(
  `INSERT INTO portal_notifications (org_id, user_id, type, title, body, dedupe_key) VALUES (?, ?, ?, ?, ?, ?)`,
  [orgId, userId, type, title.slice(0, 200), body.slice(0, 600), key]);

/** Log one change and tell the manager and HR, inside the caller's transaction. Returns the emails to send after commit. */
async function record(conn, { orgId, user, field, oldValue, newValue, confirmedBy }) {
  const [log] = await conn.query(
    `INSERT INTO apt_user_activity_logs (performed_by, affected_user_id, org_id, action_type, old_value, new_value, action_reason) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [user.id, user.id, orgId, ACTION + field.toUpperCase(), JSON.stringify({ value: oldValue }), JSON.stringify({ value: newValue, confirmed_by: confirmedBy }),
      `Employee updated their own ${FIELD_LABEL[field]}`]);
  // Addresses and passwords stay out of the message; HR can open the employee record for the address.
  const detail = field === "email" ? ` New email: ${newValue}.` : field === "phone" ? ` New number: ${newValue}.` : "";
  const how = confirmedBy === "password" ? " Confirmed with their password." : confirmedBy === "code" ? " Confirmed with an email code." : "";
  const title = `${user.user_name} updated their ${FIELD_LABEL[field]}`;
  const watchers = await getWatchers(orgId, user.id, conn);
  for (const w of watchers) await notify(conn, orgId, w.user_id, "profile_update", title, `${detail}${how}`.trim() || "See the new photo on their profile.", `profile:${log.insertId}`);
  await notify(conn, orgId, user.id, "profile_mine", `Your ${FIELD_LABEL[field]} was updated`, "Your reporting manager and HR have been told. If this was not you, contact HR now.", `profile:${log.insertId}`);

  const mails = watchers.map((w) => ({ to: w.user_email, subject: title, text: `Hello ${w.user_name},\n\n${title}.${detail}${how}\n\nThis was done by the employee in the portal.` }));
  if (field !== "photo") mails.push({ // the address on file before the change
    to: user.user_email, subject: `Your ${FIELD_LABEL[field]} was updated`,
    text: `Hello ${user.user_name},\n\nYour ${FIELD_LABEL[field]} was updated in the portal.\n\nIf this was not you, contact HR now.` });
  return mails;
}

const sendAll = (mails) => Promise.allSettled(mails.map(sendMail)).then((all) => {
  for (const r of all) if (r.status === "rejected") console.error("profile update mail:", r.reason?.message);
});

// ---------------------------------------------------------------- changes

/** Change one detail after confirming with { password } or { code }. */
export async function updateDetail({ orgId, userId, field, value, password, code }) {
  const next = checkValue(field, value);
  const [[account]] = await db().query("SELECT user_email, user_password FROM apt_users WHERE id = ?", [userId]);
  if (!account) throw fail(404, "Account not found.");
  const byCode = !password && Boolean(clean(code));
  let codeId = null;
  if (byCode) codeId = await checkCode(userId, clean(code), account.user_email);
  else if (typeof password === "string" && password) await checkPassword(userId, password, account.user_password);
  else throw fail(400, "Confirm with your password or an email code.");
  if (field === "password" && await bcrypt.compare(next, account.user_password)) throw fail(400, "Choose a password different from the current one.");
  const newHash = field === "password" ? await bcrypt.hash(next, 10) : null;

  const conn = await db().getConnection();
  let mails;
  try {
    await conn.beginTransaction();
    const [[user]] = await conn.query("SELECT id, user_name, user_email, user_phone, user_password FROM apt_users WHERE id = ? FOR UPDATE", [userId]);
    if (user.user_password !== account.user_password || user.user_email !== account.user_email) throw fail(409, "Your account changed a moment ago. Please try again.");
    if (codeId) {
      const [used] = await conn.query("UPDATE profile_email_codes SET used_at = NOW() WHERE id = ? AND used_at IS NULL", [codeId]);
      if (!used.affectedRows) throw fail(400, "This code was already used. Send a new one.");
    }
    let oldValue = null;
    if (field === "email") {
      oldValue = user.user_email;
      if (oldValue.toLowerCase() === next) throw fail(400, "This is already your email address.");
      await conn.query("UPDATE apt_users SET user_email = ? WHERE id = ?", [next, userId]);
    } else if (field === "phone") {
      oldValue = user.user_phone;
      if (oldValue === next) throw fail(400, "This is already your phone number.");
      await conn.query("UPDATE apt_users SET user_phone = ? WHERE id = ?", [next, userId]);
    } else if (field === "password") {
      await conn.query("UPDATE apt_users SET user_password = ? WHERE id = ?", [newHash, userId]);
    } else {
      const type = field === "current_address" ? "current" : "permanent";
      const [[row]] = await conn.query("SELECT * FROM user_address WHERE user_id = ? AND org_id = ? AND address_type = ? ORDER BY id DESC LIMIT 1", [userId, orgId, type]);
      oldValue = row ? Object.fromEntries(Object.keys(ADDRESS_FIELDS).map((k) => [k, row[k]])) : null;
      if (oldValue && Object.keys(ADDRESS_FIELDS).every((k) => (oldValue[k] ?? null) === next[k])) throw fail(400, "You have not changed anything yet.");
      const stored = { ...next, is_from_village: next.village_name ? 1 : 0 };
      if (row) await conn.query("UPDATE user_address SET ? WHERE id = ?", [stored, row.id]);
      else await conn.query("INSERT INTO user_address SET ?", [{ ...stored, user_id: userId, org_id: orgId, address_type: type }]);
    }
    mails = await record(conn, { orgId, user, field, oldValue, newValue: field === "password" ? null : next, confirmedBy: byCode ? "code" : "password" });
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    if (err.code === "ER_DUP_ENTRY" && field === "email") throw fail(409, "Another account already uses this email address.");
    throw err;
  } finally {
    conn.release();
  }
  void sendAll(mails);
}

/** Store an uploaded photo's address. Needs no password. Returns the previous one so it can be cleaned up. */
export async function updatePhoto({ orgId, userId, url }) {
  const conn = await db().getConnection();
  let mails, previous;
  try {
    await conn.beginTransaction();
    const [[user]] = await conn.query("SELECT id, user_name, user_email, user_image FROM apt_users WHERE id = ? FOR UPDATE", [userId]);
    if (!user) throw fail(404, "Account not found.");
    previous = user.user_image;
    await conn.query("UPDATE apt_users SET user_image = ? WHERE id = ?", [url, userId]);
    mails = await record(conn, { orgId, user, field: "photo", oldValue: previous, newValue: url, confirmedBy: null });
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
  void sendAll(mails);
  return previous;
}

/** What the My Info page needs to show and edit these details. */
export async function getEditable(orgId, userId) {
  const [[[user]], [addresses], [changes], watchers] = await Promise.all([
    db().query("SELECT user_email, user_phone FROM apt_users WHERE id = ?", [userId]),
    db().query("SELECT * FROM user_address WHERE user_id = ? AND org_id = ? ORDER BY id", [userId, orgId]),
    db().query(
      `SELECT id, LOWER(SUBSTRING(action_type, ?)) AS field, JSON_VALUE(new_value, '$.confirmed_by') AS confirmed_by,
              DATE_FORMAT(created_at, '%Y-%m-%d %H:%i:%s') AS changed_at
       FROM apt_user_activity_logs WHERE affected_user_id = ? AND performed_by = ? AND org_id = ? AND action_type IN (?) ORDER BY id DESC LIMIT 10`,
      [ACTION.length + 1, userId, userId, orgId, Object.keys(FIELD_LABEL).map((f) => ACTION + f.toUpperCase())]),
    getWatchers(orgId, userId),
  ]);
  const pick = (type) => {
    const row = addresses.filter((a) => a.address_type === type).at(-1);
    return row ? Object.fromEntries(Object.keys(ADDRESS_FIELDS).map((k) => [k, row[k]])) : null;
  };
  return {
    email: user.user_email, email_is_real: isRealAddress(user.user_email), phone: user.user_phone,
    current_address: pick("current"), permanent_address: pick("permanent"),
    email_code: emailCodeStatus(user.user_email), changes,
    informed: watchers.map((w) => ({ user_id: w.user_id, user_name: w.user_name, is_manager: Boolean(Number(w.is_manager)) })),
  };
}
