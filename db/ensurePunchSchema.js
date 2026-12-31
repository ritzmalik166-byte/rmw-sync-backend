import { pool } from "./connect.js";

/**
 * Punching in and out from the app or the website, inside places that management chooses. Safe to run on every start (only adds what is missing).
 *   punch_locations        a place: a point on the map, how many metres around it count, and how people prove who they are there
 *   punch_location_people  who may punch there, when it is not for everyone
 *   punch_devices          the phone or browser of a person. Only public keys are stored; the private ones never leave the device
 *   punch_faces            128 numbers per face, encrypted. The photo is only kept until HR has decided
 *   punch_challenges       one-time questions of the server; each punch answers a new one
 *   location_punches       every accepted punch. Rows are only added
 *   punch_refusals         every refused try, so management sees who tries to cheat
 * The day itself is still calculated from `attendance`, exactly as for the machine (services/sync/attendanceAllSync.js).
 */
const END = "ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci";
const org = (name) => `CONSTRAINT fk_${name}_org FOREIGN KEY (org_id) REFERENCES apt_organizations(id) ON DELETE CASCADE`;
const user = (name) => `CONSTRAINT fk_${name}_user FOREIGN KEY (user_id) REFERENCES apt_users(id) ON DELETE CASCADE`;
const TABLES = [
  `CREATE TABLE IF NOT EXISTS punch_locations (
    id INT AUTO_INCREMENT PRIMARY KEY,
    org_id INT NOT NULL,
    name VARCHAR(120) NOT NULL,
    lat DECIMAL(10,7) NOT NULL,
    lng DECIMAL(10,7) NOT NULL,
    radius_m INT NOT NULL,
    methods SET('button','fingerprint','face') NOT NULL,
    network ENUM('always','web_only') NOT NULL DEFAULT 'always' COMMENT 'who has to be on an office network: everyone, or only people on the website',
    everyone TINYINT(1) NOT NULL DEFAULT 1,
    is_active TINYINT(1) NOT NULL DEFAULT 1,
    created_by INT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    KEY idx_punch_location_org (org_id, is_active),
    ${org("punch_location")}
  ) ${END}`,
  `CREATE TABLE IF NOT EXISTS punch_location_people (
    location_id INT NOT NULL,
    user_id INT NOT NULL,
    PRIMARY KEY (location_id, user_id),
    CONSTRAINT fk_punch_people_location FOREIGN KEY (location_id) REFERENCES punch_locations(id) ON DELETE CASCADE,
    ${user("punch_people")}
  ) ${END}`,
  `CREATE TABLE IF NOT EXISTS punch_devices (
    id INT AUTO_INCREMENT PRIMARY KEY,
    org_id INT NOT NULL,
    user_id INT NOT NULL,
    platform ENUM('app','web') NOT NULL,
    os VARCHAR(20) NULL,
    device_name VARCHAR(120) NULL,
    device_key TEXT NOT NULL,
    key_in_use CHAR(64) NULL COMMENT 'hash of the key while the device waits or is approved: one device can belong to one person only',
    finger_key TEXT NULL,
    finger_id VARCHAR(512) NULL COMMENT 'website only: id of the passkey',
    finger_count BIGINT NOT NULL DEFAULT 0,
    status ENUM('pending','approved','rejected','removed') NOT NULL DEFAULT 'pending',
    office TINYINT(1) NOT NULL DEFAULT 0 COMMENT 'was on an office network when it asked',
    ip VARCHAR(45) NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    decided_by INT NULL,
    decided_at DATETIME NULL,
    last_used_at DATETIME NULL,
    UNIQUE KEY uk_punch_device_key (org_id, key_in_use),
    KEY idx_punch_device_user (org_id, user_id, status),
    ${org("punch_device")}, ${user("punch_device")}
  ) ${END}`,
  `CREATE TABLE IF NOT EXISTS punch_faces (
    id INT AUTO_INCREMENT PRIMARY KEY,
    org_id INT NOT NULL,
    user_id INT NOT NULL,
    vector TEXT NOT NULL,
    photo MEDIUMBLOB NULL,
    status ENUM('pending','approved') NOT NULL DEFAULT 'pending',
    consent_at DATETIME NOT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    decided_by INT NULL,
    decided_at DATETIME NULL,
    UNIQUE KEY uk_punch_face (org_id, user_id, status),
    ${org("punch_face")}, ${user("punch_face")}
  ) ${END}`,
  `CREATE TABLE IF NOT EXISTS punch_challenges (
    id CHAR(36) NOT NULL PRIMARY KEY,
    org_id INT NOT NULL,
    user_id INT NOT NULL,
    purpose ENUM('punch','device','finger','face') NOT NULL,
    action ENUM('in','out') NULL,
    method ENUM('button','fingerprint','face') NULL,
    nonce CHAR(43) NOT NULL,
    poses VARCHAR(60) NULL,
    platform ENUM('app','web') NOT NULL,
    expires_at DATETIME NOT NULL,
    used_at DATETIME NULL,
    KEY idx_punch_challenge_user (user_id, expires_at),
    KEY idx_punch_challenge_expiry (expires_at),
    ${org("punch_challenge")}, ${user("punch_challenge")}
  ) ${END}`,
  `CREATE TABLE IF NOT EXISTS location_punches (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    org_id INT NOT NULL,
    user_id INT NOT NULL,
    punch_at DATETIME NOT NULL,
    punch_date DATE NOT NULL,
    action ENUM('in','out') NOT NULL,
    method ENUM('button','fingerprint','face') NOT NULL,
    platform ENUM('app','web') NOT NULL,
    location_id INT NULL,
    location_name VARCHAR(120) NOT NULL,
    lat DECIMAL(10,7) NOT NULL,
    lng DECIMAL(10,7) NOT NULL,
    accuracy_m INT NOT NULL,
    distance_m INT NOT NULL,
    device_id INT NULL,
    face_score DECIMAL(4,3) NULL,
    app_checked TINYINT(1) NOT NULL DEFAULT 0 COMMENT 'Google confirmed the real app on a real phone',
    ip VARCHAR(45) NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    KEY idx_location_punch_day (org_id, punch_date, user_id),
    KEY idx_location_punch_user (user_id, punch_date),
    ${org("location_punch")}, ${user("location_punch")},
    CONSTRAINT fk_location_punch_place FOREIGN KEY (location_id) REFERENCES punch_locations(id) ON DELETE SET NULL
  ) ${END}`,
  `CREATE TABLE IF NOT EXISTS punch_refusals (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    org_id INT NOT NULL,
    user_id INT NOT NULL,
    purpose VARCHAR(12) NOT NULL,
    code VARCHAR(40) NOT NULL,
    message VARCHAR(255) NOT NULL,
    platform ENUM('app','web') NOT NULL,
    lat DECIMAL(10,7) NULL,
    lng DECIMAL(10,7) NULL,
    ip VARCHAR(45) NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    KEY idx_punch_refusal_org (org_id, created_at),
    KEY idx_punch_refusal_user (user_id, created_at),
    ${org("punch_refusal")}, ${user("punch_refusal")}
  ) ${END}`,
];

