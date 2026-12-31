/** Runs the face models in a thread of its own, so a punch with a face never holds up the rest of the server. Used by face.js. */
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { parentPort } from "node:worker_threads";
import jpeg from "jpeg-js";
import * as ort from "onnxruntime-web/wasm";
import { alignment, orientationOf, readFaces, toTensor, turn, unit, upright } from "./faceMath.js";

ort.env.wasm.numThreads = 1;
ort.env.logLevel = "error";
const model = (name) => fs.readFileSync(fileURLToPath(new URL(`../../assets/face-models/${name}`, import.meta.url)));
const load = (name) => ort.InferenceSession.create(model(name), { executionProviders: ["wasm"], logSeverityLevel: 3 });
const BGR = [2, 1, 0], RGB = [0, 1, 2], DETECT = 640;
let models;
const ready = () => (models ??= Promise.all([load("yunet.onnx"), load("sface.onnx"), load("minifasnet_v2.onnx"), load("minifasnet_v1se.onnx")])
  .then(([find, compare, v2, v1se]) => ({ find, compare, live: [[v2, 2.7], [v1se, 4]] }))
  .catch((e) => { models = null; throw e; }));

const ask = (session, data, size) => session.run({ [session.inputNames[0]]: new ort.Tensor("float32", data, [1, 3, size, size]) });

/** How sure the anti-spoofing models are that this is a person and not a photo or a screen, 0 to 1. They look at the face with what is around it. */
async function liveness(live, image, face) {
  let sum = 0;
  for (const [session, wide] of live) {
    const scale = Math.min((image.height - 1) / face.h, (image.width - 1) / face.w, wide), w = face.w * scale, h = face.h * scale;
    const cx = face.x + face.w / 2, cy = face.y + face.h / 2;
    const x1 = Math.max(0, Math.trunc(cx - w / 2)), y1 = Math.max(0, Math.trunc(cy - h / 2)), x2 = Math.min(image.width - 1, Math.trunc(cx + w / 2)), y2 = Math.min(image.height - 1, Math.trunc(cy + h / 2));
    const kx = (x2 - x1 + 1) / 80, ky = (y2 - y1 + 1) / 80;
    const out = (await ask(session, toTensor(image, 80, (x, y) => [x1 + (x + 0.5) * kx - 0.5, y1 + (y + 0.5) * ky - 0.5], BGR), 80))[session.outputNames[0]].data;
    const top = Math.max(...out), e = Array.from(out, (n) => Math.exp(n - top));
    sum += e[1] / e.reduce((s, n) => s + n, 0);
  }
  return sum / live.length;
}

/** What is in one JPEG. `live` is only worked out when asked for. */
async function look(bytes, wantLive) {
  const { find, compare, live } = await ready();
  const file = Buffer.from(bytes);
  const image = upright(jpeg.decode(file, { useTArray: true, maxResolutionInMP: 4, maxMemoryUsageInMB: 160 }), orientationOf(file));
  const scale = Math.max(image.width, image.height) / DETECT;
  const faces = readFaces(await ask(find, toTensor(image, DETECT, (x, y) => [x * scale, y * scale], BGR), DETECT), scale);
  const [face, second] = faces;
  if (!face) return { faces: 0, width: image.width };
  const out = await ask(compare, toTensor(image, 112, alignment(face.points), RGB), 112);
  return {
    faces: second && second.w > face.w * 0.5 ? 2 : 1, width: image.width, size: face.w, share: face.w / Math.min(image.width, image.height), turn: turn(face.points), nose: face.points[2],
    vector: unit(out[compare.outputNames[0]].data), live: wantLive ? await liveness(live, image, face) : null,
  };
}

let queue = Promise.resolve();
parentPort.on("message", ({ id, frames, live }) => {
  queue = queue.then(async () => {
    try {
      const results = [];
      for (const [i, f] of frames.entries()) results.push(await look(f, live.includes(i)));
      parentPort.postMessage({ id, results });
    } catch (e) {
      parentPort.postMessage({ id, error: e.message });
    }
  });
});
