/** Which network a request really comes from. The office network is the one thing a browser or a script at home cannot pretend. */
import net from "node:net";
import { pool } from "../../db/connect.js";
import { isCloudDeployment } from "../biometric/localBiometricBridge.js";

export function plainIp(value) {
  let ip = String(value ?? "").trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  if (ip.startsWith("::ffff:") && net.isIPv4(ip.slice(7))) ip = ip.slice(7);
  if (ip === "::1") ip = "127.0.0.1";
  return net.isIP(ip) ? ip : "";
}
const isLoopback = (ip) => ip.startsWith("127.");
const isPrivate = (ip) => isLoopback(ip) || /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)/.test(ip) || /^(f[cd]|fe[89ab])/.test(ip);

/**
 * Anybody can send an X-Forwarded-For header, so it only counts when the request was handed over by nginx on this same computer,
 * and then only its last entry: that is the one nginx added. nginx needs: proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
 */
export function clientIp(req) {
  const direct = plainIp(req.socket?.remoteAddress);
  if (!isLoopback(direct)) return direct;
  const passed = String(req.headers?.["x-forwarded-for"] ?? "").split(",").at(-1);
  return plainIp(passed) || direct;
}

/** On a developer's computer everything comes from a local address. On the live server such an address only means nginx is not set up, so it never counts. */
export const localAllowed = () => String(process.env.PUNCH_ALLOW_LOCAL_NETWORK).toLowerCase() === "true" && !isCloudDeployment();

/** An IPv6 network is its first four groups: the rest changes all the time. */
const groups = (ip) => {
  const [head, tail] = ip.split("::"), a = head ? head.split(":") : [], b = tail ? tail.split(":") : [];
  const all = tail === undefined ? a : [...a, ...Array(Math.max(0, 8 - a.length - b.length)).fill("0"), ...b];
  return all.slice(0, 4).map((g) => parseInt(g, 16) || 0).join(":");
};
export const sameNetwork = (a, b) => (net.isIPv6(a) && net.isIPv6(b) ? groups(a) === groups(b) : a === b);

export async function onOfficeNetwork(orgId, ip, conn = pool.promise()) {
  if (!ip || (isPrivate(ip) && !localAllowed())) return false;
  const [rows] = await conn.query("SELECT ip_address FROM organization_ips WHERE org_id = ?", [orgId]);
  return rows.some((r) => { const known = plainIp(r.ip_address); return known && sameNetwork(known, ip); });
}
