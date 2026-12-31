/** The checks that only need mathematics: distance, signatures, encryption, passkeys. */
import crypto from "node:crypto";
import { verifyAuthenticationResponse, verifyRegistrationResponse } from "@simplewebauthn/server";
import { fail } from "./fail.js";

const rad = (d) => (d * Math.PI) / 180;
/** Metres between two points on the earth. */
export function metres(a, b) {
  const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.min(1, Math.sqrt(h)));
}

export const sha = (value, as = "hex") => crypto.createHash("sha256").update(value).digest(as);

/** Only P-256 keys are taken: the kind that phones keep in their security chip. */
export function readKey(text) {
  try {
    const key = crypto.createPublicKey({ key: Buffer.from(String(text), "base64"), format: "der", type: "spki" });
    if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1") throw new Error("wrong kind");
    return key;
  } catch {
    throw fail(400, "This device could not be recognised. Please try again.", "bad_key");
  }
}
/** Browsers and phones write the same signature in two different ways. */
export function signed(key, data, signature, platform) {
  if (typeof signature !== "string" || !signature) return false;
  try { return crypto.verify("sha256", Buffer.from(data, "utf8"), { key: readKey(key), dsaEncoding: platform === "web" ? "ieee-p1363" : "der" }, Buffer.from(signature, "base64")); }
  catch { return false; }
}

// ---------------------------------------------------------------- faces are stored encrypted

let secret;
function faceKey() {
  const from = process.env.FACE_DATA_KEY || process.env.JWT_SECRET;
  if (!from) throw new Error("FACE_DATA_KEY is not set");
  return (secret ??= Buffer.from(crypto.hkdfSync("sha256", from, "hrms-faces", "v1", 32)));
}
/** `owner` is tied to the content, so a row copied to somebody else in the database cannot be read. */
export function lock(content, owner) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv("aes-256-gcm", faceKey(), iv);
  c.setAAD(Buffer.from(String(owner)));
  const body = Buffer.concat([c.update(content), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]);
}
export function unlock(box, owner) {
  const d = crypto.createDecipheriv("aes-256-gcm", faceKey(), box.subarray(0, 12));
  d.setAAD(Buffer.from(String(owner)));
  d.setAuthTag(box.subarray(12, 28));
  return Buffer.concat([d.update(box.subarray(28)), d.final()]);
}

// ---------------------------------------------------------------- fingerprint in the browser (passkeys: Windows Hello, Touch ID, Android)

const ORIGINS = () => (process.env.PUNCH_WEB_ORIGINS || "https://hr.ritzmediaworld.com,http://localhost:3000,http://localhost:3001").split(",").map((o) => o.trim()).filter(Boolean);
/** Only our own website may ask, and the browser must really have checked the person, not just a tap. */
const rules = () => ({ expectedOrigin: ORIGINS(), expectedRPID: [...new Set(ORIGINS().map((o) => new URL(o).hostname))], requireUserVerification: true });
/** The passkey signs the hash of everything that is sent, so the place and the one-time question cannot be exchanged afterwards. */
export async function newPasskey(credential, data) {
  const r = await verifyRegistrationResponse({ response: credential, expectedChallenge: sha(data, "base64url"), ...rules() }).catch(() => null);
  if (!r?.verified) throw fail(403, "The fingerprint could not be confirmed. Please try again.", "finger_bad");
  const { id, publicKey, counter } = r.registrationInfo.credential;
  return { id, key: Buffer.from(publicKey).toString("base64"), count: counter };
}
export async function checkPasskey(credential, data, device) {
  const r = await verifyAuthenticationResponse({
    response: credential, expectedChallenge: sha(data, "base64url"), ...rules(),
    credential: { id: device.finger_id, publicKey: new Uint8Array(Buffer.from(device.finger_key, "base64")), counter: Number(device.finger_count) },
  }).catch(() => null);
  if (!r?.verified) throw fail(403, "The fingerprint could not be confirmed. Please try again.", "finger_bad");
  return r.authenticationInfo.newCounter;
}
