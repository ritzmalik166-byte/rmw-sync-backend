// Works on a real database, so only on a throwaway copy:
//   DB_NAME=<copy ending in _test> node --test --test-force-exit tests/loginOtp.test.mjs
// Nothing is really sent: the SMS gateway is a local server and email is not used.
import test, { before } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import bcrypt from "bcryptjs";
import express from "express";
import jwt from "jsonwebtoken";

const skip = !String(process.env.DB_NAME ?? "").endsWith("_test") && "needs a database whose name ends in _test";
const EMAIL = "otp.person@rmw.local", PASSWORD = "Right-pass-1";
let conn, base, user, gatewayFails = false;
const texts = [];
const all = async (sql, ...v) => (await conn.query(sql, v))[0];
const listen = (server) => new Promise((ok) => server.listen(0, "127.0.0.1", () => ok(`http://127.0.0.1:${server.address().port}`)));
const post = async (path, body) => {
  const res = await fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, ...(await res.json()) };
};
const login = () => post("/api/auth/login", { email: EMAIL, password: PASSWORD });
const send = (login_token, channel = "sms", at = "/api/auth") => post(`${at}/login/send-otp`, { login_token, channel });
const verify = (login_token, otp, at = "/api/auth") => post(`${at}/login/verify-otp`, { login_token, otp });
const lastCode = () => texts.at(-1).get("message").match(/\d{6}/)[0];
const wrongCode = () => String((Number(lastCode()) + 1) % 1_000_000).padStart(6, "0");
const forget = () => all("DELETE FROM login_otp_codes WHERE user_id = ?", user);

before(async () => {
  if (skip) return;
  const gateway = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => { body += d; }).on("end", () => {
      if (!gatewayFails) texts.push(new URLSearchParams(body));
      res.end(JSON.stringify(gatewayFails ? { status: "false", code: "007", description: "Invalid mobile number!" } : { status: "Success", code: "011" }));
    });
  });
  conn = (await import("../db/connect.js")).pool.promise();
  // after connect.js, which loads .env
  Object.assign(process.env, {
    SMS_API_URL: await listen(gateway), SMS_API_KEY: "k", SMS_SENDER_ID: "TEST", SMS_OTP_TEMPLATE: "{otp} is your code",
    SMTP_HOST: "", LOGIN_OTP_ENABLED: "true",
  });
  await (await import("../db/ensureLoginOtpSchema.js")).ensureLoginOtpSchema();
  await (await import("../db/ensureMobileSchema.js")).ensureMobileSchema();
  await all("DELETE FROM apt_users WHERE user_email = ?", EMAIL);
  user = (await all("INSERT INTO apt_users (user_name, user_email, user_password, user_phone) VALUES ('Otp Person', ?, ?, '9876543210')", EMAIL, await bcrypt.hash(PASSWORD, 4))).insertId;
  const [role] = await all("SELECT id, org_id FROM apt_roles WHERE role_name = 'employee' AND org_id = 1 LIMIT 1");
  await all("INSERT INTO apt_user_roles (user_id, role_id, org_id) VALUES (?, ?, ?)", user, role.id, role.org_id);
  await all("INSERT INTO apt_org_members (user_id, org_id, is_active) VALUES (?, ?, 1)", user, role.org_id);
  const app = express();
  app.use(express.json());
  app.use("/api/auth", (await import("../routes/admin.auth.routes.js")).default);
  app.use("/api/mobile-auth", (await import("../routes/mobile.auth.routes.js")).default);
  base = await listen(createServer(app));
});

