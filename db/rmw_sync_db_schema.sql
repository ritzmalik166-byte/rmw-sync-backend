-- ============================================================================
-- rmw_sync_db : full schema (fresh install)
-- Consolidated from db_cleaned_table.md + every column/table the server code uses.
-- Run:  mysql -u root -p < db/rmw_sync_db_schema.sql
-- ============================================================================

CREATE DATABASE IF NOT EXISTS rmw_sync_db
  CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE rmw_sync_db;

SET FOREIGN_KEY_CHECKS = 0;

-- ============================================================================
-- LEVEL 1: BASE TABLES
-- ============================================================================

-- 1. USERS
CREATE TABLE apt_users (
    id INT PRIMARY KEY AUTO_INCREMENT,
    user_name VARCHAR(250) NOT NULL,
    user_email VARCHAR(350) UNIQUE NOT NULL,
    user_password VARCHAR(255) NOT NULL,
    user_phone VARCHAR(15) NOT NULL,
    user_image TEXT,
    is_super_admin BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);

-- 2. FEATURES
CREATE TABLE apt_features (
    id INT PRIMARY KEY AUTO_INCREMENT,
    feature_name VARCHAR(255) NOT NULL UNIQUE,
    feature_val VARCHAR(300) NOT NULL UNIQUE
);

-- ============================================================================
-- LEVEL 2: ORGANIZATIONS & POLICIES
-- ============================================================================

-- 3. ORGANIZATIONS
CREATE TABLE apt_organizations (
    id INT PRIMARY KEY AUTO_INCREMENT,
    org_name VARCHAR(500) UNIQUE NOT NULL,
    owner_id INT NOT NULL,
    org_email VARCHAR(500) NOT NULL UNIQUE,
    org_phone VARCHAR(17) NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (owner_id) REFERENCES apt_users(id) ON DELETE CASCADE
);

-- 4. USER ADDRESS
CREATE TABLE user_address (
    id INT PRIMARY KEY AUTO_INCREMENT,
    user_id INT NOT NULL,
    org_id INT NULL,
    address_type ENUM('current', 'permanent') NOT NULL,
    house_number VARCHAR(100) NULL,
    street VARCHAR(255) NULL,
    is_from_village BOOLEAN DEFAULT FALSE,
    village_name VARCHAR(255) NULL,
    city VARCHAR(100),
    district VARCHAR(100) NULL,
    state VARCHAR(100),
    country VARCHAR(100),
    zip_code VARCHAR(20),
    FOREIGN KEY (user_id) REFERENCES apt_users(id) ON DELETE CASCADE,
    CONSTRAINT user_org_fk FOREIGN KEY (org_id) REFERENCES apt_organizations(id)
);

-- 5. ORGANIZATION ADDRESS
CREATE TABLE organization_address (
    id INT AUTO_INCREMENT PRIMARY KEY,
    org_id INT NOT NULL,
    org_owner_id INT NOT NULL,
    city VARCHAR(100) NOT NULL,
    state VARCHAR(100) NOT NULL,
    district VARCHAR(100) NOT NULL,
    country VARCHAR(100) NOT NULL,
    zip_code VARCHAR(20),
    address_line TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    CONSTRAINT fk_org_address_org FOREIGN KEY (org_id) REFERENCES apt_organizations(id),
    CONSTRAINT fk_org_address_owner FOREIGN KEY (org_owner_id) REFERENCES apt_users(id)
);

-- 6. ROLES
CREATE TABLE apt_roles (
    id INT PRIMARY KEY AUTO_INCREMENT,
    role_name VARCHAR(250) NOT NULL,
    org_id INT NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (org_id) REFERENCES apt_organizations(id) ON DELETE CASCADE,
    UNIQUE(role_name, org_id)
);

-- 7. SHIFTS
CREATE TABLE shifts (
    id INT AUTO_INCREMENT PRIMARY KEY,
    org_id INT NOT NULL,
    shift_name VARCHAR(50),
    start_time TIME,
    end_time TIME,
    late_after TIME,
    half_day_hours TIME,
    short_leave_hours TIME,
    is_night_shift BOOLEAN DEFAULT FALSE,
    shift_created_by INT NULL,
    shift_creator_name VARCHAR(150) NULL,
    working_days SET('MONDAY','TUESDAY','WEDNESDAY','THURSDAY','FRIDAY','SATURDAY','SUNDAY')
        DEFAULT 'MONDAY,TUESDAY,WEDNESDAY,THURSDAY,FRIDAY',
    FOREIGN KEY (org_id) REFERENCES apt_organizations(id) ON DELETE CASCADE,
    FOREIGN KEY (shift_created_by) REFERENCES apt_users(id) ON DELETE SET NULL
);

-- 8. ORG TEAMS
CREATE TABLE org_teams (
    id INT PRIMARY KEY AUTO_INCREMENT,
    org_id INT NOT NULL,
    admin_id INT NOT NULL,
    created_by INT NOT NULL,
    team_name VARCHAR(150) NOT NULL,
    team_info VARCHAR(350),
    total_number_of_members INT DEFAULT 1,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    CONSTRAINT fk_team_org FOREIGN KEY (org_id) REFERENCES apt_organizations(id) ON DELETE CASCADE,
    CONSTRAINT fk_team_admin FOREIGN KEY (admin_id) REFERENCES apt_users(id) ON DELETE CASCADE,
    CONSTRAINT fk_team_created_by FOREIGN KEY (created_by) REFERENCES apt_users(id) ON DELETE CASCADE,
    CONSTRAINT unique_team_name_per_org UNIQUE(org_id, team_name)
);

