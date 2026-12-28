/**
 * Starts the LiveKit server that is in server/livekit/bin, when meetings use this computer (LIVEKIT_URL is local) and it does not run yet.
 * With LiveKit Cloud or a LiveKit server elsewhere, set LIVEKIT_URL and nothing is started here.
 */
import { spawn } from "child_process";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { controlUrl, mediaConfigured } from "./media.js";

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../livekit");
const answers = () => fetch(controlUrl(), { signal: AbortSignal.timeout(2000) }).then(() => true, () => false);

export async function startMediaServer(port) {
  if (!mediaConfigured()) return console.log("[meetings] video is off: set LIVEKIT_API_KEY and LIVEKIT_API_SECRET in .env");
  if (!["127.0.0.1", "localhost"].includes(new URL(controlUrl()).hostname) || (await answers())) return;
  const program = path.join(DIR, "bin", process.platform === "win32" ? "livekit-server.exe" : "livekit-server");
  if (!fs.existsSync(program)) return console.error("[meetings] the video server is missing. See server/livekit/README.md");
  const config = fs.readFileSync(path.join(DIR, "livekit.yaml"), "utf8")
    + `\nwebhook:\n  api_key: ${process.env.LIVEKIT_API_KEY}\n  urls:\n    - http://127.0.0.1:${port}/api/meetings/webhook\n`;
  const log = fs.openSync(path.join(DIR, "livekit.log"), "a");
  // the settings go in the environment, so the secret is not visible in the list of running programs
  const child = spawn(program, [], {
    detached: true, windowsHide: true, stdio: ["ignore", log, log],
    env: { ...process.env, ...(process.env.LIVEKIT_NODE_IP ? { NODE_IP: process.env.LIVEKIT_NODE_IP } : {}), LIVEKIT_CONFIG: config, LIVEKIT_KEYS: `${process.env.LIVEKIT_API_KEY}: ${process.env.LIVEKIT_API_SECRET}` },
  });
  child.on("error", (e) => console.error("[meetings] the video server did not start:", e.message));
  child.unref();
  console.log("[meetings] video server started on port 7880");
}
