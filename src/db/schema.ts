import {
  pgTable,
  text,
  integer,
  numeric,
  timestamp,
  boolean,
  uuid,
  index,
  primaryKey,
  uniqueIndex,
} from "drizzle-orm/pg-core";

// ----------------------------------------------------
// Vehicles Registry (Module B)
// ----------------------------------------------------
export const vehicles = pgTable("vehicles", {
  id: uuid("id").defaultRandom().primaryKey(),
  plateNumber: text("plate_number").notNull().unique(),
  model: text("model").notNull().default("Standard Fleet Unit"),
  vehicleType: text("vehicle_type", {
    enum: [
      "commuter_van",
      "truck_4w",
      "truck_6w",
      "truck_10w",
      "container_unit",
      "3pl_provider",
    ],
  })
    .notNull()
    .default("commuter_van"),
  assignedDriver: text("assigned_driver"),
  currentKm: integer("current_km").notNull().default(0),
  lastPmsKm: integer("last_pms_km").notNull().default(0),
  pmsIntervalKm: integer("pms_interval_km").notNull().default(5000),
  status: text("status", {
    enum: ["active", "pms_due", "in_maintenance", "decommissioned"],
  })
    .notNull()
    .default("active"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

// ----------------------------------------------------
// Purchase Requisitions (Module C - PR Gatekeeper)
// ----------------------------------------------------
export const purchaseRequisitions = pgTable(
  "purchase_requisitions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    prNumber: text("pr_number").notNull().unique(),
    department: text("department").notNull(),
    amount: integer("amount").notNull().default(0),
    status: text("status", {
      enum: ["draft", "pending", "approved", "rejected"],
    })
      .notNull()
      .default("draft"),
    purpose: text("purpose").notNull(),
    approvedBy: text("approved_by"),
    approvedAt: timestamp("approved_at"),
    procurementNotes: text("procurement_notes"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    index("purchase_requisitions_created_idx").on(
      table.createdAt,
      table.id,
    ),
  ],
);

// ----------------------------------------------------
// Document number counters (PR / WO / TSRF numbering per year)
// ----------------------------------------------------
export const documentCounters = pgTable(
  "document_counters",
  {
    prefix: text("prefix").notNull(),
    year: integer("year").notNull(),
    lastValue: integer("last_value").notNull(),
  },
  (table) => [primaryKey({ columns: [table.prefix, table.year] })],
);

// ----------------------------------------------------
// PMS Records (Module B - 5,000 KM Tracking)
// ----------------------------------------------------
export const pmsRecords = pgTable(
  "pms_records",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    vehicleId: uuid("vehicle_id")
      .notNull()
      .references(() => vehicles.id),
    pmsKm: integer("pms_km").notNull(),
    status: text("status", {
      enum: ["scheduled", "in_progress", "completed", "skipped"],
    })
      .notNull()
      .default("scheduled"),
    notes: text("notes"),
    completedAt: timestamp("completed_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    index("idx_pms_records_vehicle").on(table.vehicleId),
    index("pms_records_vehicle_created_idx").on(
      table.vehicleId,
      table.createdAt,
      table.id,
    ),
    index("pms_records_created_idx").on(table.createdAt, table.id),
    index("pms_records_completed_at_idx").on(table.completedAt),
  ],
);

// ----------------------------------------------------
// Repair Work Orders (Module B & C)
// ----------------------------------------------------
export const repairWorkOrders = pgTable(
  "repair_work_orders",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workOrderNumber: text("work_order_number").notNull().unique(),
    vehicleId: uuid("vehicle_id")
      .notNull()
      .references(() => vehicles.id),
    description: text("description").notNull(),
    status: text("status", {
      enum: ["pending", "approved", "in_progress", "completed", "rejected"],
    })
      .notNull()
      .default("pending"),
    linkedPrId: uuid("linked_pr_id").references(() => purchaseRequisitions.id),
    hasPmsCompliance: boolean("has_pms_compliance").notNull().default(false),
    incidentReportFiled: boolean("incident_report_filed")
      .notNull()
      .default(false),
    procurementFulfillmentStatus: text("procurement_fulfillment_status", {
      enum: [
        "pending_pr_approval",
        "pr_approved",
        "in_maintenance",
        "work_completed",
        "vehicle_operational",
      ],
    })
      .notNull()
      .default("pending_pr_approval"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    index("idx_repair_work_orders_vehicle").on(table.vehicleId),
    index("idx_repair_work_orders_pr").on(table.linkedPrId),
    index("repair_work_orders_vehicle_created_idx").on(
      table.vehicleId,
      table.createdAt,
      table.id,
    ),
    index("repair_work_orders_created_idx").on(table.createdAt, table.id),
    index("repair_work_orders_procurement_created_idx").on(
      table.procurementFulfillmentStatus,
      table.createdAt,
      table.id,
    ),
  ],
);

// ----------------------------------------------------
// Incident Reports (Module B - Skipped PMS Mandatory Gate)
// ----------------------------------------------------
export const incidentReports = pgTable(
  "incident_reports",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    vehicleId: uuid("vehicle_id")
      .notNull()
      .references(() => vehicles.id),
    repairWorkOrderId: uuid("repair_work_order_id").references(
      () => repairWorkOrders.id,
    ),
    reportedBy: text("reported_by").notNull(),
    incidentDate: timestamp("incident_date").notNull(),
    reason: text("reason").notNull(),
    damagesDescription: text("damages_description").notNull(),
    preventativeAction: text("preventative_action"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    index("idx_incident_reports_vehicle").on(table.vehicleId),
    index("idx_incident_reports_repair_wo").on(table.repairWorkOrderId),
  ],
);

// ----------------------------------------------------
// Transportation Service Requests - TSRF (Module A)
// ----------------------------------------------------
export const tsrfRequests = pgTable(
  "tsrf_requests",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    requestNumber: text("request_number").notNull().unique(),
    department: text("department").notNull(),
    departmentCode: text("department_code"),
    departmentHeadUserId: uuid("department_head_user_id").references(
      () => users.id,
      { onDelete: "set null" },
    ),
    projectName: text("project_name").notNull(),
    origin: text("origin").notNull(),
    destination: text("destination").notNull(),
    // Multi-stop routing & Google Maps addresses stored as JSON array string
    stopsJson: text("stops_json").notNull().default("[]"),
    // Driver & Passenger Manifests stored as JSON array string
    passengersJson: text("passengers_json").notNull().default("[]"),
    // Cargo & equipment control stored as JSON array string
    cargoJson: text("cargo_json").notNull().default("[]"),
    vehicleType: text("vehicle_type").notNull().default("commuter_van"),
    assignedVehicleId: uuid("assigned_vehicle_id").references(() => vehicles.id),
    assignedDriver: text("assigned_driver"),
    departureDate: timestamp("departure_date").notNull(),
    callTime: text("call_time").notNull(),
    startingKm: integer("starting_km"),
    endingKm: integer("ending_km"),
    isFlaggedAfterCutoff: boolean("is_flagged_after_cutoff")
      .notNull()
      .default(false),
    cutoffReason: text("cutoff_reason"),
    approvalStatus: text("approval_status", {
      enum: [
        "pending",
        "dept_approved",
        "logistics_approved",
        "finance_approved",
        "rejected",
      ],
    })
      .notNull()
      .default("pending"),
    linkedPrId: uuid("linked_pr_id").references(() => purchaseRequisitions.id),
    tripStatus: text("trip_status", {
      enum: [
        "requested",
        "approved",
        "dispatched",
        "in_transit",
        "completed",
        "cancelled",
      ],
    })
      .notNull()
      .default("requested"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    index("idx_tsrf_requests_assigned_vehicle").on(table.assignedVehicleId),
    index("idx_tsrf_requests_dept_head").on(table.departmentHeadUserId),
    index("tsrf_requests_created_idx").on(table.createdAt, table.id),
    index("tsrf_requests_assigned_created_idx").on(
      table.assignedVehicleId,
      table.createdAt.desc(),
      table.id.desc(),
    ),
  ],
);

// ----------------------------------------------------
// Roles & Permissions (Dynamic RBAC)
// ----------------------------------------------------
export const roles = pgTable("roles", {
  id: uuid("id").defaultRandom().primaryKey(),
  key: text("key").notNull().unique(),
  label: text("label").notNull(),
  description: text("description").notNull().default(""),
  color: text("color").notNull().default("#6366f1"),
  isSystem: boolean("is_system").notNull().default(false),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const permissions = pgTable("permissions", {
  id: uuid("id").defaultRandom().primaryKey(),
  key: text("key").notNull().unique(),
  label: text("label").notNull(),
  description: text("description").notNull().default(""),
  moduleGroup: text("module_group").notNull().default("general"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const roleLoginRedirects = pgTable("role_login_redirects", {
  roleKey: text("role_key").primaryKey(),
  landingPage: text("landing_page").notNull(),
  updatedById: text("updated_by_id").notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const rolePermissions = pgTable("role_permissions", {
  id: uuid("id").defaultRandom().primaryKey(),
  roleId: uuid("role_id")
    .notNull()
    .references(() => roles.id, { onDelete: "cascade" }),
  permissionKey: text("permission_key").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

// ----------------------------------------------------
// Users Management
// ----------------------------------------------------
export const users = pgTable("users", {
  id: uuid("id").defaultRandom().primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  role: text("role").notNull().default("driver"),
  department: text("department").notNull().default("Fleet Operations"),
  departmentCode: text("department_code"),
  status: text("status", { enum: ["active", "inactive", "suspended"] })
    .notNull()
    .default("active"),
  lastActive: timestamp("last_active"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const authIdentities = pgTable(
  "auth_identities",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    provider: text("provider", { enum: ["entra", "local"] }).notNull(),
    issuer: text("issuer").notNull().default(""),
    subject: text("subject").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    lastUsedAt: timestamp("last_used_at"),
  },
  (table) => [
    uniqueIndex("auth_identities_provider_issuer_subject_uq").on(
      table.provider,
      table.issuer,
      table.subject,
    ),
    index("auth_identities_user_id_idx").on(table.userId),
  ],
);

export const localCredentials = pgTable("local_credentials", {
  userId: uuid("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  passwordHash: text("password_hash").notNull(),
  passwordChangedAt: timestamp("password_changed_at").defaultNow().notNull(),
  resetRequired: boolean("reset_required").notNull().default(false),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const authSessions = pgTable(
  "auth_sessions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull().unique(),
    csrfTokenHash: text("csrf_token_hash").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    lastUsedAt: timestamp("last_used_at").defaultNow().notNull(),
    expiresAt: timestamp("expires_at").notNull(),
    revokedAt: timestamp("revoked_at"),
  },
  (table) => [
    index("auth_sessions_user_expiry_idx").on(table.userId, table.expiresAt),
    index("auth_sessions_expiry_retention_idx").on(table.expiresAt),
    index("auth_sessions_revoked_retention_idx").on(table.revokedAt),
  ],
);

export const passwordResetTokens = pgTable(
  "password_reset_tokens",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull().unique(),
    expiresAt: timestamp("expires_at").notNull(),
    consumedAt: timestamp("consumed_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    index("password_reset_tokens_expiry_retention_idx").on(table.expiresAt),
    index("password_reset_tokens_consumed_retention_idx").on(
      table.consumedAt,
    ),
  ],
);

export const authSignupRequests = pgTable(
  "auth_signup_requests",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    name: text("name").notNull(),
    email: text("email").notNull().unique(),
    department: text("department").notNull(),
    departmentCode: text("department_code").notNull().default(""),
    requestedRole: text("requested_role"),
    passwordHash: text("password_hash"),
    verificationTokenHash: text("verification_token_hash"),
    verificationExpiresAt: timestamp("verification_expires_at").notNull(),
    emailVerifiedAt: timestamp("email_verified_at"),
    status: text("status", {
      enum: [
        "pending_verification",
        "pending_approval",
        "approved",
        "rejected",
      ],
    })
      .notNull()
      .default("pending_verification"),
    assignedRole: text("assigned_role"),
    linkedUserId: uuid("linked_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    reviewedAt: timestamp("reviewed_at"),
    reviewedById: uuid("reviewed_by_id").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [
    index("auth_signup_requests_verification_retention_idx").on(
      table.status,
      table.verificationExpiresAt,
    ),
  ],
);

// ----------------------------------------------------
// Maintenance Reference Data Tables (Dropdowns & Lookups)
// ----------------------------------------------------
export const departments = pgTable("departments", {
  id: uuid("id").defaultRandom().primaryKey(),
  code: text("code").notNull().unique(),
  name: text("name").notNull(),
  head: text("head").notNull().default(""),
  isActive: boolean("is_active").notNull().default(true),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const vehicleTypes = pgTable("vehicle_types_ref", {
  id: uuid("id").defaultRandom().primaryKey(),
  code: text("code").notNull().unique(),
  label: text("label").notNull(),
  category: text("category").notNull().default("medium"),
  pmsIntervalKm: integer("pms_interval_km").notNull().default(5000),
  isActive: boolean("is_active").notNull().default(true),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const maintenanceCategories = pgTable("maintenance_categories", {
  id: uuid("id").defaultRandom().primaryKey(),
  code: text("code").notNull().unique(),
  name: text("name").notNull(),
  description: text("description").notNull().default(""),
  isActive: boolean("is_active").notNull().default(true),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const vendors = pgTable("vendors", {
  id: uuid("id").defaultRandom().primaryKey(),
  name: text("name").notNull().unique(),
  contactPerson: text("contact_person").notNull().default(""),
  phone: text("phone").notNull().default(""),
  specialization: text("specialization").notNull().default(""),
  isActive: boolean("is_active").notNull().default(true),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

// ----------------------------------------------------
// Activity & Maintenance Audit Log
// ----------------------------------------------------
export const activityLogs = pgTable(
  "activity_logs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userName: text("user_name").notNull(),
    userRole: text("user_role").notNull(),
    action: text("action").notNull(),
    module: text("module").notNull(),
    description: text("description").notNull(),
    severity: text("severity", {
      enum: ["info", "warning", "critical", "success"],
    })
      .notNull()
      .default("info"),
    metadataJson: text("metadata_json").notNull().default("{}"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    index("idx_activity_logs_created_at").on(table.createdAt),
    index("activity_logs_created_id_idx").on(table.createdAt, table.id),
    index("activity_logs_module_created_idx").on(
      table.module,
      table.createdAt,
      table.id,
    ),
    index("activity_logs_severity_created_idx").on(
      table.severity,
      table.createdAt,
      table.id,
    ),
  ],
);

// ----------------------------------------------------
// LOV Engine — Generic List-of-Values
// ----------------------------------------------------
export const lovLists = pgTable("lov_lists", {
  id: uuid("id").defaultRandom().primaryKey(),
  code: text("code").notNull().unique(),
  name: text("name").notNull(),
  description: text("description").notNull().default(""),
  isSystem: boolean("is_system").notNull().default(false),
  supportsHierarchy: boolean("supports_hierarchy").notNull().default(false),
  status: text("status", { enum: ["active", "archived"] })
    .notNull()
    .default("active"),
  source: text("source").notNull().default("manual"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const lovAttributes = pgTable("lov_attributes", {
  id: uuid("id").defaultRandom().primaryKey(),
  listId: uuid("list_id")
    .notNull()
    .references(() => lovLists.id, { onDelete: "cascade" }),
  key: text("key").notNull(),
  label: text("label").notNull(),
  type: text("type", { enum: ["text", "number", "boolean", "select"] })
    .notNull()
    .default("text"),
  required: boolean("required").notNull().default(false),
  showInGrid: boolean("show_in_grid").notNull().default(true),
  sortOrder: integer("sort_order").notNull().default(0),
  optionsJson: text("options_json").notNull().default("[]"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const lovItems = pgTable(
  "lov_items",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    listId: uuid("list_id")
      .notNull()
      .references(() => lovLists.id, { onDelete: "cascade" }),
    parentId: uuid("parent_id"),
    code: text("code").notNull(),
    label: text("label").notNull(),
    sortOrder: integer("sort_order").notNull().default(0),
    status: text("status", { enum: ["active", "inactive"] })
      .notNull()
      .default("active"),
    effectiveFrom: timestamp("effective_from"),
    effectiveTo: timestamp("effective_to"),
    attrsJson: text("attrs_json").notNull().default("{}"),
    approvalUserId: uuid("approval_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    externalId: text("external_id"),
    source: text("source").notNull().default("manual"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("lov_items_list_id_code_uq").on(table.listId, table.code),
    index("idx_lov_items_list_id").on(table.listId),
  ],
);

// ----------------------------------------------------
// Dynamic Form Definitions and Versions
// ----------------------------------------------------
export const formDefinitions = pgTable("form_definitions", {
  id: uuid("id").defaultRandom().primaryKey(),
  key: text("key").notNull().unique(),
  name: text("name").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const formVersions = pgTable("form_versions", {
  id: uuid("id").defaultRandom().primaryKey(),
  formDefinitionId: uuid("form_definition_id")
    .notNull()
    .references(() => formDefinitions.id, { onDelete: "cascade" }),
  version: integer("version").notNull(),
  versionName: text("version_name"),
  schemaJson: text("schema_json").notNull(),
  workflowJson: text("workflow_json").notNull().default("{}"),
  status: text("status", { enum: ["draft", "published", "archived"] })
    .notNull()
    .default("draft"),
  publishedBy: text("published_by"),
  publishedAt: timestamp("published_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => [
  index("form_versions_definition_version_idx").on(
    table.formDefinitionId,
    table.version,
  ),
]);

export const formVersionReadAccessRevisions = pgTable(
  "form_version_read_access_revisions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    formVersionId: uuid("form_version_id")
      .notNull()
      .references(() => formVersions.id),
    revision: integer("revision").notNull(),
    readGrantsJson: text("read_grants_json").notNull(),
    actorId: text("actor_id").notNull(),
    reason: text("reason").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => ({
    versionRevision: uniqueIndex("form_version_read_access_revision_idx").on(
      table.formVersionId,
      table.revision,
    ),
  }),
);

export const formSubmissions = pgTable(
  "form_submissions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    submissionNumber: text("submission_number").notNull().unique(),
    formVersionId: uuid("form_version_id")
      .notNull()
      .references(() => formVersions.id),
    status: text("status")
      .notNull()
      .default("in_review"),
    stage: text("stage").notNull(),
    departmentHeadUserId: uuid("department_head_user_id").references(
      () => users.id,
      { onDelete: "set null" },
    ),
    isLate: boolean("is_late").notNull().default(false),
    cutoffReason: text("cutoff_reason"),
    dataJson: text("data_json").notNull(),
    labelSnapshotsJson: text("label_snapshots_json").notNull().default("{}"),
    createdById: text("created_by_id").notNull(),
    createdByName: text("created_by_name").notNull(),
    createdByRole: text("created_by_role").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [
    index("idx_form_submissions_lookup").on(
      table.formVersionId,
      table.status,
      table.createdAt,
    ),
  ],
);

export const formSubmissionEvents = pgTable(
  "form_submission_events",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    submissionId: uuid("submission_id")
      .notNull()
      .references(() => formSubmissions.id, { onDelete: "cascade" }),
    fromStage: text("from_stage"),
    toStage: text("to_stage").notNull(),
    action: text("action").notNull(),
    actorId: text("actor_id").notNull(),
    actorName: text("actor_name").notNull(),
    actorRole: text("actor_role").notNull(),
    comment: text("comment"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    index("idx_form_submission_events_submission").on(
      table.submissionId,
      table.createdAt,
    ),
  ],
);

// ----------------------------------------------------
// System Themes (Organization-wide appearance settings)
// ----------------------------------------------------
export const systemThemes = pgTable("system_themes", {
  id: text("id").primaryKey().default("default"),
  presetName: text("preset_name"),
  darkVarsJson: text("dark_vars_json").notNull(),
  lightVarsJson: text("light_vars_json").notNull(),
  updatedBy: text("updated_by"),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

// ----------------------------------------------------
// Project PINs & Budget Line Items (BOQ - Reference Data Hub)
// ----------------------------------------------------
export const projectPins = pgTable(
  "project_pins",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    pinNumber: text("pin_number").notNull().unique(),
    projectName: text("project_name").notNull(),
    poNumber: text("po_number").notNull().default(""),
    projectDuration: text("project_duration").notNull().default(""),
    totalBudget: numeric("total_budget", { precision: 14, scale: 2 })
      .notNull()
      .default("0.00"),
    status: text("status", { enum: ["active", "inactive"] })
      .notNull()
      .default("active"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [
    index("idx_project_pins_status").on(table.status),
    index("idx_project_pins_created_at").on(table.createdAt),
  ],
);

export const pinBudgetItems = pgTable(
  "pin_budget_items",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    pinId: uuid("pin_id")
      .notNull()
      .references(() => projectPins.id, { onDelete: "cascade" }),
    budgetId: text("budget_id").notNull(),
    budgetType: text("budget_type").notNull(),
    description: text("description").notNull(),
    quantity: numeric("quantity", { precision: 12, scale: 2 })
      .notNull()
      .default("1.00"),
    uom: text("uom").notNull().default(""),
    noOfDays: numeric("no_of_days", { precision: 10, scale: 2 })
      .notNull()
      .default("1.00"),
    unitCost: numeric("unit_cost", { precision: 14, scale: 2 })
      .notNull()
      .default("0.00"),
    totalCost: numeric("total_cost", { precision: 14, scale: 2 })
      .notNull()
      .default("0.00"),
    remarks: text("remarks").notNull().default(""),
    glNumber: text("gl_number").notNull().default(""),
    glCategory: text("gl_category").notNull().default(""),
    forms: text("forms").notNull().default(""),
    sortOrder: integer("sort_order").notNull().default(0),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("pin_budget_items_pin_budget_id_uq").on(
      table.pinId,
      table.budgetId,
    ),
    index("idx_pin_budget_items_pin_id").on(table.pinId),
    index("idx_pin_budget_items_pin_forms").on(table.pinId, table.forms),
  ],
);

export const pinBudgetCharges = pgTable(
  "pin_budget_charges",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    submissionId: uuid("submission_id")
      .notNull()
      .references(() => formSubmissions.id, { onDelete: "cascade" }),
    fieldKey: text("field_key").notNull(),
    pinId: uuid("pin_id")
      .notNull()
      .references(() => projectPins.id, { onDelete: "cascade" }),
    pinBudgetItemId: uuid("pin_budget_item_id")
      .notNull()
      .references(() => pinBudgetItems.id, { onDelete: "cascade" }),
    amount: numeric("amount", { precision: 15, scale: 2 })
      .notNull()
      .default("0.00"),
    chargeState: text("charge_state", {
      enum: ["pending", "deducted", "released"],
    })
      .notNull()
      .default("pending"),
    overBudgetPolicy: text("over_budget_policy", {
      enum: ["warn", "block"],
    })
      .notNull()
      .default("warn"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("pin_budget_charges_submission_field_uq").on(
      table.submissionId,
      table.fieldKey,
    ),
    index("idx_pin_budget_charges_pin_state").on(
      table.pinId,
      table.chargeState,
    ),
    index("idx_pin_budget_charges_item_state").on(
      table.pinBudgetItemId,
      table.chargeState,
    ),
  ],
);