-- 9. HOLIDAYS
CREATE TABLE holidays (
    id INT AUTO_INCREMENT PRIMARY KEY,
    org_id INT NOT NULL,
    holiday_name VARCHAR(100),
    holiday_date DATE NOT NULL,
    end_date DATE NULL,
    holiday_created_by_id INT NULL,
    holiday_created_by_name VARCHAR(150),
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY unique_holiday (org_id, holiday_date),
    FOREIGN KEY (holiday_created_by_id) REFERENCES apt_users(id) ON DELETE SET NULL,
    FOREIGN KEY (org_id) REFERENCES apt_organizations(id) ON DELETE CASCADE
);

-- 10. ORGANIZATION IPS
CREATE TABLE organization_ips (
    id INT AUTO_INCREMENT PRIMARY KEY,
    org_id INT NOT NULL,
    ip_address VARCHAR(45) NOT NULL,
    ip_added_by_id INT NULL,
    ip_added_by_name VARCHAR(150),
    label VARCHAR(100),
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (org_id) REFERENCES apt_organizations(id) ON DELETE CASCADE,
    FOREIGN KEY (ip_added_by_id) REFERENCES apt_users(id) ON DELETE SET NULL
);

-- 11. LEAVE TYPES (per organization)
CREATE TABLE leave_types (
    id INT AUTO_INCREMENT PRIMARY KEY,
    org_id INT NOT NULL,
    leave_type_name VARCHAR(100) NOT NULL,
    CONSTRAINT uq_leave_type UNIQUE (org_id, leave_type_name),
    CONSTRAINT fk_leave_type_org FOREIGN KEY (org_id) REFERENCES apt_organizations(id)
);

-- 12. SUB FEATURES
CREATE TABLE apt_sub_features (
    id INT PRIMARY KEY AUTO_INCREMENT,
    sub_feature_name VARCHAR(100),
    parent_feature_id INT NOT NULL,
    sub_feature_path VARCHAR(110),
    FOREIGN KEY (parent_feature_id) REFERENCES apt_features(id)
);

-- ============================================================================
-- LEVEL 3: MAPPINGS, MEMBERSHIPS & ACCESS CONTROL
-- ============================================================================

-- 13. USER ROLES
CREATE TABLE apt_user_roles (
    id INT PRIMARY KEY AUTO_INCREMENT,
    user_id INT NOT NULL,
    role_id INT NOT NULL,
    org_id INT NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES apt_users(id) ON DELETE CASCADE,
    FOREIGN KEY (role_id) REFERENCES apt_roles(id) ON DELETE CASCADE,
    FOREIGN KEY (org_id) REFERENCES apt_organizations(id) ON DELETE CASCADE,
    UNIQUE(user_id, role_id, org_id)
);

-- 14. ROLE FEATURES
CREATE TABLE apt_role_features (
    id INT PRIMARY KEY AUTO_INCREMENT,
    role_id INT NOT NULL,
    feature_id INT NOT NULL,
    org_id INT NOT NULL,
    FOREIGN KEY (role_id) REFERENCES apt_roles(id) ON DELETE CASCADE,
    FOREIGN KEY (feature_id) REFERENCES apt_features(id) ON DELETE CASCADE,
    FOREIGN KEY (org_id) REFERENCES apt_organizations(id) ON DELETE CASCADE,
    UNIQUE(role_id, feature_id, org_id)
);

-- 15. USER FEATURE OVERRIDES
CREATE TABLE apt_user_feature_overrides (
    id INT PRIMARY KEY AUTO_INCREMENT,
    user_id INT NOT NULL,
    feature_id INT NOT NULL,
    org_id INT NOT NULL,
    is_allowed BOOLEAN NOT NULL DEFAULT TRUE,
    FOREIGN KEY (user_id) REFERENCES apt_users(id) ON DELETE CASCADE,
    FOREIGN KEY (feature_id) REFERENCES apt_features(id) ON DELETE CASCADE,
    FOREIGN KEY (org_id) REFERENCES apt_organizations(id) ON DELETE CASCADE,
    UNIQUE(user_id, feature_id, org_id)
);

-- 16. ORG FEATURE ACCESS
CREATE TABLE apt_org_feature_access (
    id INT PRIMARY KEY AUTO_INCREMENT,
    org_id INT NOT NULL,
    feature_id INT NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (feature_id) REFERENCES apt_features(id) ON DELETE CASCADE,
    FOREIGN KEY (org_id) REFERENCES apt_organizations(id) ON DELETE CASCADE
);

-- 17. ORG SUB FEATURE ACCESS
CREATE TABLE apt_org_sub_features_access (
    id INT PRIMARY KEY AUTO_INCREMENT,
    org_id INT NOT NULL,
    sub_feature_id INT,
    parent_feature_id INT NOT NULL,
    FOREIGN KEY (org_id) REFERENCES apt_organizations(id),
    FOREIGN KEY (sub_feature_id) REFERENCES apt_sub_features(id),
    FOREIGN KEY (parent_feature_id) REFERENCES apt_features(id),
    UNIQUE(org_id, sub_feature_id)
);

