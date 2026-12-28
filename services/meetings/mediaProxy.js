/**
 * Passes /socket.io/livekit/... on to the LiveKit server of this computer. So browsers and phones reach it through the address, certificate
 * and port of the API (LIVEKIT_PUBLIC_URL=wss://<api address>/socket.io/livekit) and nginx needs no change: it already lets websockets
 * through under /socket.io/. Only connecting goes this way; sound and video use the ports 7881 (TCP) and 7882 (UDP) directly.
 */
import http from "http";
import { controlUrl } from "./media.js";

const PREFIX = "/socket.io/livekit/";
const target = (req) => {
  const to = new URL(controlUrl());
  return { hostname: to.hostname, port: to.port || 80, path: `/${req.url.slice(PREFIX.length)}`, method: req.method, headers: req.headers };
};
/** Only the address apps connect to. The control API of LiveKit (/twirp) stays inside. */
const allowed = (url) => url.startsWith(`${PREFIX}rtc`) && !url.includes("..");

/** Call after socket.io is attached: it takes everything under /socket.io/, so our part is taken out before it. */
export function proxyMedia(server) {
  for (const [event, ours] of [["request", get], ["upgrade", connect]]) {
    const others = server.listeners(event);
    server.removeAllListeners(event);
    server.on(event, (req, ...rest) => (req.url.startsWith(PREFIX) ? ours(req, ...rest) : others.forEach((l) => l.call(server, req, ...rest))));
  }
}

function connect(req, socket, head) {
  if (!allowed(req.url)) return socket.destroy();
  socket.on("error", () => socket.destroy());
  const out = http.request(target(req));
  out.on("error", () => socket.destroy());
  out.on("response", (res) => { // refused, for example because the ticket is too old
    socket.write(`HTTP/1.1 ${res.statusCode} ${res.statusMessage}\r\nConnection: close\r\n\r\n`);
    res.pipe(socket);
  });
  out.on("upgrade", (res, up, first) => {
    up.on("error", () => socket.destroy());
    socket.on("close", () => up.destroy());
    up.on("close", () => socket.destroy());
    const lines = [];
    for (let i = 0; i < res.rawHeaders.length; i += 2) lines.push(`${res.rawHeaders[i]}: ${res.rawHeaders[i + 1]}`);
    socket.write(`HTTP/1.1 101 Switching Protocols\r\n${lines.join("\r\n")}\r\n\r\n`);
    socket.setTimeout(0); socket.setNoDelay(true);
    if (first.length) socket.write(first);
    if (head.length) up.write(head);
    up.pipe(socket).pipe(up);
  });
  out.end();
}

/** The apps ask here why a connection was refused. */
function get(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  if (req.method !== "GET" || !allowed(req.url)) return res.writeHead(404).end();
  const out = http.request(target(req), (r) => { res.writeHead(r.statusCode, { "Content-Type": r.headers["content-type"] ?? "text/plain" }); r.pipe(res); });
  out.on("error", () => { if (!res.headersSent) res.writeHead(503); res.end(); });
  out.end();
}
