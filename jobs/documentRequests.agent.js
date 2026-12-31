import { alertOverdue } from "../services/documents/requests.js";

/** Every minute: document requests whose last date passed. */
let timer = null;
let busy = false;

async function tick() {
  if (busy) return;
  busy = true;
  try { await alertOverdue(); } catch (e) { console.error("[documents]", e.message); } finally { busy = false; }
}

export function startDocumentRequestAgent() {
  timer ??= setInterval(tick, 60_000);
}