-- 18. ORG MEMBERS
CREATE TABLE apt_org_members (
    id INT PRIMARY KEY AUTO_INCREMENT,
    user_id INT NOT NULL,
    org_id INT NOT NULL,
    emp_code VARCHAR(50) NULL,
    is_active BOOLEAN DEFAULT 1,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES apt_users(id) ON DELETE CASCADE,
    FOREIGN KEY (org_id) REFERENCES apt_organizations(id) ON DELETE CASCADE,
    UNIQUE(user_id, org_id)
);

-- 19. EMPLOYEE FEATURE ACCESS
CREATE TABLE org_employee_feature_access (
    id INT PRIMARY KEY AUTO_INCREMENT,
    employee_id INT NOT NULL,
    org_id INT NOT NULL,
    feature_id INT,
    access_permission BOOLEAN DEFAULT 0,
    FOREIGN KEY (employee_id) REFERENCES apt_users(id),
    FOREIGN KEY (org_id) REFERENCES apt_organizations(id),
    FOREIGN KEY (feature_id) REFERENCES apt_features(id),
    UNIQUE(employee_id, feature_id)
);

-- 20. EMPLOYEE SUB FEATURE ACCESS
CREATE TABLE org_employee_sub_features_access (
    id INT PRIMARY KEY AUTO_INCREMENT,
    employee_id INT,
    org_id INT,
    feature_id INT,
    sub_feature_id INT,
    access_permission BOOLEAN DEFAULT 0,
    feature_access VARCHAR(250),
    FOREIGN KEY (employee_id) REFERENCES apt_users(id),
    FOREIGN KEY (org_id) REFERENCES apt_organizations(id),
    FOREIGN KEY (feature_id) REFERENCES apt_features(id),
    FOREIGN KEY (sub_feature_id) REFERENCES apt_sub_features(id),
    UNIQUE(employee_id, sub_feature_id)
);

-- 21. DASHBOARD MANAGEMENT
CREATE TABLE dashboard_management (
    id INT PRIMARY KEY AUTO_INCREMENT,
    employee_id INT,
    org_id INT,
    dashboard_type ENUM('management', 'employee') DEFAULT 'employee',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY unique_employee_org (employee_id, org_id),
    FOREIGN KEY (employee_id) REFERENCES apt_users(id),
    FOREIGN KEY (org_id) REFERENCES apt_organizations(id)
);

-- 22. TEAM MEMBERS
CREATE TABLE team_members (
    id INT PRIMARY KEY AUTO_INCREMENT,
    user_id INT NOT NULL,
    team_id INT NOT NULL,
    org_id INT NOT NULL,
    joined_date TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    leave_date TIMESTAMP NULL DEFAULT NULL,
    added_by_id INT NULL,
    added_by_name VARCHAR(250),
    removed_by_id INT NULL,
    removed_by_name VARCHAR(250),
    CONSTRAINT fk_team_member_user FOREIGN KEY (user_id) REFERENCES apt_users(id) ON DELETE CASCADE,
    CONSTRAINT fk_team_member_team FOREIGN KEY (team_id) REFERENCES org_teams(id) ON DELETE CASCADE,
    CONSTRAINT fk_team_member_org FOREIGN KEY (org_id) REFERENCES apt_organizations(id) ON DELETE CASCADE,
    CONSTRAINT fk_team_member_added_by FOREIGN KEY (added_by_id) REFERENCES apt_users(id),
    CONSTRAINT fk_team_member_removed_by FOREIGN KEY (removed_by_id) REFERENCES apt_users(id),
    CONSTRAINT unique_user_team UNIQUE(user_id, team_id)
);

-- 23. USER SHIFTS
CREATE TABLE user_shifts (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NULL,
    shift_id INT NOT NULL,
    org_id INT NOT NULL,
    user_assigned_by INT NULL,
    assigned_by_name VARCHAR(150) NULL,
    FOREIGN KEY (user_id) REFERENCES apt_users(id) ON DELETE SET NULL,
    FOREIGN KEY (user_assigned_by) REFERENCES apt_users(id) ON DELETE SET NULL,
    FOREIGN KEY (shift_id) REFERENCES shifts(id) ON DELETE CASCADE,
    FOREIGN KEY (org_id) REFERENCES apt_organizations(id) ON DELETE CASCADE
);

-- 24. IP ADDRESS ASSIGNMENTS
CREATE TABLE ip_address_assignments (
    id INT PRIMARY KEY AUTO_INCREMENT,
    user_id INT NOT NULL,
    org_id INT NOT NULL,
    ip_address VARCHAR(45) NOT NULL,
    ip_label VARCHAR(150),
    ip_id INT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES apt_users(id),
    FOREIGN KEY (org_id) REFERENCES apt_organizations(id),
    CONSTRAINT fk_ip_assignment FOREIGN KEY (ip_id) REFERENCES organization_ips(id) ON DELETE CASCADE
);

-- ============================================================================
-- LEVEL 4: LOGGING & EMPLOYEE PROFILE
-- ============================================================================

