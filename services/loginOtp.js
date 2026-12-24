/**
 * The second step of every login: a code sent by SMS or email, whichever the person picks.
 * The right password gives a short-lived login token, which only works here. The code turns it into a real session.
 */
import crypto from "crypto";
import jwt from "jsonwebtoken";
import { pool } from "../db/connect.js";
import { isRealAddress, mailConfigured, sendMail } from "./policy/mailer.js";
import { mobileNumber, sendOtpSms, smsConfigured } from "./sms.js";

const db = () => pool.promise();
const fail = (status, message, code) => Object.assign(new Error(message), { status, code });

const LOGIN_MINUTES = 15;
const CODE_MINUTES = 5;
const CODE_TRIES = 5;
const WAIT_SECONDS = 60;
const CODES_PER_HOUR = 5;

/** On unless .env says LOGIN_OTP_ENABLED=false. */
export const otpEnabled = () => String(process.env.LOGIN_OTP_ENABLED ?? "").trim().toLowerCase() !== "false";

// Signed with a different secret from sessions, so the APIs never accept a login token as a session.
const tokenSecret = () => `${process.env.JWT_SECRET}:login-otp`;
const hmac = (text) => crypto.createHmac("sha256", process.env.EMAIL_OTP_SECRET || process.env.JWT_SECRET).update(text).digest("hex");
const hashCode = (loginId, code) => hmac(`login:${loginId}:${code}`);
const passwordMark = (user) => hmac(`login-password:${user.user_password}`);

const maskEmail = (email) => email.replace(/^(.)(.*)(@.*)$/, (_, a, b, c) => a + "*".repeat(Math.max(2, Math.min(6, b.length))) + c);

function channelsOf(user) {
  const channels = [];
  const number = mobileNumber(user.user_phone);
  if (number && smsConfigured()) channels.push({ channel: "sms", sent_to: `******${number.slice(-4)}` });
  if (isRealAddress(user.user_email) && mailConfigured()) channels.push({ channel: "email", sent_to: maskEmail(user.user_email) });
  return channels;
}

/** Called once the password is right. `client` is "web" or "mobile"; the token works only where it was asked for. */
export function startLogin(user, client) {
  const channels = channelsOf(user);
  if (!channels.length) throw fail(403, "There is no mobile number or email on your account that can receive a code. Please contact HR.", "no_otp_channel");
  const login_token = jwt.sign({ user_id: user.id, client, mark: passwordMark(user) }, tokenSecret(), { expiresIn: LOGIN_MINUTES * 60, jwtid: crypto.randomUUID() });
  return { otp_required: true, login_token, channels };
}

async function readLogin(token, client) {
  const ended = () => fail(401, "This login has expired. Enter your password again.", "login_expired");
  let login;
  try { login = jwt.verify(typeof token === "string" ? token : "", tokenSecret()); } catch { throw ended(); }
  const [[user]] = await db().query("SELECT * FROM apt_users WHERE id = ?", [login.user_id]);
  if (!user || login.client !== client || login.mark !== passwordMark(user)) throw ended();
  return { user, loginId: login.jti };
}

export async function sendLoginOtp({ login_token, channel } = {}, client) {
  const { user, loginId } = await readLogin(login_token, client);
  const target = channelsOf(user).find((c) => c.channel === channel);
  if (!target) throw fail(400, "Choose where to receive the code.", "bad_channel");

  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
  const conn = await db().getConnection();
  let id;
  try {
    await conn.beginTransaction();
    await conn.query("SELECT id FROM apt_users WHERE id = ? FOR UPDATE", [user.id]); // one request at a time per person
    const [[recent]] = await conn.query(
      `SELECT COUNT(*) AS hour, MAX(TIMESTAMPDIFF(SECOND, NOW(), created_at + INTERVAL ? SECOND)) AS wait
       FROM login_otp_codes WHERE user_id = ? AND created_at > NOW() - INTERVAL 1 HOUR`, [WAIT_SECONDS, user.id]);
    if (Number(recent.wait) > 0) throw fail(429, `A code was just sent. Try again in ${recent.wait} seconds.`, "wait");
    if (recent.hour >= CODES_PER_HOUR) throw fail(429, "Too many codes requested. Try again in an hour.", "too_many_codes");
    await conn.query("DELETE FROM login_otp_codes WHERE user_id = ? AND created_at < NOW() - INTERVAL 1 DAY", [user.id]);
    const [added] = await conn.query(
      "INSERT INTO login_otp_codes (user_id, login_id, channel, code_hash, expires_at) VALUES (?, ?, ?, ?, NOW() + INTERVAL ? MINUTE)",
      [user.id, loginId, channel, hashCode(loginId, code), CODE_MINUTES]);
    id = added.insertId;
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }

  try {
    const sent = channel === "sms" ? await sendOtpSms(user.user_phone, code) : await sendMail({
      to: user.user_email, subject: "Your login code",
      text: `Hello ${user.user_name},\n\nYour login code is ${code}. It works for ${CODE_MINUTES} minutes and can be used once.\n\nIf you are not signing in, somebody knows your password. Do not share the code, and change your password.`,
    });
    if (!sent) throw new Error("not sent");
  } catch (err) {
    console.error(`[login-otp] ${channel}:`, err.message);
    // The row stays, so failed sends count towards the limits too; the code itself can no longer be used.
    await db().query("UPDATE login_otp_codes SET used_at = NOW(), created_at = created_at - INTERVAL ? SECOND WHERE id = ?", [WAIT_SECONDS, id]);
    throw fail(502, `The ${channel === "sms" ? "SMS" : "email"} could not be sent. Try again or use another option.`, "send_failed");
  }
  return { ...target, minutes: CODE_MINUTES, wait_seconds: WAIT_SECONDS };
}

/** Returns the user once the code is right. Each code works once. */
export async function verifyLoginOtp({ login_token, otp } = {}, client) {
  const { user, loginId } = await readLogin(login_token, client);
  const code = typeof otp === "string" ? otp.trim() : "";
  if (!/^\d{6}$/.test(code)) throw fail(400, "Enter the 6-digit code.", "bad_code");
  const [[row]] = await db().query("SELECT id, code_hash FROM login_otp_codes WHERE login_id = ? ORDER BY id DESC LIMIT 1", [loginId]);
  // counted before the compare, so many guesses at the same moment cannot slip past the limit
  const [tried] = row
    ? await db().query("UPDATE login_otp_codes SET attempts = attempts + 1 WHERE id = ? AND attempts < ? AND used_at IS NULL AND expires_at > NOW()", [row.id, CODE_TRIES])
    : [{ affectedRows: 0 }];
  if (!tried.affectedRows) throw fail(400, "This code has expired. Send a new one.", "code_expired");
  if (!crypto.timingSafeEqual(Buffer.from(row.code_hash), Buffer.from(hashCode(loginId, code)))) throw fail(400, "That code is not right. Check the latest message.", "wrong_code");
  const [used] = await db().query("UPDATE login_otp_codes SET used_at = NOW() WHERE id = ? AND used_at IS NULL", [row.id]);
  if (!used.affectedRows) throw fail(400, "This code has already been used. Send a new one.", "code_expired");
  return user;
}
