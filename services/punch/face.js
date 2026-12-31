/**
 * Face check. The pictures are judged here on the server, never by the phone or the browser: those can be made to say anything.
 *   1. The server asks for poses in a random order (look straight, turn left, turn right, come closer); a photo or a recorded video cannot follow.
 *   2. Anti-spoofing models look for paper and screens.
 *   3. The same person has to be in every picture, and it has to be the person who was approved.
 * Only 128 numbers per person are kept, encrypted. A face cannot be drawn from them again.
 */
import crypto from "node:crypto";
import { Worker } from "node:worker_threads";
import { similarity, unit } from "./faceMath.js";
import { fail } from "./fail.js";
import { proofSettings } from "./settings.js";

const STRAIGHT = 0.16, TURNED = 0.22, CLOSER = 1.2, SAME_TURNED = 0.3, MIN_FACE = 90;

// ---------------------------------------------------------------- the worker

let worker = null, next = 0;
const waiting = new Map();
function stop(error) {
  worker = null;
  for (const w of waiting.values()) { clearTimeout(w.timer); w.reject(error); }
  waiting.clear();
}
function start() {
  const mine = new Worker(new URL("./faceWorker.js", import.meta.url));
  mine.unref(); // the server may stop while it is idle
  mine.on("message", ({ id, results, error }) => {
    const w = waiting.get(id);
    if (!w) return;
    waiting.delete(id); clearTimeout(w.timer);
    if (error) { console.error("[punch] face pictures:", error); w.reject(fail(400, "The pictures could not be read. Please try again.", "face_unreadable")); } else w.resolve(results);
  });
  const broken = (e) => { if (worker === mine) { console.error("[punch] face worker stopped:", e?.message ?? e); stop(fail(503, "The face check is not available right now. Please try again.", "face_down")); } };
  mine.on("error", broken);
  mine.on("exit", broken);
  return mine;
}
/** What is in each JPEG. `live`: which of them the anti-spoofing models look at. */
export function lookAt(frames, live = []) {
  if (waiting.size >= 40) return Promise.reject(fail(503, "Many people are punching right now. Try again in a few seconds.", "busy"));
  worker ??= start();
  const id = ++next;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { waiting.delete(id); reject(fail(503, "The face check took too long. Please try again.", "face_slow")); }, 45_000);
    waiting.set(id, { resolve, reject, timer });
    worker.postMessage({ id, frames, live });
  });
}

// ---------------------------------------------------------------- poses

/** Always starts straight; the other two are different every time. */
export function randomPoses() {
  const pool = ["left", "right", "closer"];
  pool.splice(crypto.randomInt(3), 1);
  if (crypto.randomInt(2)) pool.reverse();
  return ["straight", ...pool];
}
/** Setting up needs both sides, so the stored face is a good one. */
export const setupPoses = () => (crypto.randomInt(2) ? ["straight", "left", "right"] : ["straight", "right", "left"]);

const holds = { straight: (f) => Math.abs(f.turn) <= STRAIGHT, left: (f) => f.turn >= TURNED, right: (f) => f.turn <= -TURNED, closer: (f, first) => f.share >= first.share * CLOSER };
const SAY = { straight: "Look straight at the camera", left: "Turn your head to your left", right: "Turn your head to your right", closer: "Bring your face closer" };

/** Judges what `lookAt` saw. Gives the vector of the person, or refuses with what to do better. */
export function judge(seen, poses) {
  if (seen.length !== poses.length) throw fail(400, "Some pictures are missing. Please try again.", "face_missing");
  const [first] = seen;
  seen.forEach((f, i) => {
    if (!f.faces) throw fail(422, `No face was found (${SAY[poses[i]].toLowerCase()}). Find better light and try again.`, "face_none");
    if (f.faces > 1) throw fail(422, "Only you may be in the picture. Please try again.", "face_many");
    if (f.size < MIN_FACE) throw fail(422, "Your face is too far away. Hold the camera closer.", "face_far");
    if (!holds[poses[i]](f, first)) throw fail(422, `${SAY[poses[i]]}, as shown, and try again.`, "face_pose");
  });
  if (first.live < proofSettings.liveFace()) throw fail(422, "This does not look like a live face. Photos and screens are not accepted. In good light, try again.", "face_not_live");
  if (seen.some((f) => similarity(f.vector, first.vector) < SAME_TURNED)) throw fail(422, "The pictures do not show the same person. Please try again.", "face_changed");
  return first.vector;
}
/** 0 to 1; refuses when it is somebody else. */
export function compare(vector, stored) {
  const score = similarity(unit(vector), unit(stored));
  if (score < proofSettings.sameFace()) throw fail(403, "This is not the face that is registered for you.", "face_other");
  return Math.round(score * 1000) / 1000;
}