-- 25. USER ACTIVITY LOGS
CREATE TABLE apt_user_activity_logs (
    id INT PRIMARY KEY AUTO_INCREMENT,
    performed_by INT NULL,
    affected_user_id INT NULL,
    org_id INT NULL,
    action_type VARCHAR(200),
    old_value JSON,
    new_value JSON,
    action_reason TEXT NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (performed_by) REFERENCES apt_users(id) ON DELETE SET NULL,
    FOREIGN KEY (affected_user_id) REFERENCES apt_users(id) ON DELETE SET NULL,
    FOREIGN KEY (org_id) REFERENCES apt_organizations(id) ON DELETE SET NULL
);

-- 26. MANAGEMENT ACTIVITY LOG
CREATE TABLE management_activity_log (
    id INT AUTO_INCREMENT PRIMARY KEY,
    org_id INT NOT NULL,
    activity_type VARCHAR(200),
    activity_overview TEXT,
    performed_by INT NULL,
    performed_by_name VARCHAR(150),
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (performed_by) REFERENCES apt_users(id) ON DELETE SET NULL,
    FOREIGN KEY (org_id) REFERENCES apt_organizations(id) ON DELETE CASCADE
);

-- 27. USER DOCS
CREATE TABLE user_docs (
    id INT PRIMARY KEY AUTO_INCREMENT,
    user_id INT NOT NULL,
    org_id INT NOT NULL,
    document_name VARCHAR(255),
    document_type VARCHAR(100),
    doc_url TEXT NOT NULL,
    public_id VARCHAR(255),
    resource_type VARCHAR(100),
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);

-- 28. EMPLOYEES BANK INFO
CREATE TABLE employees_bank_info (
    id INT PRIMARY KEY AUTO_INCREMENT,
    account_holder_name VARCHAR(200) NOT NULL,
    account_number VARCHAR(100) NOT NULL,
    bank_name VARCHAR(250) NOT NULL,
    bank_branch VARCHAR(250) NOT NULL,
    ifsc_code VARCHAR(20) NOT NULL,
    uan_number VARCHAR(50),
    user_id INT NOT NULL,
    org_id INT NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    CONSTRAINT fk_employee_bank_user FOREIGN KEY (user_id) REFERENCES apt_users(id) ON DELETE CASCADE,
    CONSTRAINT fk_employee_bank_org FOREIGN KEY (org_id) REFERENCES apt_organizations(id) ON DELETE CASCADE,
    CONSTRAINT unique_user_bank_account UNIQUE(user_id, org_id)
);

-- 29. USER EXTERNAL INFO
CREATE TABLE user_external_info (
    id INT PRIMARY KEY AUTO_INCREMENT,
    user_id INT NOT NULL,
    org_id INT NOT NULL,
    emergency_contact_name VARCHAR(150) NOT NULL,
    emergency_number VARCHAR(20) NOT NULL,
    relation_blood_line ENUM('father','mother','brother','sister','grandfather',
        'grandmother','son','daughter','wife','husband') NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    CONSTRAINT fk_external_user FOREIGN KEY (user_id) REFERENCES apt_users(id) ON DELETE CASCADE,
    CONSTRAINT fk_external_org FOREIGN KEY (org_id) REFERENCES apt_organizations(id) ON DELETE CASCADE,
    CONSTRAINT unique_user_external_info UNIQUE(user_id, org_id)
);

-- 30. EMPLOYEE REFERENCES
CREATE TABLE employee_references (
    id INT PRIMARY KEY AUTO_INCREMENT,
    employee_id INT NOT NULL,
    org_id INT NOT NULL,
    referred_by_id INT NOT NULL,
    referred_by_name VARCHAR(200),
    referred_by_designation_id INT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    CONSTRAINT fk_reference_employee FOREIGN KEY (employee_id) REFERENCES apt_users(id),
    CONSTRAINT fk_reference_org FOREIGN KEY (org_id) REFERENCES apt_organizations(id),
    CONSTRAINT fk_reference_referred_by FOREIGN KEY (referred_by_id) REFERENCES apt_users(id),
    CONSTRAINT fk_reference_designation FOREIGN KEY (referred_by_designation_id) REFERENCES apt_roles(id) ON DELETE SET NULL,
    CONSTRAINT unique_employee_reference UNIQUE(employee_id, org_id)
);

-- 31. PREVIOUS COMPANY REFERENCES (background verification)
CREATE TABLE previous_company_references (
    id INT PRIMARY KEY AUTO_INCREMENT,
    employee_id INT NOT NULL,
    org_id INT NOT NULL,
    previous_company_name VARCHAR(255) NOT NULL,
    company_email VARCHAR(255),
    employee_code VARCHAR(100),
    designation VARCHAR(150),
    employment_start_date DATE,
    employment_end_date DATE,
    person_name VARCHAR(250) NOT NULL,
    person_role ENUM('hr', 'reporting_manager') NOT NULL,
    person_contact_number1 VARCHAR(20) NOT NULL,
    person_contact_number2 VARCHAR(20),
    person_contact_email VARCHAR(255) NOT NULL,
    verification_status ENUM('pending','in_progress','verified','failed','unable_to_contact') DEFAULT 'pending',
    verification_notes TEXT,
    verification_by_id INT,
    verification_by_name VARCHAR(250),
    verified_at TIMESTAMP NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    FOREIGN KEY (employee_id) REFERENCES apt_users(id),
    FOREIGN KEY (org_id) REFERENCES apt_organizations(id),
    FOREIGN KEY (verification_by_id) REFERENCES apt_users(id)
);

