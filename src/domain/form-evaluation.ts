type JsonRecord = Record<string, unknown>;
export type StagePermission = "hidden" | "read" | "edit";
export type StagePermissions = Record<string, StagePermission>;
export const MAX_CONDITION_DEPTH = 5;
export const MAX_CONDITIONS = 100;
export const sectionAccessKey = (id: string) => `@section:${id}`;
export function normalizeRuleOperator(operator: unknown): unknown {
  switch (operator) {
    case "equals": return "eq";
    case "notEquals": return "neq";
    case "notIn": return "not_in";
    case "isEmpty": return "is_empty";
    case "isNotEmpty": return "is_not_empty";
    default: return operator;
  }
}

export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isEmptyValue(value: unknown): boolean {
  return value === undefined || value === null || value === "" ||
    (Array.isArray(value) && value.length === 0);
}

export function conditionMatches(condition: unknown, values: JsonRecord, depth = 0): boolean {
  if (!isRecord(condition) || depth > MAX_CONDITION_DEPTH) return false;
  if (Array.isArray(condition.conditions)) {
    const matches = (child: unknown) => conditionMatches(child, values, depth + 1);
    return condition.conditions.length > 0 && (condition.match === "all"
      ? condition.conditions.every(matches) : condition.match === "any" && condition.conditions.some(matches));
  }
  const actual = typeof condition.field === "string" ? values[condition.field] : undefined;
  switch (normalizeRuleOperator(condition.operator)) {
    case "eq": return actual === condition.value;
    case "neq": return actual !== condition.value;
    case "in": return Array.isArray(condition.value) && condition.value.includes(actual);
    case "not_in": return Array.isArray(condition.value) && !condition.value.includes(actual);
    case "exists":
    case "is_not_empty": return !isEmptyValue(actual);
    case "is_empty": return isEmptyValue(actual);
    default: return false;
  }
}

export function evaluateNodeState(node: JsonRecord, values: JsonRecord) {
  const rules = Array.isArray(node.rules) ? node.rules.filter(isRecord) : [];
  let visible = !rules.some((rule) => rule.show === true);
  let required = node.required === true;
  let enabled = true;
  for (const rule of rules) {
    if (!conditionMatches(rule.when, values)) continue;
    if (typeof rule.show === "boolean") visible = rule.show;
    if (typeof rule.required === "boolean") required = rule.required;
    if (typeof rule.enabled === "boolean") enabled = rule.enabled;
  }
  if (isRecord(node.visibility)) {
    const matches = conditionMatches(node.visibility, values);
    visible = node.visibility.mode === "show_when" ? matches : !matches;
  }
  if (isRecord(node.requireWhen)) required = conditionMatches(node.requireWhen, values);
  if (isRecord(node.editableWhen)) enabled = enabled && conditionMatches(node.editableWhen, values);
  return { visible, required, enabled };
}

export interface EvaluatedNode {
  visible: boolean;
  enabled: boolean;
  required: boolean;
}

export function resolveStagePermissions(
  schema: unknown, permissionMap: unknown, role: string, defaultField: StagePermission,
): StagePermissions {
  const permissions: StagePermissions = {};
  const map = isRecord(permissionMap) ? permissionMap : {};
  const explicitAccess = (key: string): StagePermission | undefined => {
    const roles = map[key];
    const access = isRecord(roles) ? roles[role] : undefined;
    return access === "hidden" || access === "read" || access === "edit" ? access : undefined;
  };
  // Field access: explicit value, else the section's explicit value, else defaultField.
  // The section value is also a ceiling that no descendant can exceed.
  const visit = (
    fields: unknown[], ceiling: StagePermission, inherited: StagePermission | undefined, prefix = "",
  ) => {
    for (const field of fields) {
      if (!isRecord(field) || typeof field.key !== "string") continue;
      const path = prefix ? `${prefix}.${field.key}` : field.key;
      const access = explicitAccess(path) ?? inherited ?? defaultField;
      permissions[path] = ceiling === "hidden" || access === "hidden" ? "hidden"
        : ceiling === "read" ? "read" : access;
      if (Array.isArray(field.rowFields)) visit(field.rowFields,
        permissions[path] === "hidden" ? "hidden" : ceiling, inherited, path);
    }
  };
  if (isRecord(schema) && Array.isArray(schema.sections)) {
    for (const section of schema.sections) {
      if (!isRecord(section) || !Array.isArray(section.fields)) continue;
      const key = sectionAccessKey(String(section.id ?? ""));
      const explicit = explicitAccess(key);
      permissions[key] = explicit ?? "edit";
      visit(section.fields, permissions[key], explicit);
    }
  }
  return permissions;
}

