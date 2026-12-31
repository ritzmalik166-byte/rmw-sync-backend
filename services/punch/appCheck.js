/**
 * Asks Google whether a request comes from the real, unchanged app on a real phone (Play Integrity). This is what stops scripts and changed apps.
 * Off until these are set in .env (see .env.example): PLAY_INTEGRITY_PROJECT, PLAY_INTEGRITY_EMAIL, PLAY_INTEGRITY_KEY.
 */
import jwt from "jsonwebtoken";
import { fail } from "./fail.js";
import { sha } from "./proof.js";

const PACKAGE = () => process.env.PLAY_INTEGRITY_PACKAGE || "com.hrmsportal.app";
const env = (name) => String(process.env[name] ?? "").trim();
export const appCheckOn = () => Boolean(env("PLAY_INTEGRITY_PROJECT") && env("PLAY_INTEGRITY_EMAIL") && env("PLAY_INTEGRITY_KEY"));
export const appCheckProject = () => (appCheckOn() ? env("PLAY_INTEGRITY_PROJECT") : null);

let access = null;
async function googleToken(send) {
  if (access && access.until > Date.now()) return access.token;
  const assertion = jwt.sign({ scope: "https://www.googleapis.com/auth/playintegrity" }, env("PLAY_INTEGRITY_KEY").replace(/\\n/g, "\n"),
    { algorithm: "RS256", issuer: env("PLAY_INTEGRITY_EMAIL"), audience: "https://oauth2.googleapis.com/token", expiresIn: 3600 });
  const res = await send("https://oauth2.googleapis.com/token", { method: "POST", signal: AbortSignal.timeout(10_000), body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }) });
  if (!res.ok) throw new Error(`Google sign-in answered ${res.status}`);
  const j = await res.json();
  access = { token: j.access_token, until: Date.now() + (j.expires_in - 120) * 1000 };
  return access.token;
}

/** The verdict has to be about this very request (`data`), this app and a phone that Google trusts. */
export function judgeVerdict(v, data, now = Date.now()) {
  const r = v?.requestDetails ?? {}, a = v?.appIntegrity ?? {};
  return r.requestPackageName === PACKAGE() && r.requestHash === sha(data, "base64url") && Math.abs(now - Number(r.timestampMillis)) < 5 * 60_000
    && a.appRecognitionVerdict === "PLAY_RECOGNIZED" && a.packageName === PACKAGE() && (v?.deviceIntegrity?.deviceRecognitionVerdict ?? []).includes("MEETS_DEVICE_INTEGRITY");
}

/** @returns {Promise<boolean>} true when Google confirmed it, false when the check is switched off or the phone is not an Android */
export async function checkApp({ platform, os, data, token }, send = fetch) {
  if (!appCheckOn() || platform !== "app" || os !== "android") return false;
  if (typeof token !== "string" || !token) throw fail(403, "Install the app from the Play Store and update it to punch.", "app_unchecked");
  let verdict;
  try {
    const res = await send(`https://playintegrity.googleapis.com/v1/${PACKAGE()}:decodeIntegrityToken`, {
      method: "POST", signal: AbortSignal.timeout(10_000), headers: { "Content-Type": "application/json", Authorization: `Bearer ${await googleToken(send)}` }, body: JSON.stringify({ integrity_token: token }) });
    if (!res.ok) throw new Error(`Play Integrity answered ${res.status}`);
    verdict = (await res.json()).tokenPayloadExternal;
  } catch (e) {
    console.error("[punch] app check:", e.message);
    throw fail(503, "The app could not be checked right now. Please try again.", "app_check_down");
  }
  if (!judgeVerdict(verdict, data)) throw fail(403, "This is not the original app, or the phone has been changed. Install the app from the Play Store.", "app_not_original");
  return true;
}