-- 32. EMPLOYEE ASSETS
CREATE TABLE employee_assets (
    id INT PRIMARY KEY AUTO_INCREMENT,
    employee_id INT NOT NULL,
    org_id INT NOT NULL,
    asset_given_by_id INT NOT NULL,
    asset_name VARCHAR(250) NOT NULL,
    asset_summary VARCHAR(600),
    asset_type ENUM('laptop','mobile','software','email','sim','id_card','monitor','access_card','other') NOT NULL,
    asset_image_url TEXT,
    asset_status ENUM('active', 'returned', 'damaged', 'lost') DEFAULT 'active',
    is_returned BOOLEAN DEFAULT FALSE,
    returned_to_id INT NULL,
    handover_date_time DATETIME NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    CONSTRAINT fk_asset_employee FOREIGN KEY (employee_id) REFERENCES apt_users(id),
    CONSTRAINT fk_asset_org FOREIGN KEY (org_id) REFERENCES apt_organizations(id),
    CONSTRAINT fk_asset_given_by FOREIGN KEY (asset_given_by_id) REFERENCES apt_users(id),
    CONSTRAINT fk_asset_returned_to FOREIGN KEY (returned_to_id) REFERENCES apt_users(id)
);

-- 33. EMPLOYEE SALARY
CREATE TABLE employee_salary (
    id INT AUTO_INCREMENT PRIMARY KEY,
    employee_id INT NOT NULL,
    org_id INT NOT NULL,
    basic_salary DECIMAL(10,2) DEFAULT 0,
    house_rent_allowance DECIMAL(10,2) DEFAULT 0,
    special_allowance DECIMAL(10,2) DEFAULT 0,
    convey DECIMAL(10,2) DEFAULT 0,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    CONSTRAINT fk_salary_employee FOREIGN KEY (employee_id) REFERENCES apt_users(id),
    CONSTRAINT fk_salary_org FOREIGN KEY (org_id) REFERENCES apt_organizations(id),
    CONSTRAINT unique_employee_salary UNIQUE (employee_id, org_id)
);

-- ============================================================================
-- LEVEL 5: ATTENDANCE, LEAVE, OPERATIONS & LIFECYCLE
-- ============================================================================

-- 34. ATTENDANCE
CREATE TABLE attendance (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NULL,
    user_name VARCHAR(100) NOT NULL,
    user_email VARCHAR(100) NOT NULL,
    user_role_name VARCHAR(100) NOT NULL,
    org_id INT NOT NULL,
    attendance_date DATE NOT NULL,
    check_in DATETIME DEFAULT NULL,
    check_out DATETIME DEFAULT NULL,
    attendance_status ENUM('present','absent','half_day','late','short_leave') DEFAULT 'absent',
    working_hours DECIMAL(6,2) DEFAULT 0,
    working_time INT NULL,
    UNIQUE KEY unique_attendance (org_id, user_email, attendance_date),
    FOREIGN KEY (user_id) REFERENCES apt_users(id) ON DELETE SET NULL,
    FOREIGN KEY (org_id) REFERENCES apt_organizations(id) ON DELETE CASCADE
);

-- 35. USER ATTENDANCE LOGS (entry / exit punches)
CREATE TABLE user_attendance_logs (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NOT NULL,
    attendance_id INT NOT NULL,
    org_id INT NOT NULL,
    user_name VARCHAR(250),
    user_email VARCHAR(350),
    action_type ENUM('ENTRY', 'EXIT') NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES apt_users(id),
    FOREIGN KEY (attendance_id) REFERENCES attendance(id),
    FOREIGN KEY (org_id) REFERENCES apt_organizations(id),
    INDEX idx_user (user_id),
    INDEX idx_org (org_id),
    INDEX idx_attendance (attendance_id),
    INDEX idx_created_at (created_at)
);

-- 36. ATTENDANCE LOGS
CREATE TABLE attendance_logs (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NULL,
    action_type ENUM('check_in', 'check_out', 'manual_update'),
    timestamp_time DATETIME DEFAULT CURRENT_TIMESTAMP,
    org_id INT NOT NULL,
    FOREIGN KEY (user_id) REFERENCES apt_users(id) ON DELETE SET NULL,
    FOREIGN KEY (org_id) REFERENCES apt_organizations(id) ON DELETE CASCADE
);

-- 37. LEAVE QUERY (legacy leave requests)
CREATE TABLE leave_quiry (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NULL,
    user_name VARCHAR(100) NOT NULL,
    user_email VARCHAR(100) NOT NULL,
    org_id INT NOT NULL,
    team_id INT NULL,
    leave_type VARCHAR(100) NOT NULL,
    leave_type_id INT NULL,
    start_date DATE NOT NULL,
    end_date DATE DEFAULT NULL,
    reason TEXT,
    status ENUM('pending', 'approved', 'rejected') DEFAULT 'pending',
    approved_by INT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES apt_users(id) ON DELETE SET NULL,
    FOREIGN KEY (approved_by) REFERENCES apt_users(id) ON DELETE SET NULL,
    FOREIGN KEY (org_id) REFERENCES apt_organizations(id) ON DELETE CASCADE,
    CONSTRAINT lq_team_fk FOREIGN KEY (team_id) REFERENCES org_teams(id)
);

