import { pool } from "./connect.js";

/**
 * Tasks. Safe to run on every start (only adds what is missing).
 *   employee_tasks.task_status  gains "received"; the app always used it, but the column could not store it
 *   employee_task_events        one row per step of a task, for the date-wise history. Kept when the task is deleted,
 *                               so task_id has no foreign key and the title is copied
 */
const EVENTS = `CREATE TABLE IF NOT EXISTS employee_task_events (
  id INT AUTO_INCREMENT PRIMARY KEY,
  org_id INT NOT NULL,
  task_id INT NOT NULL,
  employee_id INT NOT NULL,
  actor_id INT NULL,
  event VARCHAR(20) NOT NULL,
  task_title VARCHAR(255) NOT NULL,
  note TEXT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_task_event_day (org_id, created_at),
  KEY idx_task_event_task (task_id),
  KEY idx_task_event_employee (employee_id),
  CONSTRAINT fk_task_event_org FOREIGN KEY (org_id) REFERENCES apt_organizations(id) ON DELETE CASCADE,
  CONSTRAINT fk_task_event_employee FOREIGN KEY (employee_id) REFERENCES apt_users(id) ON DELETE CASCADE,
  CONSTRAINT fk_task_event_actor FOREIGN KEY (actor_id) REFERENCES apt_users(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`;

export async function ensureTaskSchema() {
  const db = pool.promise();
  const [[status]] = await db.query(
    `SELECT COLUMN_TYPE AS type FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = 'employee_tasks' AND column_name = 'task_status'`);
  if (status && !status.type.includes("'received'")) {
    await db.query("ALTER TABLE employee_tasks MODIFY task_status ENUM('pending','received','in-progress','delay','completed') DEFAULT 'pending'");
    // without strict mode MySQL saved "received" as an empty value
    await db.query("UPDATE employee_tasks SET task_status = 'received', updated_at = updated_at WHERE task_status = ''");
  }
  await db.query(EVENTS);
  // tasks from before the history existed: the two steps whose time is known
  await db.query(
    `INSERT INTO employee_task_events (org_id, task_id, employee_id, actor_id, event, task_title, created_at)
     SELECT x.* FROM (
       SELECT t.org_id, t.id, t.employee_id, t.assigned_by, 'assigned', t.task_title, t.created_at FROM employee_tasks t
       UNION ALL
       SELECT t.org_id, t.id, t.employee_id, t.employee_id, 'submitted', t.task_title, t.employee_completed_at FROM employee_tasks t WHERE t.employee_completed_at IS NOT NULL
     ) x WHERE NOT EXISTS (SELECT 1 FROM employee_task_events e WHERE e.task_id = x.id)`);
}
