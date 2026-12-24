/**
 * How each person did with a list of tasks.
 * Only settled tasks (handed in, or past their deadline) count towards the score, so work that is not due yet never lowers it:
 *   50% handed in, 30% handed in on time, 20% handed in without being sent back.
 */
export function measure(tasks, now = new Date()) {
  const n = { total: tasks.length, approved: 0, review: 0, open: 0, overdue: 0, on_time: 0, late: 0, sent_back: 0 };
  let clean = 0;
  for (const t of tasks) {
    const due = new Date(t.task_deadline);
    if (Number(t.sent_back)) n.sent_back += 1;
    if (t.task_status === "completed") {
      n[t.complete_status === "approved" ? "approved" : "review"] += 1;
      n[new Date(t.employee_completed_at) <= due ? "on_time" : "late"] += 1;
      if (!Number(t.sent_back)) clean += 1;
    } else n[due < now ? "overdue" : "open"] += 1;
  }
  const submitted = n.approved + n.review, settled = submitted + n.overdue;
  const share = (v) => v / settled;
  return {
    ...n, submitted,
    on_time_rate: settled ? Math.round(share(n.on_time) * 100) : null,
    score: settled ? Math.round(100 * (0.5 * share(submitted) + 0.3 * share(n.on_time) + 0.2 * share(clean))) : null,
  };
}
