import { pool } from "./connect.js";

/**
 * Meetings. MySQL only. Safe to run on every start (only adds what is missing).
 *   meetings           one row per meeting. The password is readable on purpose: it is sent to the members and shown to the owner
 *   meeting_members    who is invited, and what the owner allows them inside that meeting
 *   meeting_messages   the live chat and shared files of a meeting
 *   meeting_notices    invitations and reminders, shown as the "Meetings" conversation in the portal chat
 */
const TABLES = [
  `CREATE TABLE IF NOT EXISTS meetings (
    id INT AUTO_INCREMENT PRIMARY KEY,
    org_id INT NOT NULL,
    owner_id INT NOT NULL,
    code CHAR(12) NOT NULL,
    title VARCHAR(150) NOT NULL,
    agenda VARCHAR(1000) NULL,
    password VARCHAR(20) NOT NULL,
    starts_at DATETIME NOT NULL,
    duration_min INT NOT NULL DEFAULT 30,
    status ENUM('scheduled','live','ended','cancelled') NOT NULL DEFAULT 'scheduled',
    ended_at DATETIME NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uk_meeting_code (code),
    KEY idx_meeting_due (status, starts_at),
    KEY idx_meeting_org (org_id, starts_at),
    CONSTRAINT fk_meeting_org FOREIGN KEY (org_id) REFERENCES apt_organizations(id) ON DELETE CASCADE,
    CONSTRAINT fk_meeting_owner FOREIGN KEY (owner_id) REFERENCES apt_users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS meeting_members (
    meeting_id INT NOT NULL,
    user_id INT NOT NULL,
    admitted TINYINT(1) NOT NULL DEFAULT 0 COMMENT 'gave the right password and was not removed since',
    in_room TINYINT(1) NOT NULL DEFAULT 0,
    blocked TINYINT(1) NOT NULL DEFAULT 0 COMMENT 'removed for the whole meeting',
    mic_locked TINYINT(1) NOT NULL DEFAULT 0,
    cam_locked TINYINT(1) NOT NULL DEFAULT 0,
    screen ENUM('no','asked','yes') NOT NULL DEFAULT 'no',
    files ENUM('no','asked','yes') NOT NULL DEFAULT 'no',
    hand_at DATETIME NULL,
    joined_at DATETIME NULL,
    left_at DATETIME NULL,
    PRIMARY KEY (meeting_id, user_id),
    KEY idx_meeting_member_user (user_id),
    CONSTRAINT fk_meeting_member_meeting FOREIGN KEY (meeting_id) REFERENCES meetings(id) ON DELETE CASCADE,
    CONSTRAINT fk_meeting_member_user FOREIGN KEY (user_id) REFERENCES apt_users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS meeting_messages (
    id INT AUTO_INCREMENT PRIMARY KEY,
    meeting_id INT NOT NULL,
    user_id INT NOT NULL,
    content VARCHAR(2000) NOT NULL DEFAULT '',
    file_url VARCHAR(600) NULL,
    file_name VARCHAR(200) NULL,
    file_type VARCHAR(120) NULL,
    file_size INT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    KEY idx_meeting_message (meeting_id, id),
    CONSTRAINT fk_meeting_message_meeting FOREIGN KEY (meeting_id) REFERENCES meetings(id) ON DELETE CASCADE,
    CONSTRAINT fk_meeting_message_user FOREIGN KEY (user_id) REFERENCES apt_users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS meeting_notices (
    id INT AUTO_INCREMENT PRIMARY KEY,
    meeting_id INT NOT NULL,
    user_id INT NOT NULL,
    kind ENUM('invite','updated','cancelled','removed','reminder') NOT NULL,
    minutes TINYINT NULL COMMENT 'reminders: how long before the start',
    title VARCHAR(150) NOT NULL,
    starts_at DATETIME NOT NULL,
    dedupe_key VARCHAR(60) NOT NULL,
    email ENUM('waiting','sent','no_address','off','failed') NOT NULL DEFAULT 'waiting',
    read_at DATETIME NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uk_meeting_notice (meeting_id, user_id, dedupe_key),
    KEY idx_meeting_notice_user (user_id, id),
    CONSTRAINT fk_meeting_notice_meeting FOREIGN KEY (meeting_id) REFERENCES meetings(id) ON DELETE CASCADE,
    CONSTRAINT fk_meeting_notice_user FOREIGN KEY (user_id) REFERENCES apt_users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
];

export async function ensureMeetingSchema() {
  for (const sql of TABLES) await pool.promise().query(sql);
}
