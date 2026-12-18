import { isDeepStrictEqual } from "node:util";
import { evaluateFormState, MAX_CONDITION_DEPTH, MAX_CONDITIONS, normalizeRuleOperator, sectionAccessKey } from "./form-evaluation.js";
import type { StagePermissions } from "./form-evaluation.js";
import { transitionRoles, WORKFLOW_ROLE_GROUPS } from "./workflow-roles.js";

type JsonRecord = Record<string, unknown>;

const MAX_SCHEMA_BYTES = 256 * 1024;
const FIELD_TYPES = new Set([
  "text",
  "textarea",
  "number",
  "date",
  "time",
  "select",
  "radio",
  "lookup",
  "entity_lookup",
  "checkbox",
  "signature",
  "notice",
  "heading",
  "repeater",
]);
const RULE_OPERATORS = new Set(["eq", "neq", "in", "not_in", "exists", "is_empty", "is_not_empty"]);
export const DEFAULT_STATUS_CATEGORIES: ReadonlySet<string> = new Set([
  "draft",
  "in_review",
  "returned",
  "approved",
  "in_progress",
  "completed",
  "rejected",
  "cancelled",
]);
const STATUS_CATEGORIES = DEFAULT_STATUS_CATEGORIES;
const NOTIFY_TARGETS = new Set([
  "requestor",
  "department_head",
  "target_stage_roles",
  "assigned_user",
]);

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface FormCutoffPolicy {
  time: string;
  timezone: string;
  latePolicy: "flag" | "flag_and_exception_approval";
  exceptionStage?: string;
}

