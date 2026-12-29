import fs from "fs";

const DIR = new URL("../../assets/payslip-logos/", import.meta.url);

/** Letters at the start of the employee code -> logo file. CTML is how one CTMPL code was typed. */
const LOGO_BY_PREFIX = { CT: "ct", CTMPL: "ctmpl", CTML: "ctmpl", CON: "cont", CONT: "cont", MV: "mv", RMW: "rmw" };

/** "Ct11" -> "ct", "CTMPL04" -> "ctmpl"; null when the company has no logo. The whole prefix must match, so CTMPL is never read as CT. */
export function logoNameFor(empCode) {
  const prefix = String(empCode ?? "").trim().match(/^[a-z]+/i)?.[0].toUpperCase();
  return (prefix && Object.hasOwn(LOGO_BY_PREFIX, prefix) && LOGO_BY_PREFIX[prefix]) || null;
}

const cache = new Map();
/** The PNG for an employee code, or null. */
export function logoFor(empCode) {
  const name = logoNameFor(empCode);
  if (!name) return null;
  if (!cache.has(name)) {
    const file = new URL(`${name}.png`, DIR);
    cache.set(name, fs.existsSync(file) ? fs.readFileSync(file) : null);
  }
  return cache.get(name);
}