-- 38. LEAVE BALANCE (monthly)
CREATE TABLE leave_balance (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NULL,
    org_id INT NOT NULL,
    year INT,
    month INT,
    total_leaves INT DEFAULT 0,
    used_leaves INT DEFAULT 0,
    remaining_leaves INT DEFAULT 0,
    last_leave_update DATE,
    UNIQUE(user_id, org_id, year, month),
    FOREIGN KEY (user_id) REFERENCES apt_users(id) ON DELETE SET NULL,
    FOREIGN KEY (org_id) REFERENCES apt_organizations(id) ON DELETE CASCADE
);

-- 39. COMPANY LEAVE SHEET
CREATE TABLE company_leave_sheet (
    id INT PRIMARY KEY AUTO_INCREMENT,
    org_id INT,
    user_id INT,
    leaves_per_month INT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NULL DEFAULT NULL ON UPDATE CURRENT_TIMESTAMP,
    FOREIGN KEY (org_id) REFERENCES apt_organizations(id),
    FOREIGN KEY (user_id) REFERENCES apt_users(id),
    CONSTRAINT unique_user_org UNIQUE (org_id, user_id)
);

-- 40. EMPLOYEE LEAVE BALANCE (per leave type)
CREATE TABLE employee_leave_balance (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NOT NULL,
    org_id INT NOT NULL,
    leave_type_id INT NOT NULL,
    total_leaves INT DEFAULT 0,
    used_leaves INT DEFAULT 0,
    remaining_leaves INT DEFAULT 0,
    FOREIGN KEY (leave_type_id) REFERENCES leave_types(id)
);

-- 41. LEAVE SCHEDULER
CREATE TABLE leave_scheduler (
    id INT PRIMARY KEY AUTO_INCREMENT,
    user_id INT NOT NULL,
    org_id INT NOT NULL,
    leave_type_id INT NOT NULL,
    allocation_frequency ENUM('monthly','quarterly','half_yearly','yearly') NOT NULL,
    leaves_per_cycle INT NOT NULL,
    carry_forward BOOLEAN DEFAULT FALSE,
    max_carry_forward INT DEFAULT 0,
    next_allocation_date DATE NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES apt_users(id),
    FOREIGN KEY (org_id) REFERENCES apt_organizations(id),
    FOREIGN KEY (leave_type_id) REFERENCES leave_types(id)
);

-- 42. EMPLOYEE LEAVE (leave applications)
CREATE TABLE employee_leave (
    id INT PRIMARY KEY AUTO_INCREMENT,
    user_id INT NOT NULL,
    org_id INT NOT NULL,
    team_id INT,
    leave_type_id INT NOT NULL,
    leave_duration ENUM('short_leave', 'half_day', 'full_day'),
    start_date DATE,
    end_date DATE,
    leave_days DECIMAL(3,1),
    session_info ENUM('session_1', 'session_2'),
    timing TIME,
    reason TEXT,
    leave_status ENUM('pending', 'approved', 'rejected') DEFAULT 'pending',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES apt_users(id),
    FOREIGN KEY (org_id) REFERENCES apt_organizations(id),
    FOREIGN KEY (team_id) REFERENCES org_teams(id),
    FOREIGN KEY (leave_type_id) REFERENCES leave_types(id)
);

-- 43. LEAVE REVIEWER
CREATE TABLE leave_reviewer (
    id INT PRIMARY KEY AUTO_INCREMENT,
    reviewer_id INT NOT NULL,
    leave_query_id INT NOT NULL,
    query_status ENUM('pending', 'approved', 'rejected') DEFAULT 'pending',
    approval_role ENUM('reporting_manager', 'hr', 'admin'),
    approval_role_id INT NOT NULL,
    review_comment TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    FOREIGN KEY (reviewer_id) REFERENCES apt_users(id),
    FOREIGN KEY (leave_query_id) REFERENCES employee_leave(id),
    FOREIGN KEY (approval_role_id) REFERENCES apt_roles(id)
);

-- 44. ATTENDANCE RELATED QUERIES
CREATE TABLE attendance_related_queries (
    id INT PRIMARY KEY AUTO_INCREMENT,
    user_id INT NOT NULL,
    org_id INT NOT NULL,
    team_id INT,
    query_status ENUM('pending', 'approved', 'rejected') DEFAULT 'pending',
    category ENUM('forget_punch_in', 'forget_punch_out', 'late_punch_in') NOT NULL,
    query_message TEXT NOT NULL,
    attendance_date DATE NOT NULL,
    approved_by INT NULL,
    approved_by_name VARCHAR(200) NULL,
    admin_response TEXT NULL,
    resolved_at DATETIME NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES apt_users(id),
    FOREIGN KEY (org_id) REFERENCES apt_organizations(id),
    FOREIGN KEY (team_id) REFERENCES org_teams(id),
    FOREIGN KEY (approved_by) REFERENCES apt_users(id)
);