export function evaluateFormCutoff(
  submittedAt: Date,
  policy: FormCutoffPolicy,
) {
  const [cutoffHour, cutoffMinute] = policy.time.split(":").map(Number);
  const localParts = new Intl.DateTimeFormat("en-GB", {
    timeZone: policy.timezone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(submittedAt);
  const localHour = Number(
    localParts.find((part) => part.type === "hour")?.value,
  );
  const localMinute = Number(
    localParts.find((part) => part.type === "minute")?.value,
  );
  const isLate = localHour * 60 + localMinute > cutoffHour * 60 + cutoffMinute;
  return {
    isLate,
    reason: isLate
      ? `Submitted after ${policy.time} ${policy.timezone}; supervisory exception review required.`
      : null,
  };
}

export function validateFormSchema(
  schema: unknown,
  availableLovCodes: Set<string>,
): string[] {
  const errors: string[] = [];
  if (!isRecord(schema)) return ["Form schema must be an object."];
  const serialized = JSON.stringify(schema);
  if (Buffer.byteLength(serialized, "utf8") > MAX_SCHEMA_BYTES) {
    errors.push("Form definition exceeds the 256 KB size limit.");
  }
  if (!Array.isArray(schema.sections) || schema.sections.length === 0) {
    errors.push("Add at least one section before publishing.");
    return errors;
  }
  if (schema.layout !== undefined) {
    const layout = schema.layout;
    if (
      !isRecord(layout) ||
      !["single_page", "wizard", "tabs", "accordion"].includes(String(layout.mode)) ||
      (layout.showReviewStep !== undefined && typeof layout.showReviewStep !== "boolean") ||
      (layout.showProgress !== undefined && typeof layout.showProgress !== "boolean")
    ) {
      errors.push("Form layout has an invalid template.");
    }
  }

  const rootFields = schema.sections.flatMap((section) =>
    isRecord(section) && Array.isArray(section.fields) ? section.fields : [],
  );
  const rootKeys = new Set(
    rootFields
      .filter(isRecord)
      .map((field) => field.key)
      .filter((key): key is string => typeof key === "string"),
  );
  const seenRootKeys = new Set<string>();
  const rootSources = new Map(rootFields.filter(isRecord).map((field) => [field.key, field]));
  const validateVisibility = (
    node: JsonRecord, owner: string, sources: Map<unknown, JsonRecord>,
    excluded = new Set<unknown>(),
  ) => {
    const config = node.visibility;
    if (config !== undefined && (!isRecord(config) ||
      !["show_when", "hide_when"].includes(String(config.mode)))) {
      errors.push(`${owner} has an invalid visibility configuration.`);
      return;
    }
    if (config && Array.isArray(node.rules) &&
      node.rules.some((rule) => isRecord(rule) && rule.show !== undefined))
      errors.push(`${owner} cannot mix visibility conditions with legacy visibility effects.`);
    let count = 0;
    const visit = (condition: unknown, depth = 0): void => {
      if (++count > MAX_CONDITIONS || depth > MAX_CONDITION_DEPTH) {
        if (count === MAX_CONDITIONS + 1 || depth === MAX_CONDITION_DEPTH + 1)
          errors.push(`${owner} conditions exceed the depth or size limit.`);
        return;
      }
      if (!isRecord(condition)) {
        errors.push(`${owner} has an invalid visibility condition.`);
        return;
      }
      if ("conditions" in condition) {
        if (!["all", "any"].includes(String(condition.match)) ||
          !Array.isArray(condition.conditions) || condition.conditions.length === 0) {
          errors.push(`${owner} has an invalid visibility configuration.`);
          return;
        }
        condition.conditions.forEach((child) => visit(child, depth + 1));
        return;
      }
      const source = sources.get(condition.field);
      if (typeof condition.field !== "string" || !source || excluded.has(condition.field) ||
        source.type === "notice" || source.type === "heading" || source.type === "repeater")
        errors.push(`${owner} visibility references an unavailable source field.`);
      const operator = normalizeRuleOperator(condition.operator);
      if (typeof operator !== "string" || !RULE_OPERATORS.has(operator))
        errors.push(`${owner} visibility has an unsupported operator.`);
      if (["exists", "is_empty", "is_not_empty"].includes(String(operator))) return;
      const value = condition.value;
      const multiple = operator === "in" || operator === "not_in";
      const values = Array.isArray(value) ? value : [value];
      if ((multiple && (!Array.isArray(value) || value.length === 0)) ||
        (!multiple && Array.isArray(value)) ||
        values.some((item) => source?.type === "number"
          ? typeof item !== "number" || !Number.isFinite(item)
          : source?.type === "checkbox"
            ? multiple || typeof item !== "boolean"
            : typeof item !== "string" || item.trim() === ""))
        errors.push(`${owner} visibility requires valid typed match values.`);
    };
    for (const group of [config, node.requireWhen, node.editableWhen]) {
      if (group !== undefined) visit(group);
    }
  };
  const validateRuleValue = (rule: JsonRecord, owner: string, sources = rootSources) => {
    if (!isRecord(rule.when) || ["exists", "is_empty", "is_not_empty"].includes(String(normalizeRuleOperator(rule.when.operator)))) return;
    const when = rule.when;
    const source = sources.get(when.field);
    if (!source) return;
    const value = rule.when.value;
    const multiple = ["in", "not_in"].includes(String(normalizeRuleOperator(rule.when.operator)));
    if (
      source.type === "number" &&
      (multiple
        ? !Array.isArray(value) || value.length === 0 ||
          value.some((item) => typeof item !== "number" || !Number.isFinite(item))
        : typeof value !== "number" || !Number.isFinite(value))
    ) errors.push(`${owner} rule requires numeric match values.`);
    if (source.type === "checkbox" && (multiple || typeof value !== "boolean"))
      errors.push(`${owner} rule requires a checked or unchecked match value.`);
  };

  schema.sections.forEach((section) => {
    if (!isRecord(section) || !Array.isArray(section.fields)) return;
    const title = typeof section.title === "string" ? section.title : "Untitled";
    if (
      section.columnSpan !== undefined &&
      !["full", "half"].includes(String(section.columnSpan))
    ) {
      errors.push(`Section "${title}" has an invalid column span.`);
    }
    if (
      section.styleVariant !== undefined &&
      !["default", "shaded", "accent"].includes(String(section.styleVariant))
    ) {
      errors.push(`Section "${title}" has an invalid style variant.`);
    }
    if (
      section.badgeText !== undefined &&
      (typeof section.badgeText !== "string" || section.badgeText.length > 120)
    ) {
      errors.push(`Section "${title}" badge text must be at most 120 characters.`);
    }
    if (
      section.step !== undefined &&
      (typeof section.step !== "string" || section.step.length > 60)
    ) {
      errors.push(`Section "${title}" step name must be at most 60 characters.`);
    }
    validateVisibility(section, `Section "${title}"`, rootSources,
      new Set(section.fields.filter(isRecord).map((field) => field.key)));
    if (section.rules === undefined) return;
    if (!Array.isArray(section.rules)) {
      errors.push(`Section "${title}" rules must be an array.`);
      return;
    }
    const ownKeys = new Set(
      section.fields.filter(isRecord).map((field) => field.key),
    );
    section.rules.forEach((rule) => {
      if (!isRecord(rule) || !isRecord(rule.when)) {
        errors.push(`Section "${title}" has an invalid rule condition.`);
        return;
      }
      const when = rule.when;
      const source = rootFields.filter(isRecord).find((field) => field.key === when.field);
      if (
        typeof rule.when.field !== "string" ||
        !rootKeys.has(rule.when.field) ||
        ownKeys.has(rule.when.field) ||
        !source || source.type === "notice" || source.type === "heading" || source.type === "repeater"
      ) {
        errors.push(`Section "${title}" rule must reference a field in another section.`);
      }
      if (
        typeof rule.when.operator !== "string" ||
        !RULE_OPERATORS.has(String(normalizeRuleOperator(rule.when.operator)))
      ) {
        errors.push(`Section "${title}" has an unsupported rule operator.`);
      }
      if (
        (rule.show !== undefined && typeof rule.show !== "boolean") ||
        rule.required !== undefined ||
        rule.enabled !== undefined
      ) {
        errors.push(`Section "${title}" rules support visibility only.`);
      }
      validateRuleValue(rule, `Section "${title}"`);
    });
  });

  const visitFields = (
    fields: unknown[],
    scope: string,
    siblingKeys: Set<string>,
    availableRuleKeys: Set<string>,
    availableSources = rootSources,
  ) => {
    fields.forEach((candidate) => {
      if (!isRecord(candidate)) {
        errors.push("Field definition must be an object.");
        return;
      }

      const key = typeof candidate.key === "string" ? candidate.key.trim() : "";
      const label =
        typeof candidate.label === "string" ? candidate.label.trim() : "";
      validateVisibility(candidate, `Field "${label || key}"`, availableSources, new Set([key]));
      if (!key) errors.push(`Field "${label}" is missing a key.`);
      else if (siblingKeys.has(key))
        errors.push(`Field key "${scope}${key}" is duplicated.`);
      else siblingKeys.add(key);
      if (!label) errors.push(`Field "${key}" is missing a label.`);
      if (
        typeof candidate.type !== "string" ||
        !FIELD_TYPES.has(candidate.type)
      ) {
        errors.push(`Field "${label || key}" has an unsupported type.`);
      }

      if (isRecord(candidate.dataSource)) {
        if (
          candidate.dataSource.kind === "lov" &&
          typeof candidate.dataSource.listCode === "string"
        ) {
          if (!availableLovCodes.has(candidate.dataSource.listCode)) {
            errors.push(
              `Field "${label || key}" references unknown LOV list "${candidate.dataSource.listCode}".`,
            );
          }
        } else if (
          candidate.dataSource.kind === "entity" &&
          ["vehicles", "drivers", "pins", "pin_budget_items"].includes(
            String(candidate.dataSource.entity),
          )
        ) {
          if (candidate.dataSource.entity === "pin_budget_items") {
            if (
              candidate.dataSource.filterByForm !== undefined &&
              typeof candidate.dataSource.filterByForm !== "string"
            ) {
              errors.push(
                `Field "${label || key}" filterByForm must be a string.`,
              );
            }
            if (
              candidate.dataSource.filterByGlCategory !== undefined &&
              typeof candidate.dataSource.filterByGlCategory !== "string"
            ) {
              errors.push(
                `Field "${label || key}" filterByGlCategory must be a string.`,
              );
            }
            if (
              candidate.dataSource.filterByKeyword !== undefined &&
              typeof candidate.dataSource.filterByKeyword !== "string"
            ) {
              errors.push(
                `Field "${label || key}" filterByKeyword must be a string.`,
              );
            }
            if (candidate.dataSource.dependsOnField !== undefined) {
              if (
                typeof candidate.dataSource.dependsOnField !== "string" ||
                !candidate.dataSource.dependsOnField.trim() ||
                !rootKeys.has(candidate.dataSource.dependsOnField) ||
                candidate.dataSource.dependsOnField === key
              ) {
                errors.push(
                  `Field "${label || key}" dependsOnField references an unknown field.`,
                );
              }
            }
            if (candidate.dataSource.costField !== undefined) {
              const costFieldKey =
                typeof candidate.dataSource.costField === "string"
                  ? candidate.dataSource.costField.trim()
                  : "";
              const costFieldSource = costFieldKey
                ? rootSources.get(costFieldKey)
                : undefined;
              if (
                !costFieldKey ||
                costFieldKey === key ||
                !costFieldSource ||
                costFieldSource.type !== "number"
              ) {
                errors.push(
                  `Field "${label || key}" costField must reference a numeric field.`,
                );
              }
            }
            if (
              candidate.dataSource.overBudgetPolicy !== undefined &&
              !["warn", "block"].includes(
                String(candidate.dataSource.overBudgetPolicy),
              )
            ) {
              errors.push(
                `Field "${label || key}" overBudgetPolicy must be "warn" or "block".`,
              );
            }
          }
        } else {
          errors.push(`Field "${label || key}" has an invalid data source.`);
        }
      }

      if (
        candidate.repeaterDisplay !== undefined &&
        !["table", "cards"].includes(String(candidate.repeaterDisplay))
      ) {
        errors.push(`Field "${label || key}" has an invalid line-item display.`);
      }

      if (candidate.type === "radio") {
        if (
          candidate.choiceLayout !== undefined &&
          !["horizontal", "vertical"].includes(String(candidate.choiceLayout))
        ) {
          errors.push(`Field "${label || key}" has an invalid choice layout.`);
        }
        const hasLov =
          isRecord(candidate.dataSource) && candidate.dataSource.kind === "lov";
        if (!hasLov) {
          const opts = Array.isArray(candidate.options) ? candidate.options : [];
          if (opts.length === 0) {
            errors.push(`Choice field "${label || key}" needs at least one option.`);
          } else {
            const seenOpts = new Set<string>();
            opts.forEach((opt) => {
              if (
                !isRecord(opt) ||
                typeof opt.value !== "string" ||
                typeof opt.label !== "string" ||
                !opt.value.trim() ||
                !opt.label.trim()
              ) {
                errors.push(`Choice field "${label || key}" has an invalid option.`);
                return;
              }
              if (seenOpts.has(opt.value)) {
                errors.push(
                  `Choice field "${label || key}" has duplicate option value "${opt.value}".`,
                );
              }
              seenOpts.add(opt.value);
            });
          }
        }
      }

      if (candidate.calculation !== undefined) {
        if (candidate.type !== "number" || !isRecord(candidate.calculation)) {
          errors.push(
            `Field "${label || key}" calculation is only supported on number fields.`,
          );
        } else {
          if (
            !["sum", "multiply", "subtract"].includes(
              String(candidate.calculation.operation),
            )
          ) {
            errors.push(
              `Field "${label || key}" has an unsupported calculation operation.`,
            );
          }
          if (
            !Array.isArray(candidate.calculation.sourceFields) ||
            candidate.calculation.sourceFields.some((sourceKey) => {
              if (typeof sourceKey !== "string" || sourceKey === key) return true;
              const target = availableSources.get(sourceKey);
              return !target || target.type !== "number";
            })
          ) {
            errors.push(
              `Field "${label || key}" calculation must reference numeric fields.`,
            );
          }
        }
      }

      if (candidate.autoFillFrom !== undefined) {
        if (
          !["text", "number"].includes(String(candidate.type)) ||
          !isRecord(candidate.autoFillFrom)
        ) {
          errors.push(
            `Field "${label || key}" auto-fill is only supported on text or number fields.`,
          );
        } else {
          const source = availableSources.get(candidate.autoFillFrom.sourceField);
          if (
            typeof candidate.autoFillFrom.sourceField !== "string" ||
            !source ||
            candidate.autoFillFrom.sourceField === key ||
            !["lookup", "entity_lookup"].includes(String(source.type)) ||
            typeof candidate.autoFillFrom.attributeKey !== "string" ||
            !candidate.autoFillFrom.attributeKey.trim()
          ) {
            errors.push(
              `Field "${label || key}" auto-fill references an invalid lookup field.`,
            );
          }
        }
      }

      if (Array.isArray(candidate.rules)) {
        candidate.rules.forEach((rule) => {
          if (!isRecord(rule) || !isRecord(rule.when)) {
            errors.push(
              `Field "${label || key}" has an invalid rule condition.`,
            );
            return;
          }
          validateRuleValue(rule, `Field "${label || key}"`, availableSources);
          if (
            typeof rule.when.field !== "string" ||
            !availableRuleKeys.has(rule.when.field)
          ) {
            errors.push(
              `Field "${label || key}" rule references an unknown field.`,
            );
          }
          if (
            typeof rule.when.operator !== "string" ||
            !RULE_OPERATORS.has(String(normalizeRuleOperator(rule.when.operator)))
          ) {
            errors.push(
              `Field "${label || key}" has an unsupported rule operator.`,
            );
          }
        });
      }

      if (Array.isArray(candidate.rowFields)) {
        const childKeys = new Set<string>();
        const rowRuleKeys = new Set([
          ...availableRuleKeys,
          ...candidate.rowFields
            .filter(isRecord)
            .map((field) => field.key)
            .filter((value): value is string => typeof value === "string"),
        ]);
        visitFields(
          candidate.rowFields,
          `${scope}${key}.`,
          childKeys,
          rowRuleKeys,
          new Map([...availableSources, ...candidate.rowFields.filter(isRecord).map(
            (field): [unknown, JsonRecord] => [field.key, field],
          )]),
        );
      }
    });
  };

  rootFields.forEach((candidate) => {
    if (!isRecord(candidate)) return;
    const key = typeof candidate.key === "string" ? candidate.key : "";
    if (key && seenRootKeys.has(key)) {
      errors.push(`Field key "${key}" is duplicated.`);
    }
    if (key) seenRootKeys.add(key);
  });
  visitFields(rootFields, "", new Set(), rootKeys);
  return errors;
}

export function validateFormWorkflow(
  workflow: unknown,
  schema: unknown,
  allowedRoles: ReadonlySet<string> = WORKFLOW_ROLE_GROUPS,
  allowedStatuses?: ReadonlySet<string>,
  availableLovCodes?: ReadonlySet<string>,
): string[] {
  if (!isRecord(workflow) || Object.keys(workflow).length === 0) return [];
  const errors: string[] = [];
  if (workflow.statusListCode !== undefined) {
    if (
      typeof workflow.statusListCode !== "string" ||
      !workflow.statusListCode.trim()
    ) {
      errors.push("Workflow status reference list code must be a non-empty string.");
    } else if (
      availableLovCodes &&
      !availableLovCodes.has(workflow.statusListCode)
    ) {
      errors.push(
        `Workflow status reference list "${workflow.statusListCode}" does not exist.`,
      );
    }
  }
  if (!Array.isArray(workflow.stages) || workflow.stages.length === 0)
    return ["Workflow must define at least one stage."];
  if (!Array.isArray(workflow.transitions))
    return ["Workflow transitions must be an array."];

  const validStatuses = allowedStatuses ?? STATUS_CATEGORIES;
  const stages = workflow.stages.filter(isRecord);
  const stageIds = new Set<string>();
  stages.forEach((stage) => {
    if (typeof stage.id !== "string" || !stage.id.trim())
      errors.push("Workflow stage ID is required.");
    else if (stageIds.has(stage.id))
      errors.push(`Workflow stage ID "${stage.id}" is duplicated.`);
    else stageIds.add(stage.id);
    if (typeof stage.label !== "string" || !stage.label.trim())
      errors.push(`Workflow stage "${String(stage.id ?? "")}" needs a label.`);
    if (
      typeof stage.statusCategory !== "string" ||
      !stage.statusCategory.trim() ||
      !validStatuses.has(stage.statusCategory)
    )
      errors.push(
        `Workflow stage "${String(stage.id ?? "")}" has an invalid system status category.`,
      );
    if (
      stage.approverScope !== undefined &&
      !["any_in_role", "department_head", "specific_user"].includes(
        String(stage.approverScope),
      )
    ) {
      errors.push(
        `Workflow stage "${String(stage.label ?? stage.id ?? "")}" has an invalid approver scope.`,
      );
    }
    if (
      stage.approverScope === "specific_user" &&
      (typeof stage.assignedUserId !== "string" || !stage.assignedUserId.trim())
    ) {
      errors.push(
        `Workflow stage "${String(stage.label ?? stage.id ?? "")}" requires an assigned user.`,
      );
    }
  });
  if (
    typeof workflow.initialStage !== "string" ||
    !stageIds.has(workflow.initialStage)
  )
    errors.push("Initial workflow stage must reference an existing stage.");

  const schemaFields =
    isRecord(schema) && Array.isArray(schema.sections)
      ? schema.sections
          .flatMap((section) =>
            isRecord(section) && Array.isArray(section.fields)
              ? section.fields
              : [],
          )
          .filter(isRecord)
      : [];
  const fieldKeys = new Set(
    schemaFields
      .map((field) => field.key)
      .filter((key): key is string => typeof key === "string"),
  );
  const collectNestedKeys = (fields: unknown[], prefix = ""): string[] => {
    const keys: string[] = [];
    fields.filter(isRecord).forEach((field) => {
      const key =
        typeof field.key === "string"
          ? prefix
            ? `${prefix}.${field.key}`
            : field.key
          : "";
      if (!key) return;
      keys.push(key);
      if (Array.isArray(field.rowFields))
        keys.push(...collectNestedKeys(field.rowFields, key));
    });
    return keys;
  };
  collectNestedKeys(schemaFields).forEach((key) => fieldKeys.add(key));
  if (isRecord(schema) && Array.isArray(schema.sections))
    schema.sections.filter(isRecord).forEach((section) => {
      if (typeof section.id === "string") fieldKeys.add(sectionAccessKey(section.id));
    });
  stages.forEach((stage) => {
    if (!isRecord(stage.fieldPermissions)) return;
    Object.entries(stage.fieldPermissions).forEach(
      ([fieldKey, rolePermissions]) => {
        if (!fieldKeys.has(fieldKey))
          errors.push(
            `Stage "${String(stage.label)}" permissions reference an unknown field.`,
          );
        if (!isRecord(rolePermissions)) {
          errors.push(
            `Stage "${String(stage.label)}" has an invalid field permission map.`,
          );
          return;
        }
        Object.entries(rolePermissions).forEach(([role, permission]) => {
          if (!allowedRoles.has(role))
            errors.push(
              `Stage "${String(stage.label)}" has an unknown field permission role.`,
            );
          if (!new Set(["edit", "read", "hidden"]).has(String(permission)))
            errors.push(
              `Stage "${String(stage.label)}" has an invalid field permission.`,
            );
        });
      },
    );
  });
  workflow.transitions.filter(isRecord).forEach((transition, index) => {
    if (
      typeof transition.from !== "string" ||
      !stageIds.has(transition.from) ||
      typeof transition.to !== "string" ||
      !stageIds.has(transition.to)
    ) {
      errors.push(
        `Workflow transition ${index + 1} references an unknown stage.`,
      );
    }
    const rawRoles = Array.isArray(transition.roles)
      ? transition.roles
      : typeof transition.role === "string"
        ? [transition.role]
        : [];
    const roles = transitionRoles(transition);
    if (
      roles.length === 0 ||
      roles.length !== rawRoles.length ||
      roles.some((role) => !allowedRoles.has(role))
    )
      errors.push(`Workflow transition ${index + 1} must contain valid roles.`);
    if (Array.isArray(transition.requiredFields))
      transition.requiredFields.forEach((field) => {
        if (typeof field !== "string" || !fieldKeys.has(field))
          errors.push(
            `Workflow transition ${index + 1} references an unknown required field.`,
          );
      });
    const target = stages.find((stage) => stage.id === transition.to);
    if (
      target &&
      ["returned", "rejected", "cancelled"].includes(
        String(target.statusCategory),
      ) &&
      transition.reasonRequired !== true
    ) {
      errors.push(
        `Transitions to ${String(target.label)} must require a reason.`,
      );
    }
    if (
      transition.notifyByEmail !== undefined &&
      typeof transition.notifyByEmail !== "boolean"
    ) {
      errors.push(
        `Workflow transition ${index + 1} notifyByEmail must be a boolean.`,
      );
    }
    if (transition.notifyTargets !== undefined) {
      if (
        !Array.isArray(transition.notifyTargets) ||
        transition.notifyTargets.some(
          (target) => typeof target !== "string" || !NOTIFY_TARGETS.has(target),
        )
      ) {
        errors.push(
          `Workflow transition ${index + 1} contains invalid email notification targets.`,
        );
      }
    }
    if (
      transition.emailSubjectTemplate !== undefined &&
      (typeof transition.emailSubjectTemplate !== "string" ||
        transition.emailSubjectTemplate.length > 250)
    ) {
      errors.push(
        `Workflow transition ${index + 1} emailSubjectTemplate must be at most 250 characters.`,
      );
    }
  });

  if (workflow.cutoff !== undefined) {
    if (!isRecord(workflow.cutoff))
      errors.push("Cutoff policy must be an object.");
    else {
      if (
        typeof workflow.cutoff.time !== "string" ||
        !/^([01]\d|2[0-3]):[0-5]\d$/.test(workflow.cutoff.time)
      )
        errors.push("Cutoff time must use 24-hour HH:MM format.");
      if (
        typeof workflow.cutoff.timezone !== "string" ||
        !workflow.cutoff.timezone.trim()
      )
        errors.push("Cutoff timezone is required.");
      else {
        try {
          new Intl.DateTimeFormat("en-US", {
            timeZone: workflow.cutoff.timezone,
          });
        } catch {
          errors.push(
            `Cutoff timezone "${workflow.cutoff.timezone}" is invalid.`,
          );
        }
      }
      if (
        !new Set(["flag", "flag_and_exception_approval"]).has(
          String(workflow.cutoff.latePolicy),
        )
      )
        errors.push("Cutoff late policy is invalid.");
      if (
        workflow.cutoff.latePolicy === "flag_and_exception_approval" &&
        (typeof workflow.cutoff.exceptionStage !== "string" ||
          !stageIds.has(workflow.cutoff.exceptionStage))
      )
        errors.push(
          "Cutoff exception stage must reference an existing workflow stage.",
        );
      if (
        workflow.cutoff.latePolicy === "flag_and_exception_approval" &&
        (typeof workflow.cutoff.exceptionStage !== "string" ||
          !stageIds.has(workflow.cutoff.exceptionStage))
      )
        errors.push(
          "Cutoff exception stage must reference an existing workflow stage.",
        );
    }
  }
  return errors;
}

export interface FormSubmissionValidation {
  errors: string[];
  labelSnapshots: Record<string, { code: string; label: string }>;
}

type LovLabelResolver = (
  listCode: string,
  itemCode: string,
) => Promise<string | null>;
export type EntityLabelResolverContext = {
  field: JsonRecord;
  values: JsonRecord;
};
type EntityLabelResolver = (
  entity: string,
  id: string,
  context?: EntityLabelResolverContext,
) => Promise<string | null>;

function isPresent(value: unknown): boolean {
  return value !== undefined && value !== null && value !== "";
}

export async function validateFormSubmission(
  schema: unknown,
  payload: unknown,
  resolveLovLabel: LovLabelResolver,
  resolveEntityLabel: EntityLabelResolver = async () => null,
  previousData?: JsonRecord,
  stagePermissions?: StagePermissions,
): Promise<FormSubmissionValidation> {
  const errors: string[] = [];
  const labelSnapshots: FormSubmissionValidation["labelSnapshots"] = {};
  if (!isRecord(schema) || !Array.isArray(schema.sections)) {
    return { errors: ["Published form schema is invalid."], labelSnapshots };
  }
  if (!isRecord(payload)) {
    return { errors: ["Submission data must be an object."], labelSnapshots };
  }

  const rootFields = schema.sections.flatMap((section) =>
    isRecord(section) && Array.isArray(section.fields) ? section.fields : [],
  );
  const evaluation = evaluateFormState(schema, payload, stagePermissions);
  const validateFields = async (
    fields: unknown[],
    values: JsonRecord,
    pathPrefix: string,
    ruleValues: JsonRecord,
    previousValues?: JsonRecord,
  ): Promise<void> => {
    const fieldKeys = new Set(
      fields
        .filter(isRecord)
        .map((field) => field.key)
        .filter((key): key is string => typeof key === "string"),
    );
    Object.keys(values).forEach((key) => {
      if (!fieldKeys.has(key))
        errors.push(`Unknown field "${pathPrefix}${key}".`);
    });

    for (const candidate of fields) {
      if (!isRecord(candidate) || typeof candidate.key !== "string") continue;
      const key = candidate.key;
      const label = typeof candidate.label === "string" ? candidate.label : key;
      const value = values[key];
      const fieldPath = `${pathPrefix}${key}`;
      if (candidate.type === "notice" || candidate.type === "heading") {
        if (Object.prototype.hasOwnProperty.call(values, key))
          errors.push(`Display-only field "${fieldPath}" cannot be submitted.`);
        continue;
      }

      const state = evaluation.fields[fieldPath];
      const { visible, required } = state;
      if (!visible) {
        if (
          Object.prototype.hasOwnProperty.call(values, key) &&
          (previousValues
            ? !isDeepStrictEqual(value, previousValues[key])
            : isPresent(value))
        )
          errors.push(`Hidden field "${fieldPath}" cannot be submitted.`);
        continue;
      }
      if (!state.enabled && candidate.type !== "repeater") {
        if (Object.hasOwn(values, key) && !isDeepStrictEqual(value,
          previousValues ? previousValues[key] : candidate.defaultValue))
          errors.push(`Read-only field "${fieldPath}" cannot be changed.`);
        if (previousData !== undefined) continue;
      }

      if (candidate.type === "repeater") {
        const rowFields = Array.isArray(candidate.rowFields)
          ? candidate.rowFields
          : [];
        const rows = Array.isArray(value) ? value : [];
        const baselineRows = previousValues ? previousValues[key] : candidate.defaultValue;
        const previousRows = Array.isArray(baselineRows) ? baselineRows : [];
        if (!state.enabled && rows.length !== previousRows.length)
          errors.push(`Read-only field "${fieldPath}" cannot change row structure.`);
        const minRows =
          typeof candidate.minRows === "number"
            ? candidate.minRows
            : required
              ? 1
              : 0;
        if (state.enabled && rows.length < minRows)
          errors.push(
            `${label} requires at least ${minRows} row${minRows === 1 ? "" : "s"}.`,
          );
        if (
          state.enabled && typeof candidate.maxRows === "number" &&
          rows.length > candidate.maxRows
        )
          errors.push(`${label} allows at most ${candidate.maxRows} rows.`);
        if (value !== undefined && !Array.isArray(value))
          errors.push(`Field "${fieldPath}" must be an array.`);
        for (let index = 0; index < rows.length; index++) {
          if (!isRecord(rows[index])) {
            errors.push(`Field "${fieldPath}[${index}]" must be an object.`);
            continue;
          }
          await validateFields(
            rowFields,
            rows[index],
            `${fieldPath}[${index}].`,
            { ...ruleValues, ...rows[index] },
            isRecord(previousRows[index]) ? previousRows[index] : undefined,
          );
        }
        continue;
      }

      if (required && (!isPresent(value) || (candidate.type === "checkbox" && value === false)))
        errors.push(`${label} is required.`);
      if (!isPresent(value)) continue;

      if (
        isRecord(candidate.dataSource) &&
        candidate.dataSource.kind === "lov"
      ) {
        const listCode = String(candidate.dataSource.listCode ?? "");
        const code = String(value);
        const itemLabel = await resolveLovLabel(listCode, code);
        if (!itemLabel)
          errors.push(
            `Field "${fieldPath}" has an invalid or inactive option.`,
          );
        else labelSnapshots[fieldPath] = { code, label: itemLabel };
      } else if (
        isRecord(candidate.dataSource) &&
        candidate.dataSource.kind === "entity"
      ) {
        const entity = String(candidate.dataSource.entity ?? "");
        const id = String(value);
        const entityLabel = await resolveEntityLabel(entity, id, {
          field: candidate,
          values: ruleValues,
        });
        if (!entityLabel)
          errors.push(
            `Field "${fieldPath}" has an invalid or unavailable entity.`,
          );
        else labelSnapshots[fieldPath] = { code: id, label: entityLabel };
      } else if (
        (candidate.type === "select" ||
          candidate.type === "lookup" ||
          candidate.type === "radio") &&
        Array.isArray(candidate.options)
      ) {
        const isValid = candidate.options.some(
          (option) => isRecord(option) && option.value === value,
        );
        if (!isValid)
          errors.push(`Field "${fieldPath}" has an invalid option.`);
      } else if (candidate.type === "signature") {
        if (typeof value !== "string" || value.length > 100_000) {
          errors.push(`Field "${fieldPath}" signature is invalid or too large.`);
        }
      }
    }
  };

  await validateFields(rootFields, payload, "", payload, previousData);
  return { errors, labelSnapshots };
}

export function projectReportableFields(
  schema: unknown,
  data: unknown,
): Record<string, unknown> {
  if (!isRecord(schema) || !Array.isArray(schema.sections) || !isRecord(data))
    return {};
  const projectFields = (
    fields: unknown[],
    values: JsonRecord,
  ): Record<string, unknown> => {
    const report: Record<string, unknown> = {};
    fields.filter(isRecord).forEach((field) => {
      if (
        typeof field.key !== "string" ||
        !isRecord(field.meta) ||
        field.meta.pii === true
      )
        return;
      const value = values[field.key];
      if (field.type === "repeater" && Array.isArray(value)) {
        const rowFields = Array.isArray(field.rowFields) ? field.rowFields : [];
        const rows = value
          .filter(isRecord)
          .map((row) => projectFields(rowFields, row));
        if (rows.some((row) => Object.keys(row).length > 0))
          report[field.key] = rows;
      } else if (field.meta.reportable === true && value !== undefined) {
        report[field.key] = value;
      }
    });
    return report;
  };
  const fields = schema.sections.flatMap((section) =>
    isRecord(section) && Array.isArray(section.fields) ? section.fields : [],
  );
  return projectFields(fields, data);
}
