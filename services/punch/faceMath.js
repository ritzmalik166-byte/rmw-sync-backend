/** Picture and geometry work for the face check. No models here, so it can be tested on its own. A picture is { data: RGBA, width, height }. */

/** Reads one pixel between pixels. Outside the picture is black. */
function sample({ data, width, height }, x, y, channel) {
  const x0 = Math.floor(x), y0 = Math.floor(y), fx = x - x0, fy = y - y0;
  const at = (px, py) => (px < 0 || py < 0 || px >= width || py >= height ? 0 : data[(py * width + px) * 4 + channel]);
  return (at(x0, y0) * (1 - fx) + at(x0 + 1, y0) * fx) * (1 - fy) + (at(x0, y0 + 1) * (1 - fx) + at(x0 + 1, y0 + 1) * fx) * fy;
}

/** Fills a size x size model input (channels first, 0-255). `from` maps a target pixel to the picture; `order` is [2,1,0] for BGR. */
export function toTensor(image, size, from, order) {
  const out = new Float32Array(3 * size * size);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const [sx, sy] = from(x, y);
    for (let c = 0; c < 3; c++) out[c * size * size + y * size + x] = sample(image, sx, sy, order[c]);
  }
  return out;
}

/** Where the 5 points have to be in the 112 x 112 picture that the recognition model expects. */
const TEMPLATE = [[38.2946, 51.6963], [73.5318, 51.5014], [56.0252, 71.7366], [41.5493, 92.3655], [70.7299, 92.2041]];

/** Turn, size and move (no mirroring) that bring the 5 points closest to the template. Returned the other way round: from the template back to the picture. */
export function alignment(points) {
  const n = points.length, mean = (list, i) => list.reduce((s, p) => s + p[i], 0) / n;
  const px = mean(points, 0), py = mean(points, 1), tx = mean(TEMPLATE, 0), ty = mean(TEMPLATE, 1);
  let a = 0, b = 0, size = 0;
  points.forEach(([x, y], i) => {
    const u = x - px, v = y - py, p = TEMPLATE[i][0] - tx, q = TEMPLATE[i][1] - ty;
    a += u * p + v * q; b += u * q - v * p; size += u * u + v * v;
  });
  a /= size; b /= size;
  const det = a * a + b * b;
  return (x, y) => { const u = x - tx, v = y - ty; return [(a * u + b * v) / det + px, (a * v - b * u) / det + py]; };
}

export function unit(v) {
  const length = Math.hypot(...v) || 1;
  return Array.from(v, (n) => n / length);
}
/** 1 is the same face, around 0 is somebody else. Both have to be unit vectors. */
export const similarity = (a, b) => a.reduce((s, n, i) => s + n * b[i], 0);

const overlap = (a, b) => {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x), h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  const both = Math.max(0, w) * Math.max(0, h);
  return both / (a.w * a.h + b.w * b.h - both);
};

/** Reads the answer of the YuNet detector. `scale` is picture size / detector size. */
export function readFaces(out, scale, size = 640, least = 0.8) {
  const found = [];
  for (const stride of [8, 16, 32]) {
    const cells = size / stride, cls = out[`cls_${stride}`].data, obj = out[`obj_${stride}`].data, box = out[`bbox_${stride}`].data, kps = out[`kps_${stride}`].data;
    for (let i = 0; i < cells * cells; i++) {
      const score = Math.sqrt(Math.min(1, Math.max(0, cls[i])) * Math.min(1, Math.max(0, obj[i])));
      if (score < least) continue;
      const col = i % cells, row = Math.floor(i / cells), k = stride * scale;
      const w = Math.exp(box[i * 4 + 2]) * k, h = Math.exp(box[i * 4 + 3]) * k;
      found.push({
        score, w, h, x: (col + box[i * 4]) * k - w / 2, y: (row + box[i * 4 + 1]) * k - h / 2,
        points: [0, 1, 2, 3, 4].map((p) => [(kps[i * 10 + p * 2] + col) * k, (kps[i * 10 + p * 2 + 1] + row) * k]),
      });
    }
  }
  found.sort((a, b) => b.score - a.score);
  const kept = [];
  for (const f of found) if (kept.every((k) => overlap(k, f) < 0.3)) kept.push(f);
  return kept.sort((a, b) => b.w * b.h - a.w * a.h);
}

/**
 * How far the head is turned: 0 looks at the camera, positive is towards the person's own left (the right side of a picture that is not mirrored).
 * It is the nose measured from the middle of the eyes, along the line of the eyes, so a tilted phone does not matter.
 */
export function turn([rightEye, leftEye, nose]) {
  const ex = leftEye[0] - rightEye[0], ey = leftEye[1] - rightEye[1], wide = ex * ex + ey * ey || 1;
  return ((nose[0] - (rightEye[0] + leftEye[0]) / 2) * ex + (nose[1] - (rightEye[1] + leftEye[1]) / 2) * ey) / wide;
}

/** Phones store a photo as the sensor saw it and only note how to turn it. This reads that note from a JPEG (1 to 8; 1 is upright). */
export function orientationOf(b) {
  for (let i = 2; i + 4 < b.length && b[i] === 0xff && b[i + 1] !== 0xda; i += 2 + b.readUInt16BE(i + 2)) {
    if (b[i + 1] !== 0xe1 || b.toString("latin1", i + 4, i + 10) !== "Exif\0\0") continue;
    const t = i + 10, end = i + 2 + b.readUInt16BE(i + 2);
    if (end > b.length || t + 8 > end) return 1;
    const little = b.toString("latin1", t, t + 2) === "II";
    const u16 = (p) => (little ? b.readUInt16LE(p) : b.readUInt16BE(p)), dir = t + (little ? b.readUInt32LE(t + 4) : b.readUInt32BE(t + 4));
    if (dir + 2 > end) return 1;
    for (let k = 0, n = u16(dir); k < n; k++) {
      const p = dir + 2 + k * 12;
      if (p + 12 > end) return 1;
      if (u16(p) === 0x0112) { const v = u16(p + 8); return v >= 1 && v <= 8 ? v : 1; }
    }
    return 1;
  }
  return 1;
}
export function upright(image, orientation) {
  if (orientation === 1) return image;
  const { width: w, height: h } = image, side = orientation > 4, width = side ? h : w, height = side ? w : h;
  const from = { 2: (x, y) => [w - 1 - x, y], 3: (x, y) => [w - 1 - x, h - 1 - y], 4: (x, y) => [x, h - 1 - y], 5: (x, y) => [y, x], 6: (x, y) => [y, h - 1 - x], 7: (x, y) => [w - 1 - y, h - 1 - x], 8: (x, y) => [w - 1 - y, x] }[orientation];
  const src = new Uint32Array(image.data.buffer, image.data.byteOffset, w * h), out = new Uint32Array(w * h);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) { const [sx, sy] = from(x, y); out[y * width + x] = src[sy * w + sx]; }
  return { width, height, data: new Uint8Array(out.buffer) };
}
