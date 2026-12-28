import { closeForgotten, sendReminders } from "../services/meetings/meetings.js";

/** Every 10 seconds: the reminders 10, 5 and 1 minute before a meeting. Every 5 minutes: meetings nobody ended. */
let timer = null;
let busy = false;
let round = 0;

async function tick() {
  if (busy) return;
  busy = true;
  try {
    // the emails go out on their own: waiting for them could make the next reminder late
    sendReminders().catch((e) => console.error("[meetings] reminders:", e.message));
    if (round++ % 30 === 0) await closeForgotten();
  } catch (e) {
    console.error("[meetings]", e.message);
  } finally { busy = false; }
}

export function startMeetingAgent() {
  timer ??= setInterval(tick, 10_000);
}