/**
 * HR may use every feature by role, but the menus of the app show only what is switched on for a person. So HR who have Attendance get
 * "Punch locations" switched on once: only while nobody in the organization has it and no place exists, so switching it off later stays.
 */
const FIRST_SWITCH = `
  INSERT IGNORE INTO org_employee_sub_features_access (employee_id, org_id, feature_id, sub_feature_id, access_permission, feature_access)
  SELECT DISTINCT a.employee_id, a.org_id, a.feature_id, p.id, 1, a.feature_access
    FROM org_employee_sub_features_access a
    JOIN apt_sub_features s ON s.id = a.sub_feature_id AND s.sub_feature_path = 'manage-attendances'
    JOIN apt_features f ON f.id = s.parent_feature_id AND f.feature_val = 'company-attendance-management'
    JOIN apt_sub_features p ON p.parent_feature_id = f.id AND p.sub_feature_path = 'punch-locations'
    JOIN apt_user_roles ur ON ur.user_id = a.employee_id AND ur.org_id = a.org_id
    JOIN apt_roles r ON r.id = ur.role_id AND LOWER(r.role_name) = 'hr'
    LEFT JOIN (SELECT DISTINCT org_id, sub_feature_id FROM org_employee_sub_features_access) had ON had.org_id = a.org_id AND had.sub_feature_id = p.id
    LEFT JOIN (SELECT DISTINCT org_id FROM punch_locations) used ON used.org_id = a.org_id
   WHERE a.access_permission = 1 AND had.org_id IS NULL AND used.org_id IS NULL`;

export async function ensurePunchSchema() {
  for (const sql of TABLES) await pool.promise().query(sql);
  await pool.promise().query(FIRST_SWITCH);
}