test("login codes", { skip }, async (t) => {
  await t.test("the password alone gives no session, and the login token opens no API", async () => {
    assert.equal((await post("/api/auth/login", { email: EMAIL, password: "nope" })).status, 401);
    const r = await login();
    assert.equal(r.status, 200);
    assert.equal(r.token, undefined);
    assert.deepEqual(r.channels, [{ channel: "sms", sent_to: "******3210" }]);
    const me = await fetch(`${base}/api/auth/get-me`, { headers: { Authorization: `Bearer ${r.login_token}` } });
    assert.equal(me.status, 401);
  });
  await t.test("SMS code: right code signs in once, for one day", async () => {
    await forget();
    const { login_token } = await login();
    assert.equal((await verify(login_token, "123456")).code, "code_expired"); // nothing sent yet
    assert.equal((await send(login_token, "email")).code, "bad_channel");
    assert.equal((await send(login_token)).status, 200);
    assert.equal(texts.at(-1).get("number"), "9876543210");
    assert.equal((await verify(login_token, wrongCode())).code, "wrong_code");
    const done = await verify(login_token, lastCode());
    assert.equal(done.status, 200);
    const session = jwt.verify(done.token, process.env.JWT_SECRET);
    assert.equal(session.user_id, user);
    assert.equal(session.exp - session.iat, 86400);
    assert.equal((await verify(login_token, lastCode())).code, "code_expired");
  });
  await t.test("five wrong tries block the right code", async () => {
    await forget();
    const { login_token } = await login();
    await send(login_token);
    await Promise.all(Array.from({ length: 5 }, () => verify(login_token, wrongCode())));
    assert.equal((await verify(login_token, lastCode())).code, "code_expired");
  });
  await t.test("limits: one a minute, five an hour, also across logins", async () => {
    await forget();
    await send((await login()).login_token);
    const { login_token } = await login();
    assert.equal((await send(login_token)).code, "wait");
    for (let i = 0; i < 4; i++) {
      await all("UPDATE login_otp_codes SET created_at = created_at - INTERVAL 61 SECOND WHERE user_id = ?", user);
      assert.equal((await send(login_token)).status, 200);
    }
    await all("UPDATE login_otp_codes SET created_at = created_at - INTERVAL 61 SECOND WHERE user_id = ?", user);
    assert.equal((await send(login_token)).code, "too_many_codes");
  });
  await t.test("expired code, code from another login, changed password", async () => {
    await forget();
    const one = (await login()).login_token, two = (await login()).login_token;
    await send(one);
    assert.equal((await verify(two, lastCode())).code, "code_expired");
    await all("UPDATE login_otp_codes SET expires_at = NOW() - INTERVAL 1 SECOND WHERE user_id = ?", user);
    assert.equal((await verify(one, lastCode())).code, "code_expired");
    await all("UPDATE apt_users SET user_password = ? WHERE id = ?", await bcrypt.hash(PASSWORD, 4), user);
    assert.equal((await verify(one, lastCode())).code, "login_expired");
  });
  await t.test("a failed SMS is reported and can be retried at once", async () => {
    await forget();
    const { login_token } = await login();
    gatewayFails = true;
    assert.equal((await send(login_token)).status, 502);
    gatewayFails = false;
    assert.equal((await send(login_token)).status, 200);
  });
  await t.test("mobile app: needs a code too, and tokens do not cross over", async () => {
    await forget();
    const at = "/api/mobile-auth";
    const { data } = await post(`${at}/login`, { email: EMAIL, password: PASSWORD });
    assert.equal(data.access_token, undefined);
    assert.equal((await send(data.login_token)).code, "login_expired");
    assert.equal((await send(data.login_token, "sms", at)).status, 200);
    const done = await verify(data.login_token, lastCode(), at);
    assert.equal(done.status, 200);
    assert.ok(done.data.access_token && done.data.refresh_token);
  });
  await t.test("no phone and no email: refused. Switched off: password only, still one day", async () => {
    await all("UPDATE apt_users SET user_phone = '000' WHERE id = ?", user);
    assert.equal((await login()).code, "no_otp_channel");
    process.env.LOGIN_OTP_ENABLED = "false";
    const { exp, iat } = jwt.verify((await login()).token, process.env.JWT_SECRET);
    assert.equal(exp - iat, 86400);
    process.env.LOGIN_OTP_ENABLED = "true";
  });
});