-- 45. REGULARIZATION
CREATE TABLE regularization (
    id INT PRIMARY KEY AUTO_INCREMENT,
    request_type ENUM('check_in','check_out','both') NOT NULL,
    check_in_time TIME NULL,
    check_out_time TIME NULL,
    action_date DATE NOT NULL,
    user_id INT NOT NULL,
    org_id INT NOT NULL,
    reporting_manager INT NOT NULL,
    reason TEXT NOT NULL,
    reg_status ENUM('pending','hr_pending','approved','rejected') DEFAULT 'pending',
    review_comment TEXT NULL,
    approved_by INT NULL,
    approved_at DATETIME NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES apt_users(id),
    FOREIGN KEY (org_id) REFERENCES apt_organizations(id),
    FOREIGN KEY (reporting_manager) REFERENCES apt_users(id),
    FOREIGN KEY (approved_by) REFERENCES apt_users(id)
);

-- 46. REGULARIZATION BALANCE
CREATE TABLE regularization_balance (
    id INT PRIMARY KEY AUTO_INCREMENT,
    user_id INT NOT NULL,
    org_id INT NOT NULL,
    balance INT NOT NULL DEFAULT 0,
    used INT NOT NULL DEFAULT 0,
    assigned_by INT NOT NULL,
    valid_from DATE,
    valid_to DATE,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES apt_users(id),
    FOREIGN KEY (org_id) REFERENCES apt_organizations(id),
    FOREIGN KEY (assigned_by) REFERENCES apt_users(id),
    UNIQUE KEY uk_user_org (user_id, org_id)
);

-- 47. REGULARIZATION HR REVIEW
CREATE TABLE regularization_hr_review (
    id INT PRIMARY KEY AUTO_INCREMENT,
    regularization_id INT NOT NULL,
    hr_id INT NOT NULL,
    hr_action ENUM('pending','approved','rejected') DEFAULT 'pending',
    review_comment TEXT,
    reviewed_at DATETIME NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    FOREIGN KEY (regularization_id) REFERENCES regularization(id),
    FOREIGN KEY (hr_id) REFERENCES apt_users(id)
);

-- 48. COMP-OFF QUERY
CREATE TABLE employee_compoff_query (
    id INT PRIMARY KEY AUTO_INCREMENT,
    user_id INT NOT NULL,
    org_id INT NOT NULL,
    compoff_date DATE NOT NULL,
    check_in TIME NOT NULL,
    check_out TIME NOT NULL,
    work_status ENUM('half_day','full_day') NOT NULL,
    reason TEXT,
    query_status ENUM('pending','approved','rejected') DEFAULT 'pending',
    review_comment TEXT,
    reporting_manager INT NOT NULL,
    approved_by INT NULL,
    approved_at DATETIME NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES apt_users(id),
    FOREIGN KEY (org_id) REFERENCES apt_organizations(id),
    FOREIGN KEY (reporting_manager) REFERENCES apt_users(id),
    FOREIGN KEY (approved_by) REFERENCES apt_users(id),
    UNIQUE KEY uk_user_date (user_id, compoff_date)
);

-- 49. COMP-OFF BALANCE
CREATE TABLE employee_compoff_balance (
    id INT PRIMARY KEY AUTO_INCREMENT,
    user_id INT NOT NULL,
    org_id INT NOT NULL,
    balance DECIMAL(3,1) DEFAULT 0,
    used DECIMAL(3,1) DEFAULT 0,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES apt_users(id),
    FOREIGN KEY (org_id) REFERENCES apt_organizations(id),
    UNIQUE KEY uk_user_org (user_id, org_id)
);

-- 50. EMPLOYEE TASKS
CREATE TABLE employee_tasks (
    id INT PRIMARY KEY AUTO_INCREMENT,
    employee_id INT NOT NULL,
    org_id INT NOT NULL,
    team_id INT,
    assigned_by INT NOT NULL,
    reporting_manager INT NOT NULL,
    task_title VARCHAR(255) NOT NULL,
    task_description TEXT,
    task_priority ENUM('high','medium','low') DEFAULT 'medium',
    task_status ENUM('pending','in-progress','delay','completed') DEFAULT 'pending',
    complete_status ENUM('pending','approved','rejected') DEFAULT 'pending',
    task_start_date DATETIME,
    task_deadline DATETIME,
    employee_completed_at DATETIME,
    manager_remarks TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    FOREIGN KEY (employee_id) REFERENCES apt_users(id),
    FOREIGN KEY (org_id) REFERENCES apt_organizations(id),
    FOREIGN KEY (team_id) REFERENCES org_teams(id),
    FOREIGN KEY (assigned_by) REFERENCES apt_users(id),
    FOREIGN KEY (reporting_manager) REFERENCES apt_users(id)
);

