import pg from "pg";
import { config } from "../config/env.js";
import { logger } from "../config/logger.js";

const { Client } = pg;

export async function ensureDatabaseAndTables(): Promise<void> {
  const url = new URL(config.databaseUrl);
  const targetDb = url.pathname.replace("/", "") || "FleetDB";

  // Connect to postgres maintenance DB first to check/create target database
  url.pathname = "/postgres";
  const adminClient = new Client({ connectionString: url.toString() });

  try {
    await adminClient.connect();
    const res = await adminClient.query(
      `SELECT 1 FROM pg_database WHERE datname = $1`,
      [targetDb],
    );

    if (res.rowCount === 0) {
      logger.info(
        `[Database] Database "${targetDb}" does not exist. Creating...`,
      );
      await adminClient.query(`CREATE DATABASE "${targetDb}"`);
      logger.info(`[Database] Database "${targetDb}" created successfully.`);
    } else {
      logger.info(`[Database] Database "${targetDb}" exists.`);
    }
  } catch (err: unknown) {
    const error = err as Error;
    logger.warn(
      { error: error.message },
      "[Database] Notice checking target database",
    );
  } finally {
    await adminClient.end().catch(() => {});
  }

  // Connect to target database and create tables
  const dbClient = new Client({ connectionString: config.databaseUrl });
  let migrationLockAcquired = false;
  const migrationLockKey = `fleet-schema-migration:${targetDb}`;
  try {
    await dbClient.connect();
    await dbClient.query("SELECT pg_advisory_lock(hashtext($1))", [
      migrationLockKey,
    ]);
    migrationLockAcquired = true;
    logger.info(`[Database] Initializing schema tables in "${targetDb}"...`);

    await dbClient.query(`
      CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

      CREATE TABLE IF NOT EXISTS vehicles (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        plate_number TEXT NOT NULL UNIQUE,
        model TEXT NOT NULL DEFAULT 'Standard Fleet Unit',
        vehicle_type TEXT NOT NULL DEFAULT 'commuter_van',
        assigned_driver TEXT,
        current_km INTEGER NOT NULL DEFAULT 0,
        last_pms_km INTEGER NOT NULL DEFAULT 0,
        pms_interval_km INTEGER NOT NULL DEFAULT 5000,
        status TEXT NOT NULL DEFAULT 'active',
        created_at TIMESTAMP NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMP NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS purchase_requisitions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        pr_number TEXT NOT NULL UNIQUE,
        department TEXT NOT NULL,
        amount INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'draft',
        purpose TEXT NOT NULL,
        approved_by TEXT,
        approved_at TIMESTAMP,
        procurement_notes TEXT,
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS document_counters (
        prefix TEXT NOT NULL,
        year INTEGER NOT NULL,
        last_value INTEGER NOT NULL,
        PRIMARY KEY (prefix, year)
      );

      CREATE TABLE IF NOT EXISTS pms_records (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        vehicle_id UUID NOT NULL REFERENCES vehicles(id) ON DELETE CASCADE,
        pms_km INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'scheduled',
        notes TEXT,
        completed_at TIMESTAMP,
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS repair_work_orders (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        work_order_number TEXT NOT NULL UNIQUE,
        vehicle_id UUID NOT NULL REFERENCES vehicles(id) ON DELETE CASCADE,
        description TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        linked_pr_id UUID REFERENCES purchase_requisitions(id),
        has_pms_compliance BOOLEAN NOT NULL DEFAULT FALSE,
        incident_report_filed BOOLEAN NOT NULL DEFAULT FALSE,
        procurement_fulfillment_status TEXT NOT NULL DEFAULT 'pending_pr_approval',
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS incident_reports (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        vehicle_id UUID NOT NULL REFERENCES vehicles(id) ON DELETE CASCADE,
        repair_work_order_id UUID REFERENCES repair_work_orders(id) ON DELETE CASCADE,
        reported_by TEXT NOT NULL,
        incident_date TIMESTAMP NOT NULL,
        reason TEXT NOT NULL,
        damages_description TEXT NOT NULL,
        preventative_action TEXT,
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS tsrf_requests (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        request_number TEXT NOT NULL UNIQUE,
        department TEXT NOT NULL,
        department_code TEXT,
        department_head_user_id UUID,
        project_name TEXT NOT NULL,
        origin TEXT NOT NULL,
        destination TEXT NOT NULL,
        stops_json TEXT NOT NULL DEFAULT '[]',
        passengers_json TEXT NOT NULL DEFAULT '[]',
        cargo_json TEXT NOT NULL DEFAULT '[]',
        vehicle_type TEXT NOT NULL DEFAULT 'commuter_van',
        assigned_vehicle_id UUID REFERENCES vehicles(id),
        assigned_driver TEXT,
        departure_date TIMESTAMP NOT NULL,
        call_time TEXT NOT NULL,
        starting_km INTEGER,
        ending_km INTEGER,
        is_flagged_after_cutoff BOOLEAN NOT NULL DEFAULT FALSE,
        cutoff_reason TEXT,
        approval_status TEXT NOT NULL DEFAULT 'pending',
        linked_pr_id UUID REFERENCES purchase_requisitions(id),
        trip_status TEXT NOT NULL DEFAULT 'requested',
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS roles (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        key TEXT NOT NULL UNIQUE,
        label TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        color TEXT NOT NULL DEFAULT '#6366f1',
        is_system BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMP NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMP NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS permissions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        key TEXT NOT NULL UNIQUE,
        label TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        module_group TEXT NOT NULL DEFAULT 'general',
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS role_login_redirects (
        role_key TEXT PRIMARY KEY,
        landing_page TEXT NOT NULL,
        updated_by_id TEXT NOT NULL,
        updated_at TIMESTAMP NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS role_permissions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        role_id UUID NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
        permission_key TEXT NOT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS users (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        name TEXT NOT NULL,
        email TEXT NOT NULL UNIQUE,
        role TEXT NOT NULL DEFAULT 'driver',
        department TEXT NOT NULL DEFAULT 'Fleet Operations',
        department_code TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        last_active TIMESTAMP,
        created_at TIMESTAMP NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMP NOT NULL DEFAULT NOW()
      );
      ALTER TABLE users ADD COLUMN IF NOT EXISTS department_code TEXT;
      ALTER TABLE tsrf_requests ADD COLUMN IF NOT EXISTS department_code TEXT;
      ALTER TABLE tsrf_requests ADD COLUMN IF NOT EXISTS department_head_user_id UUID;
      DO $$ BEGIN
        ALTER TABLE tsrf_requests ADD CONSTRAINT tsrf_requests_department_head_user_fk
          FOREIGN KEY (department_head_user_id) REFERENCES users(id) ON DELETE SET NULL;
      EXCEPTION WHEN duplicate_object THEN NULL;
      END $$;

      CREATE TABLE IF NOT EXISTS auth_identities (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        provider TEXT NOT NULL,
        issuer TEXT NOT NULL DEFAULT '',
        subject TEXT NOT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT NOW(),
        last_used_at TIMESTAMP,
        UNIQUE (provider, issuer, subject)
      );

      CREATE TABLE IF NOT EXISTS local_credentials (
        user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        password_hash TEXT,
        password_changed_at TIMESTAMP NOT NULL DEFAULT NOW(),
        reset_required BOOLEAN NOT NULL DEFAULT FALSE,
        updated_at TIMESTAMP NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS auth_sessions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        csrf_token_hash TEXT NOT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT NOW(),
        last_used_at TIMESTAMP NOT NULL DEFAULT NOW(),
        expires_at TIMESTAMP NOT NULL,
        revoked_at TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS password_reset_tokens (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        expires_at TIMESTAMP NOT NULL,
        consumed_at TIMESTAMP,
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS auth_signup_requests (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        name TEXT NOT NULL,
        email TEXT NOT NULL UNIQUE,
        department TEXT NOT NULL,
        department_code TEXT NOT NULL DEFAULT '',
        requested_role TEXT,
        password_hash TEXT NOT NULL,
        verification_token_hash TEXT,
        verification_expires_at TIMESTAMP NOT NULL,
        email_verified_at TIMESTAMP,
        status TEXT NOT NULL DEFAULT 'pending_verification',
        assigned_role TEXT,
        linked_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
        reviewed_at TIMESTAMP,
        reviewed_by_id UUID REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMP NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMP NOT NULL DEFAULT NOW()
      );
      ALTER TABLE auth_signup_requests ALTER COLUMN verification_token_hash DROP NOT NULL;
      ALTER TABLE auth_signup_requests ALTER COLUMN password_hash DROP NOT NULL;
      ALTER TABLE auth_signup_requests ADD COLUMN IF NOT EXISTS assigned_role TEXT;
      ALTER TABLE auth_signup_requests ADD COLUMN IF NOT EXISTS department_code TEXT NOT NULL DEFAULT '';
      ALTER TABLE auth_signup_requests ADD COLUMN IF NOT EXISTS requested_role TEXT;
      ALTER TABLE auth_signup_requests ADD COLUMN IF NOT EXISTS linked_user_id UUID REFERENCES users(id) ON DELETE SET NULL;
      ALTER TABLE auth_signup_requests ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMP;
      ALTER TABLE auth_signup_requests ADD COLUMN IF NOT EXISTS reviewed_by_id UUID REFERENCES users(id) ON DELETE SET NULL;

      CREATE INDEX IF NOT EXISTS auth_sessions_user_active_idx ON auth_sessions(user_id, expires_at) WHERE revoked_at IS NULL;
      CREATE INDEX IF NOT EXISTS password_reset_tokens_user_expiry_idx ON password_reset_tokens(user_id, expires_at) WHERE consumed_at IS NULL;
      CREATE INDEX IF NOT EXISTS auth_signup_requests_pending_idx ON auth_signup_requests(status, created_at) WHERE status = 'pending_approval';

      CREATE TABLE IF NOT EXISTS departments (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        code TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        head TEXT NOT NULL DEFAULT '',
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS vehicle_types_ref (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        code TEXT NOT NULL UNIQUE,
        label TEXT NOT NULL,
        category TEXT NOT NULL DEFAULT 'medium',
        pms_interval_km INTEGER NOT NULL DEFAULT 5000,
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS maintenance_categories (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        code TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS vendors (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        name TEXT NOT NULL UNIQUE,
        contact_person TEXT NOT NULL DEFAULT '',
        phone TEXT NOT NULL DEFAULT '',
        specialization TEXT NOT NULL DEFAULT '',
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS activity_logs (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_name TEXT NOT NULL,
        user_role TEXT NOT NULL,
        action TEXT NOT NULL,
        module TEXT NOT NULL,
        description TEXT NOT NULL,
        severity TEXT NOT NULL DEFAULT 'info',
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS lov_lists (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        code TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        is_system BOOLEAN NOT NULL DEFAULT FALSE,
        supports_hierarchy BOOLEAN NOT NULL DEFAULT FALSE,
        status TEXT NOT NULL DEFAULT 'active',
        created_at TIMESTAMP NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMP NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS lov_attributes (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        list_id UUID NOT NULL REFERENCES lov_lists(id) ON DELETE CASCADE,
        key TEXT NOT NULL,
        label TEXT NOT NULL,
        type TEXT NOT NULL DEFAULT 'text',
        required BOOLEAN NOT NULL DEFAULT FALSE,
        show_in_grid BOOLEAN NOT NULL DEFAULT TRUE,
        sort_order INTEGER NOT NULL DEFAULT 0,
        options_json TEXT NOT NULL DEFAULT '[]',
        created_at TIMESTAMP NOT NULL DEFAULT NOW(),
        UNIQUE (list_id, key)
      );

      CREATE TABLE IF NOT EXISTS lov_items (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        list_id UUID NOT NULL REFERENCES lov_lists(id) ON DELETE CASCADE,
        parent_id UUID,
        code TEXT NOT NULL,
        label TEXT NOT NULL,
        sort_order INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'active',
        effective_from TIMESTAMP,
        effective_to TIMESTAMP,
        attrs_json TEXT NOT NULL DEFAULT '{}',
        approval_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMP NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
        UNIQUE (list_id, code)
      );
      ALTER TABLE lov_items ADD COLUMN IF NOT EXISTS approval_user_id UUID REFERENCES users(id) ON DELETE SET NULL;
      ALTER TABLE lov_lists ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'manual';
      ALTER TABLE lov_items ADD COLUMN IF NOT EXISTS external_id TEXT;
      ALTER TABLE lov_items ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'manual';
      CREATE UNIQUE INDEX IF NOT EXISTS idx_lov_items_list_external_id
        ON lov_items(list_id, external_id)
        WHERE external_id IS NOT NULL;

      CREATE TABLE IF NOT EXISTS form_definitions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        key TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMP NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS form_versions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        form_definition_id UUID NOT NULL REFERENCES form_definitions(id) ON DELETE CASCADE,
        version INTEGER NOT NULL,
        schema_json TEXT NOT NULL,
        workflow_json TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL DEFAULT 'draft',
        version_name TEXT,
        published_by TEXT,
        published_at TIMESTAMP,
        created_at TIMESTAMP NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
        UNIQUE (form_definition_id, version)
      );
      ALTER TABLE form_versions ADD COLUMN IF NOT EXISTS version_name TEXT;

      CREATE TABLE IF NOT EXISTS form_version_read_access_revisions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        form_version_id UUID NOT NULL REFERENCES form_versions(id),
        revision INTEGER NOT NULL CHECK (revision > 0),
        read_grants_json TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        reason TEXT NOT NULL CHECK (length(trim(reason)) > 0),
        created_at TIMESTAMP NOT NULL DEFAULT NOW(),
        UNIQUE (form_version_id, revision)
      );

      CREATE SEQUENCE IF NOT EXISTS form_submission_number_seq START WITH 1;

      CREATE TABLE IF NOT EXISTS form_submissions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        submission_number TEXT NOT NULL UNIQUE,
        form_version_id UUID NOT NULL REFERENCES form_versions(id),
        status TEXT NOT NULL DEFAULT 'in_review',
        stage TEXT NOT NULL,
        department_head_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
        is_late BOOLEAN NOT NULL DEFAULT FALSE,
        cutoff_reason TEXT,
        data_json TEXT NOT NULL,
        label_snapshots_json TEXT NOT NULL DEFAULT '{}',
        created_by_id TEXT NOT NULL,
        created_by_name TEXT NOT NULL,
        created_by_role TEXT NOT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMP NOT NULL DEFAULT NOW()
      );
      ALTER TABLE form_submissions ADD COLUMN IF NOT EXISTS is_late BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE form_submissions ADD COLUMN IF NOT EXISTS cutoff_reason TEXT;
      ALTER TABLE form_submissions ADD COLUMN IF NOT EXISTS department_head_user_id UUID REFERENCES users(id) ON DELETE SET NULL;

      CREATE TABLE IF NOT EXISTS form_submission_events (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        submission_id UUID NOT NULL REFERENCES form_submissions(id) ON DELETE CASCADE,
        from_stage TEXT,
        to_stage TEXT NOT NULL,
        action TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        actor_name TEXT NOT NULL,
        actor_role TEXT NOT NULL,
        comment TEXT,
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS form_submissions_version_created_idx
        ON form_submissions(form_version_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_form_submissions_lookup
        ON form_submissions(form_version_id, status, created_at DESC);
      CREATE INDEX IF NOT EXISTS form_submission_events_submission_created_idx
        ON form_submission_events(submission_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_form_submission_events_submission
        ON form_submission_events(submission_id, created_at ASC);

      -- Foreign Key & Performance Indexes (TICKET-105)
      CREATE INDEX IF NOT EXISTS idx_pms_records_vehicle ON pms_records(vehicle_id);
      CREATE INDEX IF NOT EXISTS idx_repair_work_orders_vehicle ON repair_work_orders(vehicle_id);
      CREATE INDEX IF NOT EXISTS idx_repair_work_orders_pr ON repair_work_orders(linked_pr_id);
      CREATE INDEX IF NOT EXISTS idx_incident_reports_vehicle ON incident_reports(vehicle_id);
      CREATE INDEX IF NOT EXISTS idx_incident_reports_repair_wo ON incident_reports(repair_work_order_id);
      CREATE INDEX IF NOT EXISTS idx_tsrf_requests_assigned_vehicle ON tsrf_requests(assigned_vehicle_id);
      CREATE INDEX IF NOT EXISTS idx_tsrf_requests_dept_head ON tsrf_requests(department_head_user_id);
      CREATE INDEX IF NOT EXISTS idx_activity_logs_created_at ON activity_logs(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_lov_items_list ON lov_items(list_id);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_lov_items_list_code ON lov_items(list_id, code);

      -- Generic LOV seed is additive; legacy reference tables remain supported.
      INSERT INTO lov_lists (code, name, description, is_system) VALUES
        ('DEPARTMENTS', 'Departments', 'Organizational departments', TRUE),
        ('VEHICLE_TYPES', 'Vehicle Types', 'Fleet vehicle categories and types', TRUE),
        ('MAINTENANCE_CATEGORIES', 'Maintenance', 'Maintenance service categories', TRUE),
        ('VENDORS', 'Vendors', 'Service providers and repair shops', TRUE),
        ('ENTITIES', 'Entities', 'Organization entities for TSRF letterheads', TRUE),
        ('WORKFLOW_STATUSES', 'Workflow Statuses', 'Statuses shown to users across workflow stages', TRUE),
        ('BUDGET_TYPES', 'Budget Types', 'Budget classification types for Project PIN line items', TRUE),
        ('UOM', 'Units of Measure', 'Units of measure for Project PIN budget items', TRUE),
        ('BUDGET_FORMS', 'Budget Forms', 'Form codes linked to Project PIN budget items', TRUE),
        ('GL_ACCOUNTS', 'GL Accounts', 'General Ledger numbers and categories for Project PIN budgets', TRUE),
        ('LINE_ITEMS', 'Line Items', 'Reusable combined line item templates for Project PINs', TRUE)
      ON CONFLICT (code) DO NOTHING;

      INSERT INTO lov_items (list_id, code, label)
      SELECT id, 'GVE', 'GVE' FROM lov_lists WHERE code = 'ENTITIES'
      ON CONFLICT (list_id, code) DO NOTHING;
      INSERT INTO lov_items (list_id, code, label)
      SELECT id, 'GVI', 'GVI' FROM lov_lists WHERE code = 'ENTITIES'
      ON CONFLICT (list_id, code) DO NOTHING;
      INSERT INTO lov_items (list_id, code, label)
      SELECT id, 'HULMA', 'HULMA' FROM lov_lists WHERE code = 'ENTITIES'
      ON CONFLICT (list_id, code) DO NOTHING;

      INSERT INTO lov_attributes (list_id, key, label, type, required, sort_order, options_json)
      SELECT id, 'color', 'Badge Color', 'select', FALSE, 0, '["slate","blue","amber","emerald","violet","green","red","zinc","orange","purple","rose","teal","indigo"]' FROM lov_lists WHERE code = 'WORKFLOW_STATUSES'
      ON CONFLICT (list_id, key) DO NOTHING;

      INSERT INTO lov_items (list_id, code, label, sort_order, attrs_json)
      SELECT id, 'draft', 'Draft', 0, '{"color":"slate"}' FROM lov_lists WHERE code = 'WORKFLOW_STATUSES'
      ON CONFLICT (list_id, code) DO NOTHING;
      INSERT INTO lov_items (list_id, code, label, sort_order, attrs_json)
      SELECT id, 'in_review', 'In Review', 1, '{"color":"blue"}' FROM lov_lists WHERE code = 'WORKFLOW_STATUSES'
      ON CONFLICT (list_id, code) DO NOTHING;
      INSERT INTO lov_items (list_id, code, label, sort_order, attrs_json)
      SELECT id, 'returned', 'Returned', 2, '{"color":"amber"}' FROM lov_lists WHERE code = 'WORKFLOW_STATUSES'
      ON CONFLICT (list_id, code) DO NOTHING;
      INSERT INTO lov_items (list_id, code, label, sort_order, attrs_json)
      SELECT id, 'approved', 'Approved', 3, '{"color":"emerald"}' FROM lov_lists WHERE code = 'WORKFLOW_STATUSES'
      ON CONFLICT (list_id, code) DO NOTHING;
      INSERT INTO lov_items (list_id, code, label, sort_order, attrs_json)
      SELECT id, 'in_progress', 'In Progress', 4, '{"color":"violet"}' FROM lov_lists WHERE code = 'WORKFLOW_STATUSES'
      ON CONFLICT (list_id, code) DO NOTHING;
      INSERT INTO lov_items (list_id, code, label, sort_order, attrs_json)
      SELECT id, 'completed', 'Completed', 5, '{"color":"green"}' FROM lov_lists WHERE code = 'WORKFLOW_STATUSES'
      ON CONFLICT (list_id, code) DO NOTHING;
      INSERT INTO lov_items (list_id, code, label, sort_order, attrs_json)
      SELECT id, 'rejected', 'Rejected', 6, '{"color":"red"}' FROM lov_lists WHERE code = 'WORKFLOW_STATUSES'
      ON CONFLICT (list_id, code) DO NOTHING;
      INSERT INTO lov_items (list_id, code, label, sort_order, attrs_json)
      SELECT id, 'cancelled', 'Cancelled', 7, '{"color":"zinc"}' FROM lov_lists WHERE code = 'WORKFLOW_STATUSES'
      ON CONFLICT (list_id, code) DO NOTHING;

      -- Seed PIN Budget Types
      INSERT INTO lov_items (list_id, code, label, sort_order)
      SELECT id, 'INITIAL_BUDGET', 'Initial Budget', 0 FROM lov_lists WHERE code = 'BUDGET_TYPES'
      ON CONFLICT (list_id, code) DO NOTHING;
      INSERT INTO lov_items (list_id, code, label, sort_order)
      SELECT id, 'BUDGET_ADDITION', 'Budget Addition', 1 FROM lov_lists WHERE code = 'BUDGET_TYPES'
      ON CONFLICT (list_id, code) DO NOTHING;
      INSERT INTO lov_items (list_id, code, label, sort_order)
      SELECT id, 'COST_REALLOCATION', 'Cost Reallocation', 2 FROM lov_lists WHERE code = 'BUDGET_TYPES'
      ON CONFLICT (list_id, code) DO NOTHING;
      INSERT INTO lov_items (list_id, code, label, sort_order)
      SELECT id, 'SCOPE_CHANGE', 'Scope Change', 3 FROM lov_lists WHERE code = 'BUDGET_TYPES'
      ON CONFLICT (list_id, code) DO NOTHING;

      -- Seed Units of Measure
      INSERT INTO lov_items (list_id, code, label, sort_order)
      SELECT id, 'unit', 'unit', 0 FROM lov_lists WHERE code = 'UOM'
      ON CONFLICT (list_id, code) DO NOTHING;
      INSERT INTO lov_items (list_id, code, label, sort_order)
      SELECT id, 'pax', 'pax', 1 FROM lov_lists WHERE code = 'UOM'
      ON CONFLICT (list_id, code) DO NOTHING;
      INSERT INTO lov_items (list_id, code, label, sort_order)
      SELECT id, 'lot', 'lot', 2 FROM lov_lists WHERE code = 'UOM'
      ON CONFLICT (list_id, code) DO NOTHING;
      INSERT INTO lov_items (list_id, code, label, sort_order)
      SELECT id, 'pc', 'pc', 3 FROM lov_lists WHERE code = 'UOM'
      ON CONFLICT (list_id, code) DO NOTHING;
      INSERT INTO lov_items (list_id, code, label, sort_order)
      SELECT id, 'gal', 'gal', 4 FROM lov_lists WHERE code = 'UOM'
      ON CONFLICT (list_id, code) DO NOTHING;
      INSERT INTO lov_items (list_id, code, label, sort_order)
      SELECT id, 'meter', 'meter', 5 FROM lov_lists WHERE code = 'UOM'
      ON CONFLICT (list_id, code) DO NOTHING;
      INSERT INTO lov_items (list_id, code, label, sort_order)
      SELECT id, 'set', 'set', 6 FROM lov_lists WHERE code = 'UOM'
      ON CONFLICT (list_id, code) DO NOTHING;
      INSERT INTO lov_items (list_id, code, label, sort_order)
      SELECT id, 'trip', 'trip', 7 FROM lov_lists WHERE code = 'UOM'
      ON CONFLICT (list_id, code) DO NOTHING;
      INSERT INTO lov_items (list_id, code, label, sort_order)
      SELECT id, 'day', 'day', 8 FROM lov_lists WHERE code = 'UOM'
      ON CONFLICT (list_id, code) DO NOTHING;

      -- Seed Budget Forms
      INSERT INTO lov_items (list_id, code, label, sort_order)
      SELECT id, 'TSRF', 'TSRF', 0 FROM lov_lists WHERE code = 'BUDGET_FORMS'
      ON CONFLICT (list_id, code) DO NOTHING;
      INSERT INTO lov_items (list_id, code, label, sort_order)
      SELECT id, 'MRF', 'MRF', 1 FROM lov_lists WHERE code = 'BUDGET_FORMS'
      ON CONFLICT (list_id, code) DO NOTHING;
      INSERT INTO lov_items (list_id, code, label, sort_order)
      SELECT id, 'RFCA', 'RFCA', 2 FROM lov_lists WHERE code = 'BUDGET_FORMS'
      ON CONFLICT (list_id, code) DO NOTHING;
      INSERT INTO lov_items (list_id, code, label, sort_order)
      SELECT id, 'ADMN', 'ADMN', 3 FROM lov_lists WHERE code = 'BUDGET_FORMS'
      ON CONFLICT (list_id, code) DO NOTHING;
      INSERT INTO lov_items (list_id, code, label, sort_order)
      SELECT id, 'PR/MWF', 'PR/MWF', 4 FROM lov_lists WHERE code = 'BUDGET_FORMS'
      ON CONFLICT (list_id, code) DO NOTHING;
      INSERT INTO lov_items (list_id, code, label, sort_order)
      SELECT id, 'PR', 'PR', 5 FROM lov_lists WHERE code = 'BUDGET_FORMS'
      ON CONFLICT (list_id, code) DO NOTHING;
      INSERT INTO lov_items (list_id, code, label, sort_order)
      SELECT id, 'TAF', 'TAF', 6 FROM lov_lists WHERE code = 'BUDGET_FORMS'
      ON CONFLICT (list_id, code) DO NOTHING;

      -- Seed GL Accounts (code = GL Number, label = GL Category)
      INSERT INTO lov_items (list_id, code, label, sort_order)
      SELECT id, '501010', 'Salaries and Wages', 0 FROM lov_lists WHERE code = 'GL_ACCOUNTS'
      ON CONFLICT (list_id, code) DO NOTHING;
      INSERT INTO lov_items (list_id, code, label, sort_order)
      SELECT id, '502010', 'Utilities', 1 FROM lov_lists WHERE code = 'GL_ACCOUNTS'
      ON CONFLICT (list_id, code) DO NOTHING;
      INSERT INTO lov_items (list_id, code, label, sort_order)
      SELECT id, '503010', 'Miscellaneous', 2 FROM lov_lists WHERE code = 'GL_ACCOUNTS'
      ON CONFLICT (list_id, code) DO NOTHING;
      INSERT INTO lov_items (list_id, code, label, sort_order)
      SELECT id, '504010', 'Rentals', 3 FROM lov_lists WHERE code = 'GL_ACCOUNTS'
      ON CONFLICT (list_id, code) DO NOTHING;
      INSERT INTO lov_items (list_id, code, label, sort_order)
      SELECT id, '505010', 'Supplies & Materials', 4 FROM lov_lists WHERE code = 'GL_ACCOUNTS'
      ON CONFLICT (list_id, code) DO NOTHING;
      INSERT INTO lov_items (list_id, code, label, sort_order)
      SELECT id, '506010', 'Local Warehouses & Other Related Exp', 5 FROM lov_lists WHERE code = 'GL_ACCOUNTS'
      ON CONFLICT (list_id, code) DO NOTHING;
      INSERT INTO lov_items (list_id, code, label, sort_order)
      SELECT id, '507010', 'Meals', 6 FROM lov_lists WHERE code = 'GL_ACCOUNTS'
      ON CONFLICT (list_id, code) DO NOTHING;
      INSERT INTO lov_items (list_id, code, label, sort_order)
      SELECT id, '508010', 'Transportation/Travel/Delivery Expense', 7 FROM lov_lists WHERE code = 'GL_ACCOUNTS'
      ON CONFLICT (list_id, code) DO NOTHING;
      INSERT INTO lov_items (list_id, code, label, sort_order)
      SELECT id, '509010', 'Production Materials', 8 FROM lov_lists WHERE code = 'GL_ACCOUNTS'
      ON CONFLICT (list_id, code) DO NOTHING;
      INSERT INTO lov_items (list_id, code, label, sort_order)
      SELECT id, '510010', 'Subcon Services', 9 FROM lov_lists WHERE code = 'GL_ACCOUNTS'
      ON CONFLICT (list_id, code) DO NOTHING;

      -- Seed Line Items (Reusable combined line item templates for Project PINs)
      INSERT INTO lov_items (list_id, code, label, sort_order, attrs_json)
      SELECT id, 'VEHICLE_COMMUTER_VAN', 'Vehicle - Commuter Van', 0, '{"budget_type":"Initial Budget","uom":"unit","unit_cost":3500,"gl_number":"504010","gl_category":"Rentals","forms":"TSRF","remarks":""}' FROM lov_lists WHERE code = 'LINE_ITEMS'
      ON CONFLICT (list_id, code) DO NOTHING;
      INSERT INTO lov_items (list_id, code, label, sort_order, attrs_json)
      SELECT id, 'FUEL_ALLOWANCE', 'Fuel Allowance', 1, '{"budget_type":"Initial Budget","uom":"lot","unit_cost":2000,"gl_number":"508010","gl_category":"Transportation/Travel/Delivery Expense","forms":"TSRF","remarks":""}' FROM lov_lists WHERE code = 'LINE_ITEMS'
      ON CONFLICT (list_id, code) DO NOTHING;
      INSERT INTO lov_items (list_id, code, label, sort_order, attrs_json)
      SELECT id, 'DRIVER_MEAL_ALLOWANCE', 'Driver Meal Allowance', 2, '{"budget_type":"Initial Budget","uom":"pax","unit_cost":350,"gl_number":"507010","gl_category":"Meals","forms":"RFCA","remarks":""}' FROM lov_lists WHERE code = 'LINE_ITEMS'
      ON CONFLICT (list_id, code) DO NOTHING;

      INSERT INTO lov_attributes (list_id, key, label, type, required, sort_order, options_json)
      SELECT id, 'head', 'Department Head', 'text', FALSE, 0, '[]' FROM lov_lists WHERE code = 'DEPARTMENTS'
      ON CONFLICT (list_id, key) DO NOTHING;
      INSERT INTO lov_attributes (list_id, key, label, type, required, sort_order, options_json)
      SELECT id, 'category', 'Category', 'select', TRUE, 0, '["light","medium","heavy","special"]' FROM lov_lists WHERE code = 'VEHICLE_TYPES'
      ON CONFLICT (list_id, key) DO NOTHING;
      INSERT INTO lov_attributes (list_id, key, label, type, required, sort_order, options_json)
      SELECT id, 'pms_interval_km', 'PMS Interval (km)', 'number', TRUE, 1, '[]' FROM lov_lists WHERE code = 'VEHICLE_TYPES'
      ON CONFLICT (list_id, key) DO NOTHING;
      INSERT INTO lov_attributes (list_id, key, label, type, required, sort_order, options_json)
      SELECT id, 'description', 'Description', 'text', FALSE, 0, '[]' FROM lov_lists WHERE code = 'MAINTENANCE_CATEGORIES'
      ON CONFLICT (list_id, key) DO NOTHING;
      INSERT INTO lov_attributes (list_id, key, label, type, required, sort_order, options_json)
      SELECT id, 'contact_person', 'Contact Person', 'text', FALSE, 0, '[]' FROM lov_lists WHERE code = 'VENDORS'
      ON CONFLICT (list_id, key) DO NOTHING;
      INSERT INTO lov_attributes (list_id, key, label, type, required, sort_order, options_json)
      SELECT id, 'phone', 'Phone', 'text', FALSE, 1, '[]' FROM lov_lists WHERE code = 'VENDORS'
      ON CONFLICT (list_id, key) DO NOTHING;
      INSERT INTO lov_attributes (list_id, key, label, type, required, sort_order, options_json)
      SELECT id, 'specialization', 'Specialization', 'text', FALSE, 2, '[]' FROM lov_lists WHERE code = 'VENDORS'
      ON CONFLICT (list_id, key) DO NOTHING;

      -- Line Items attributes
      INSERT INTO lov_attributes (list_id, key, label, type, required, show_in_grid, sort_order, options_json)
      SELECT id, 'budget_type', 'Budget Type', 'text', FALSE, TRUE, 0, '[]' FROM lov_lists WHERE code = 'LINE_ITEMS'
      ON CONFLICT (list_id, key) DO NOTHING;
      INSERT INTO lov_attributes (list_id, key, label, type, required, show_in_grid, sort_order, options_json)
      SELECT id, 'uom', 'UOM', 'text', FALSE, TRUE, 1, '[]' FROM lov_lists WHERE code = 'LINE_ITEMS'
      ON CONFLICT (list_id, key) DO NOTHING;
      INSERT INTO lov_attributes (list_id, key, label, type, required, show_in_grid, sort_order, options_json)
      SELECT id, 'unit_cost', 'Default Unit Cost', 'number', FALSE, TRUE, 2, '[]' FROM lov_lists WHERE code = 'LINE_ITEMS'
      ON CONFLICT (list_id, key) DO NOTHING;
      INSERT INTO lov_attributes (list_id, key, label, type, required, show_in_grid, sort_order, options_json)
      SELECT id, 'gl_number', 'GL Number', 'text', FALSE, TRUE, 3, '[]' FROM lov_lists WHERE code = 'LINE_ITEMS'
      ON CONFLICT (list_id, key) DO NOTHING;
      INSERT INTO lov_attributes (list_id, key, label, type, required, show_in_grid, sort_order, options_json)
      SELECT id, 'gl_category', 'GL Category', 'text', FALSE, TRUE, 4, '[]' FROM lov_lists WHERE code = 'LINE_ITEMS'
      ON CONFLICT (list_id, key) DO NOTHING;
      INSERT INTO lov_attributes (list_id, key, label, type, required, show_in_grid, sort_order, options_json)
      SELECT id, 'forms', 'FORMS', 'text', FALSE, TRUE, 5, '[]' FROM lov_lists WHERE code = 'LINE_ITEMS'
      ON CONFLICT (list_id, key) DO NOTHING;
      INSERT INTO lov_attributes (list_id, key, label, type, required, show_in_grid, sort_order, options_json)
      SELECT id, 'remarks', 'Remarks', 'text', FALSE, FALSE, 6, '[]' FROM lov_lists WHERE code = 'LINE_ITEMS'
      ON CONFLICT (list_id, key) DO NOTHING;

      -- Seed Default Roles
      INSERT INTO roles (key, label, description, color, is_system) VALUES
        ('superadmin', 'Super Administrator', 'Unrestricted administrative access to all enterprise modules', '#ef4444', TRUE),
        ('fleet_manager', 'Fleet Manager', 'Full control over fleet inventory, PMS scheduling and triage', '#3b82f6', TRUE),
        ('logistics_officer', 'Logistics Officer', 'Manages dispatch, TSRF trip approvals and manifests', '#10b981', TRUE),
        ('maintenance_supervisor', 'Maintenance Supervisor', 'Oversees repair work orders and incident gating compliance', '#f59e0b', TRUE),
        ('procurement_officer', 'Procurement Officer', 'Authorizes PR gating approvals and parts fulfillment', '#8b5cf6', TRUE),
        ('finance_manager', 'Finance Manager', 'Reviews and approves finance transactions', '#10b981', TRUE),
        ('department_requester', 'Department Requester', 'Submits transportation service requests', '#f97316', TRUE),
        ('approver', 'Approver', 'Reviews and approves assigned requests', '#14b8a6', TRUE),
        ('executive_approver', 'Chief Executive (CE)', 'Executive review and approval of TSRF and procurement requests', '#ec4899', TRUE),
        ('auditor', 'Auditor', 'Read-only submission reports and organization audit history', '#0d9488', TRUE),
        ('driver', 'Fleet Driver', 'Views assigned trip manifests and records vehicle odometers', '#64748b', TRUE)
      ON CONFLICT (key) DO NOTHING;

      -- Seed Reference Data: Departments
      INSERT INTO departments (code, name, head, is_active) VALUES
        ('FLEET', 'Fleet Operations', 'Marco Reyes', TRUE),
        ('LOG', 'Logistics & Dispatch', 'Roberto Santos', TRUE),
        ('FIN', 'Finance & Accounting', 'Sandra Cruz', TRUE),
        ('PROC', 'Procurement', 'Jose Lim', TRUE),
        ('HR', 'Human Resources', 'Ana Santos', TRUE),
        ('IT', 'Information Technology', 'Bryan Tan', TRUE),
        ('ADMIN', 'Administration', 'Maria Garcia', TRUE),
        ('OPS', 'Field Operations', 'Carlos Villanueva', TRUE)
      ON CONFLICT (code) DO NOTHING;

      -- Seed Reference Data: Vehicle Types
      INSERT INTO vehicle_types_ref (code, label, category, pms_interval_km, is_active) VALUES
        ('VAN', 'Commuter Van', 'light', 5000, TRUE),
        ('PICKUP', 'Pickup Truck', 'light', 5000, TRUE),
        ('ELF', 'Isuzu Elf (4-Wheeler)', 'medium', 5000, TRUE),
        ('TRUCK6W', '6-Wheeler Truck', 'heavy', 5000, TRUE),
        ('TRUCK10W', '10-Wheeler Truck', 'heavy', 5000, TRUE),
        ('TRAILER', 'Trailer / Articulated', 'heavy', 10000, TRUE),
        ('CRANE', 'Crane / Heavy Equipment', 'special', 250, TRUE),
        ('FORKLIFT', 'Forklift', 'special', 250, TRUE)
      ON CONFLICT (code) DO NOTHING;

      -- Seed Reference Data: Maintenance Categories
      INSERT INTO maintenance_categories (code, name, description, is_active) VALUES
        ('PMS', 'Preventive Maintenance Service', 'Scheduled 5,000 KM oil change, filter replacement', TRUE),
        ('BRAKE', 'Brake System Repair', 'Brake pad/disc replacement, hydraulic system', TRUE),
        ('ENGINE', 'Engine Overhaul', 'Major engine repair and component replacement', TRUE),
        ('TIRES', 'Tire Replacement', 'Tire replacement and rotation service', TRUE),
        ('ELECTRIC', 'Electrical System', 'Battery, alternator, wiring, lights repair', TRUE),
        ('BODY', 'Body & Collision Repair', 'Dent removal, painting, structural repair', TRUE),
        ('AIRCON', 'Air Conditioning', 'A/C compressor, refrigerant, blower repair', TRUE)
      ON CONFLICT (code) DO NOTHING;

      -- Seed Reference Data: Vendors
      INSERT INTO vendors (name, contact_person, phone, specialization, is_active) VALUES
        ('Pro Auto Service Center', 'Arturo Dela Vega', '09171234567', 'General PMS & Engine', TRUE),
        ('Speedy Brake & Tire Shop', 'Leo Maravilla', '09281234567', 'Brakes & Tires', TRUE),
        ('Hulma In-House Workshop', 'Fleet Team', 'Internal', 'All categories', TRUE)
      ON CONFLICT (name) DO NOTHING;

      -- Backfill LOV items after legacy catalogs are seeded, including on the first startup.
      INSERT INTO lov_items (list_id, code, label, status, attrs_json)
      SELECT l.id, d.code, d.name, CASE WHEN d.is_active THEN 'active' ELSE 'inactive' END,
        json_build_object('head', d.head)::text
      FROM departments d CROSS JOIN lov_lists l WHERE l.code = 'DEPARTMENTS'
      ON CONFLICT (list_id, code) DO NOTHING;
      INSERT INTO lov_items (list_id, code, label, status, attrs_json)
      SELECT l.id, v.code, v.label, CASE WHEN v.is_active THEN 'active' ELSE 'inactive' END,
        json_build_object('category', v.category, 'pms_interval_km', v.pms_interval_km)::text
      FROM vehicle_types_ref v CROSS JOIN lov_lists l WHERE l.code = 'VEHICLE_TYPES'
      ON CONFLICT (list_id, code) DO NOTHING;
      INSERT INTO lov_items (list_id, code, label, status, attrs_json)
      SELECT l.id, c.code, c.name, CASE WHEN c.is_active THEN 'active' ELSE 'inactive' END,
        json_build_object('description', c.description)::text
      FROM maintenance_categories c CROSS JOIN lov_lists l WHERE l.code = 'MAINTENANCE_CATEGORIES'
      ON CONFLICT (list_id, code) DO NOTHING;
      INSERT INTO lov_items (list_id, code, label, status, attrs_json)
      SELECT l.id, upper(regexp_replace(v.name, '[^A-Za-z0-9]+', '_', 'g')), v.name,
        CASE WHEN v.is_active THEN 'active' ELSE 'inactive' END,
        json_build_object('contact_person', v.contact_person, 'phone', v.phone, 'specialization', v.specialization)::text
      FROM vendors v CROSS JOIN lov_lists l WHERE l.code = 'VENDORS'
      ON CONFLICT (list_id, code) DO NOTHING;

      -- Seed Default Users
      INSERT INTO users (name, email, role, department, status) VALUES
        ('Super Administrator', 'superadmin@hulma.com', 'superadmin', 'Administration', 'active'),
        ('Marco Reyes', 'fleet.manager@hulma.com', 'fleet_manager', 'Fleet Operations', 'active'),
        ('Roberto Santos', 'logistics@hulma.com', 'logistics_officer', 'Logistics & Dispatch', 'active'),
        ('Juan Dela Cruz', 'driver1@hulma.com', 'driver', 'Fleet Operations', 'active')
      ON CONFLICT (email) DO NOTHING;

      -- System Themes (Organization-wide appearance settings)
      CREATE TABLE IF NOT EXISTS system_themes (
        id TEXT PRIMARY KEY DEFAULT 'default',
        preset_name TEXT,
        dark_vars_json TEXT NOT NULL,
        light_vars_json TEXT NOT NULL,
        updated_by TEXT,
        updated_at TIMESTAMP NOT NULL DEFAULT NOW()
      );

      -- Seed Default Organization Theme
      INSERT INTO system_themes (id, preset_name, dark_vars_json, light_vars_json, updated_by)
      VALUES (
        'default',
        'Ocean Blue (Default)',
        '{"background":{"h":222,"s":28,"l":8},"foreground":{"h":210,"s":40,"l":96},"card":{"h":222,"s":24,"l":11},"cardForeground":{"h":210,"s":40,"l":96},"primary":{"h":217,"s":91,"l":60},"primaryForeground":{"h":222,"s":47,"l":11},"secondary":{"h":217,"s":33,"l":17},"muted":{"h":217,"s":28,"l":16},"mutedForeground":{"h":215,"s":20,"l":55},"border":{"h":217,"s":24,"l":20},"accent":{"h":217,"s":28,"l":16},"radius":8,"fontSans":"Inter"}',
        '{"background":{"h":220,"s":20,"l":97},"foreground":{"h":222,"s":47,"l":11},"card":{"h":0,"s":0,"l":100},"cardForeground":{"h":222,"s":47,"l":11},"primary":{"h":221,"s":83,"l":53},"primaryForeground":{"h":210,"s":40,"l":98},"secondary":{"h":215,"s":28,"l":93},"muted":{"h":215,"s":25,"l":93},"mutedForeground":{"h":215,"s":20,"l":46},"border":{"h":216,"s":20,"l":88},"accent":{"h":215,"s":25,"l":93},"radius":8,"fontSans":"Inter"}',
        'System'
      )
      ON CONFLICT (id) DO NOTHING;

      -- Project PINs & Budget Line Items (BOQ)
      CREATE TABLE IF NOT EXISTS project_pins (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        pin_number TEXT NOT NULL UNIQUE,
        project_name TEXT NOT NULL,
        po_number TEXT NOT NULL DEFAULT '',
        project_duration TEXT NOT NULL DEFAULT '',
        total_budget NUMERIC(14, 2) NOT NULL DEFAULT 0.00,
        status TEXT NOT NULL DEFAULT 'active',
        created_at TIMESTAMP NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMP NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS pin_budget_items (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        pin_id UUID NOT NULL REFERENCES project_pins(id) ON DELETE CASCADE,
        budget_id TEXT NOT NULL,
        budget_type TEXT NOT NULL,
        description TEXT NOT NULL,
        quantity NUMERIC(12, 2) NOT NULL DEFAULT 1.00,
        uom TEXT NOT NULL DEFAULT '',
        no_of_days NUMERIC(10, 2) NOT NULL DEFAULT 1.00,
        unit_cost NUMERIC(14, 2) NOT NULL DEFAULT 0.00,
        total_cost NUMERIC(14, 2) NOT NULL DEFAULT 0.00,
        remarks TEXT NOT NULL DEFAULT '',
        gl_number TEXT NOT NULL DEFAULT '',
        gl_category TEXT NOT NULL DEFAULT '',
        forms TEXT NOT NULL DEFAULT '',
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMP NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMP NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS pin_budget_charges (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        submission_id UUID NOT NULL REFERENCES form_submissions(id) ON DELETE CASCADE,
        field_key TEXT NOT NULL,
        pin_id UUID NOT NULL REFERENCES project_pins(id) ON DELETE CASCADE,
        pin_budget_item_id UUID NOT NULL REFERENCES pin_budget_items(id) ON DELETE CASCADE,
        amount NUMERIC(15, 2) NOT NULL DEFAULT 0.00,
        charge_state TEXT NOT NULL DEFAULT 'pending',
        over_budget_policy TEXT NOT NULL DEFAULT 'warn',
        created_at TIMESTAMP NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
        UNIQUE (submission_id, field_key)
      );
    `);

    const indexes = [
      "CREATE INDEX CONCURRENTLY IF NOT EXISTS auth_identities_user_id_idx ON auth_identities(user_id)",
      "CREATE INDEX CONCURRENTLY IF NOT EXISTS auth_sessions_user_expiry_idx ON auth_sessions(user_id, expires_at)",
      "CREATE INDEX CONCURRENTLY IF NOT EXISTS auth_sessions_expiry_retention_idx ON auth_sessions(expires_at)",
      "CREATE INDEX CONCURRENTLY IF NOT EXISTS auth_sessions_revoked_retention_idx ON auth_sessions(revoked_at)",
      "CREATE INDEX CONCURRENTLY IF NOT EXISTS password_reset_tokens_expiry_retention_idx ON password_reset_tokens(expires_at)",
      "CREATE INDEX CONCURRENTLY IF NOT EXISTS password_reset_tokens_consumed_retention_idx ON password_reset_tokens(consumed_at)",
      "CREATE INDEX CONCURRENTLY IF NOT EXISTS auth_signup_requests_verification_retention_idx ON auth_signup_requests(status, verification_expires_at)",
      "CREATE INDEX CONCURRENTLY IF NOT EXISTS activity_logs_created_id_idx ON activity_logs(created_at, id)",
      "CREATE INDEX CONCURRENTLY IF NOT EXISTS activity_logs_module_created_idx ON activity_logs(module, created_at, id)",
      "CREATE INDEX CONCURRENTLY IF NOT EXISTS activity_logs_severity_created_idx ON activity_logs(severity, created_at, id)",
      "CREATE INDEX CONCURRENTLY IF NOT EXISTS form_versions_definition_version_idx ON form_versions(form_definition_id, version)",
      "CREATE INDEX CONCURRENTLY IF NOT EXISTS purchase_requisitions_created_idx ON purchase_requisitions(created_at, id)",
      "CREATE INDEX CONCURRENTLY IF NOT EXISTS pms_records_vehicle_created_idx ON pms_records(vehicle_id, created_at, id)",
      "CREATE INDEX CONCURRENTLY IF NOT EXISTS pms_records_created_idx ON pms_records(created_at, id)",
      "CREATE INDEX CONCURRENTLY IF NOT EXISTS pms_records_completed_at_idx ON pms_records(completed_at)",
      "CREATE INDEX CONCURRENTLY IF NOT EXISTS repair_work_orders_vehicle_created_idx ON repair_work_orders(vehicle_id, created_at, id)",
      "CREATE INDEX CONCURRENTLY IF NOT EXISTS repair_work_orders_created_idx ON repair_work_orders(created_at, id)",
      "CREATE INDEX CONCURRENTLY IF NOT EXISTS repair_work_orders_procurement_created_idx ON repair_work_orders(procurement_fulfillment_status, created_at, id)",
      "CREATE INDEX CONCURRENTLY IF NOT EXISTS tsrf_requests_created_idx ON tsrf_requests(created_at, id)",
      "CREATE INDEX CONCURRENTLY IF NOT EXISTS tsrf_requests_assigned_created_idx ON tsrf_requests(assigned_vehicle_id, created_at DESC, id DESC)",
      "CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS pin_budget_items_pin_budget_id_uq ON pin_budget_items(pin_id, budget_id)",
      "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_pin_budget_items_pin_id ON pin_budget_items(pin_id)",
      "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_pin_budget_items_pin_forms ON pin_budget_items(pin_id, forms)",
      "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_project_pins_status ON project_pins(status)",
      "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_project_pins_created_at ON project_pins(created_at)",
      "CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS pin_budget_charges_submission_field_uq ON pin_budget_charges(submission_id, field_key)",
      "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_pin_budget_charges_pin_state ON pin_budget_charges(pin_id, charge_state)",
      "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_pin_budget_charges_item_state ON pin_budget_charges(pin_budget_item_id, charge_state)",
    ];
    for (const statement of indexes) {
      await dbClient.query(statement);
    }

    logger.info("[Database] All tables initialized successfully.");
  } catch (err: unknown) {
    const error = err as Error;
    logger.error({ error: error.message }, "[Database] Migration failed");
    throw error;
  } finally {
    if (migrationLockAcquired) {
      await dbClient
        .query("SELECT pg_advisory_unlock(hashtext($1))", [migrationLockKey])
        .catch(() => {});
    }
    await dbClient.end().catch(() => {});
  }
}

if (process.argv[1]?.includes("migrate")) {
  ensureDatabaseAndTables()
    .then(() => {
      logger.info("Migration complete.");
      process.exit(0);
    })
    .catch((err) => {
      logger.error(err);
      process.exit(1);
    });
}