export function evaluateFormState(
  schema: unknown, formValues: JsonRecord, stagePermissions?: StagePermissions,
): { sections: Record<string, EvaluatedNode>; fields: Record<string, EvaluatedNode> } {
  const sections: Record<string, EvaluatedNode> = {};
  const fields: Record<string, EvaluatedNode> = {};
  if (!isRecord(schema) || !Array.isArray(schema.sections))
    throw new TypeError("Form evaluation requires a schema with sections.");
  const resolve = (node: JsonRecord, values: JsonRecord, access: StagePermission, parent?: EvaluatedNode) => {
    const local = evaluateNodeState(node, values);
    const visible = parent?.visible !== false && access !== "hidden" && local.visible;
    const enabled = visible && parent?.enabled !== false && access === "edit" && local.enabled;
    return { visible, enabled, required: enabled && local.required };
  };
  const visit = (
    candidates: unknown[], values: JsonRecord, ruleValues: JsonRecord,
    parent: EvaluatedNode, prefix = "", permissionPrefix = "",
  ) => {
    for (const field of candidates) {
      if (!isRecord(field) || typeof field.key !== "string") continue;
      const path = `${prefix}${field.key}`;
      const permissionPath = `${permissionPrefix}${field.key}`;
      const access = stagePermissions === undefined ? "edit" : stagePermissions[permissionPath] ?? "hidden";
      const state = resolve(field, ruleValues, access, parent);
      fields[path] = state;
      const rows = values[field.key];
      if (Array.isArray(field.rowFields) && Array.isArray(rows)) {
        const rowFields = field.rowFields;
        const rowParent = { ...state, enabled: parent.enabled && evaluateNodeState(field, ruleValues).enabled };
        rows.forEach((row, index) => {
          if (isRecord(row)) visit(rowFields, row, { ...ruleValues, ...row },
            rowParent, `${path}[${index}].`, `${permissionPath}.`);
        });
      }
    }
  };
  schema.sections.forEach((section, index) => {
    if (!isRecord(section) || !Array.isArray(section.fields)) return;
    const id = typeof section.id === "string" ? section.id : String(index);
    const state = resolve(section, formValues, stagePermissions?.[sectionAccessKey(id)] ?? "edit");
    sections[id] = state;
    visit(section.fields, formValues, formValues, state);
  });
  return { sections, fields };
}

function toNumeric(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

function roundTwoDecimals(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const rounded =
    Math.round((value + Math.sign(value) * Number.EPSILON) * 100) / 100;
  return Object.is(rounded, -0) || rounded === 0 ? 0 : rounded;
}

export function computeCalculatedFieldValue(
  operation: "sum" | "multiply" | "subtract",
  sourceFields: string[],
  values: JsonRecord,
): number {
  if (sourceFields.length === 0) return 0;
  const operands = sourceFields.map((key) => toNumeric(values[key]));
  if (operation === "multiply") {
    return roundTwoDecimals(operands.reduce((acc, num) => acc * num, 1));
  }
  if (operation === "subtract") {
    const [first, ...rest] = operands;
    return roundTwoDecimals(rest.reduce((acc, num) => acc - num, first));
  }
  return roundTwoDecimals(operands.reduce((acc, num) => acc + num, 0));
}

export function applyCalculatedFields(
  schema: unknown,
  formValues: JsonRecord,
  stagePermissions?: StagePermissions,
): JsonRecord {
  if (!isRecord(schema) || !Array.isArray(schema.sections)) return formValues;
  const evaluation = stagePermissions
    ? evaluateFormState(schema, formValues, stagePermissions)
    : null;
  const applyToFields = (
    fields: unknown[],
    values: JsonRecord,
    rootValues: JsonRecord,
    prefix = "",
  ): JsonRecord => {
    const next: JsonRecord = { ...values };
    for (const field of fields) {
      if (!isRecord(field) || typeof field.key !== "string") continue;
      const path = `${prefix}${field.key}`;
      if (evaluation && evaluation.fields[path]?.visible === false) continue;
      if (
        field.type === "repeater" &&
        Array.isArray(next[field.key]) &&
        Array.isArray(field.rowFields)
      ) {
        next[field.key] = (next[field.key] as unknown[]).map((row, index) =>
          isRecord(row)
            ? applyToFields(
                field.rowFields as unknown[],
                row,
                { ...rootValues, ...next },
                `${path}[${index}].`,
              )
            : row,
        );
        continue;
      }
      if (
        field.type === "number" &&
        isRecord(field.calculation) &&
        Array.isArray(field.calculation.sourceFields) &&
        field.calculation.sourceFields.length > 0 &&
        ["sum", "multiply", "subtract"].includes(
          String(field.calculation.operation),
        )
      ) {
        next[field.key] = computeCalculatedFieldValue(
          field.calculation.operation as "sum" | "multiply" | "subtract",
          field.calculation.sourceFields.filter(
            (item): item is string => typeof item === "string",
          ),
          { ...rootValues, ...next },
        );
      }
    }
    return next;
  };
  let next: JsonRecord = { ...formValues };
  for (const section of schema.sections) {
    if (isRecord(section) && Array.isArray(section.fields)) {
      next = applyToFields(section.fields, next, next);
    }
  }
  return next;
}