-- 51. EMPLOYEE EXIT PROCESS
CREATE TABLE employee_exit_process (
    id INT PRIMARY KEY AUTO_INCREMENT,
    employee_id INT NOT NULL,
    org_id INT NOT NULL,
    team_id INT,
    action_type ENUM('resignation', 'termination') NOT NULL,
    action_reason TEXT NOT NULL,
    application_status ENUM('pending', 'approved', 'rejected', 'in_progress') DEFAULT 'pending',
    exit_date DATE NULL,
    last_working_day DATE NULL,
    action_performed_by INT NULL,
    response_by_id INT NULL,
    response_message TEXT NULL,
    resolved_at DATETIME NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    FOREIGN KEY (employee_id) REFERENCES apt_users(id),
    FOREIGN KEY (org_id) REFERENCES apt_organizations(id),
    FOREIGN KEY (team_id) REFERENCES org_teams(id),
    FOREIGN KEY (action_performed_by) REFERENCES apt_users(id),
    FOREIGN KEY (response_by_id) REFERENCES apt_users(id)
);

-- 52. HANDOVER QUERY
CREATE TABLE handover_query (
    id INT PRIMARY KEY AUTO_INCREMENT,
    employee_id INT NOT NULL,
    org_id INT NOT NULL,
    team_id INT,
    asset_id INT NULL,
    custom_task_name VARCHAR(250) NULL,
    manager_id INT NOT NULL,
    handover_status ENUM('pending', 'handover_completed', 'damaged', 'missing') DEFAULT 'pending',
    remarks TEXT NULL,
    handover_date DATETIME NULL,
    employee_exit_process_id INT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    FOREIGN KEY (employee_id) REFERENCES apt_users(id),
    FOREIGN KEY (org_id) REFERENCES apt_organizations(id),
    FOREIGN KEY (team_id) REFERENCES org_teams(id),
    FOREIGN KEY (manager_id) REFERENCES apt_users(id),
    FOREIGN KEY (asset_id) REFERENCES employee_assets(id),
    CONSTRAINT emp_ex_pr_frgn_key FOREIGN KEY (employee_exit_process_id) REFERENCES employee_exit_process(id)
);

-- ============================================================================
-- LEVEL 6: BIOMETRIC SYNC & BACKUPS
-- (also auto-created at startup by db/ensureBiometricSchema.js)
-- ============================================================================

CREATE TABLE biometric_employee_mappings (
    id INT AUTO_INCREMENT PRIMARY KEY,
    org_id INT NOT NULL,
    biometric_employee_code VARCHAR(100) NOT NULL,
    user_id INT NOT NULL,
    employee_name VARCHAR(250) NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uq_bio_map_org_code (org_id, biometric_employee_code),
    UNIQUE KEY uq_bio_map_org_user (org_id, user_id),
    FOREIGN KEY (org_id) REFERENCES apt_organizations(id) ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES apt_users(id) ON DELETE CASCADE
);

CREATE TABLE biometric_sync_state (
    id INT AUTO_INCREMENT PRIMARY KEY,
    org_id INT NOT NULL,
    source_table VARCHAR(200) NOT NULL,
    last_cursor_id BIGINT NOT NULL DEFAULT 0,
    last_synced_at DATETIME NULL,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uq_bio_sync_org_table (org_id, source_table),
    FOREIGN KEY (org_id) REFERENCES apt_organizations(id) ON DELETE CASCADE
);

CREATE TABLE biometric_sync_logs (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    org_id INT NOT NULL,
    started_at DATETIME NOT NULL,
    finished_at DATETIME NULL,
    status ENUM('success', 'partial', 'failed') NOT NULL DEFAULT 'success',
    tables_synced JSON NULL,
    records_imported INT NOT NULL DEFAULT 0,
    records_skipped INT NOT NULL DEFAULT 0,
    error_message TEXT NULL,
    FOREIGN KEY (org_id) REFERENCES apt_organizations(id) ON DELETE CASCADE
);

CREATE TABLE biometric_processed_punches (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    org_id INT NOT NULL,
    source_table VARCHAR(200) NOT NULL,
    source_row_id BIGINT NOT NULL,
    punch_fingerprint VARCHAR(255) NOT NULL,
    processed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uq_bio_punch (org_id, source_table, source_row_id),
    UNIQUE KEY uq_bio_fingerprint (org_id, punch_fingerprint)
);

CREATE TABLE biometric_live_punch_feed (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    org_id INT NOT NULL,
    device_log_id BIGINT NOT NULL,
    source_table VARCHAR(200) NOT NULL DEFAULT 'sync_agent',
    employee_code VARCHAR(100) NOT NULL,
    employee_name VARCHAR(250) NULL,
    user_id INT NULL,
    portal_user_name VARCHAR(250) NULL,
    punch_at DATETIME NOT NULL,
    punch_date DATE NOT NULL,
    direction VARCHAR(20) NOT NULL DEFAULT 'unknown',
    device_id VARCHAR(50) NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uq_bio_feed_log (org_id, source_table, device_log_id),
    KEY idx_bio_feed_org_date (org_id, punch_date, device_log_id),
    FOREIGN KEY (org_id) REFERENCES apt_organizations(id) ON DELETE CASCADE
);

CREATE TABLE attendance_all_backup (
    ID INT AUTO_INCREMENT PRIMARY KEY,
    EMP_CODE VARCHAR(50),
    PunchDate DATETIME,
    UpdateFlag VARCHAR(50),
    MachinID VARCHAR(50),
    UpdatedOn DATETIME,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE backup_logs (
    id INT PRIMARY KEY AUTO_INCREMENT,
    last_backup_date DATETIME NOT NULL,
    latest_backup TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

SET FOREIGN_KEY_CHECKS = 1;
