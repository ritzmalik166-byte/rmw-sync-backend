/**
 * Turns the payslip logos in client/public/payslip-logo (webp, avif, svg, ...) into the PNGs the payslip PDF can use.
 * Run it again after changing a logo, then restart the server: node scripts/build-payslip-logos.mjs
 */
import fs from "fs";
import path from "path";
import { createRequire } from "module";
import { fileURLToPath } from "url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const sharp = createRequire(path.join(root, "client/package.json"))("sharp"); // comes with Next.js
const from = path.join(root, "client/public/payslip-logo");
const to = path.join(root, "server/assets/payslip-logos");

fs.mkdirSync(to, { recursive: true });
for (const file of fs.readdirSync(from)) {
  if (!/\.(webp|avif|svg|png|jpe?g)$/i.test(file)) continue;
  const name = path.parse(file).name.toLowerCase();
  const vector = /\.svg$/i.test(file);
  const trimmed = await sharp(path.join(from, file), vector ? { density: 600 } : {}).trim().png().toBuffer();
  const { width, height } = await sharp(trimmed)
    .resize({ width: 900, height: 400, fit: "inside", withoutEnlargement: true }).png({ compressionLevel: 9 }).toFile(path.join(to, `${name}.png`));
  console.log(`${file} -> ${name}.png (${width}x${height})`);
}
