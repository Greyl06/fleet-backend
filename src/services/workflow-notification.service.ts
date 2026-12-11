import nodemailer from "nodemailer";
import { eq } from "drizzle-orm";
import { db } from "../db/connection.js";
import { users } from "../db/schema.js";
import { config } from "../config/env.js";
import { logger } from "../config/logger.js";
import { mapInternalRole } from "../auth/abilities.js";
import { transitionRoles } from "../domain/workflow-roles.js";

const mailer = config.smtpHost
  ? nodemailer.createTransport({
      host: config.smtpHost,
      port: config.smtpPort,
      secure: config.smtpSecure,
      auth: config.smtpUser
        ? { user: config.smtpUser, pass: config.smtpPassword }
        : undefined,
    })
  : null;

export interface WorkflowTransitionEmailParams {
  submissionId: string;
  submissionNumber: string;
  formKey: string;
  formName: string;
  fromStageLabel: string;
  toStageId: string;
  toStageLabel: string;
  statusCategory: string;
  actorName: string;
  actorRole: string;
  comment: string | null;
  createdById: string;
  departmentHeadUserId: string | null;
  workflow: Record<string, unknown>;
  transition: Record<string, unknown>;
}

export function renderWorkflowEmailSubject(
  template: unknown,
  vars: {
    submissionNumber: string;
    formName: string;
    fromStage: string;
    toStage: string;
    actorName: string;
    status: string;
  },
): string {
  const raw =
    typeof template === "string" && template.trim()
      ? template.trim()
      : "[Fleet Hub] {{formName}} {{submissionNumber}} — {{toStage}}";
  return raw
    .replaceAll("{{submissionNumber}}", vars.submissionNumber)
    .replaceAll("{{formName}}", vars.formName)
    .replaceAll("{{fromStage}}", vars.fromStage)
    .replaceAll("{{toStage}}", vars.toStage)
    .replaceAll("{{actorName}}", vars.actorName)
    .replaceAll("{{status}}", vars.status);
}

export async function dispatchWorkflowTransitionEmail(
  params: WorkflowTransitionEmailParams,
): Promise<{ sent: boolean; recipients: string[]; reason?: string }> {
  if (params.transition.notifyByEmail !== true) {
    return { sent: false, recipients: [], reason: "disabled" };
  }

  const targets =
    Array.isArray(params.transition.notifyTargets) &&
    params.transition.notifyTargets.length > 0
      ? params.transition.notifyTargets.map(String)
      : ["requestor", "target_stage_roles"];

  const activeUsers = await db
    .select({
      id: users.id,
      email: users.email,
      role: users.role,
    })
    .from(users)
    .where(eq(users.status, "active"));

  const stages = Array.isArray(params.workflow.stages)
    ? (params.workflow.stages as Array<Record<string, unknown>>)
    : [];
  const transitions = Array.isArray(params.workflow.transitions)
    ? (params.workflow.transitions as Array<Record<string, unknown>>)
    : [];

  const targetStage = stages.find((s) => s.id === params.toStageId);
  const nextStageRoles = new Set<string>();
  for (const tr of transitions) {
    if (tr.from !== params.toStageId) continue;
    for (const r of transitionRoles(tr)) nextStageRoles.add(r);
  }

  const recipients = new Set<string>();
  for (const user of activeUsers) {
    if (!user.email) continue;
    const canonicalRole = mapInternalRole(user.role) ?? user.role;
    if (targets.includes("requestor") && user.id === params.createdById) {
      recipients.add(user.email);
    }
    if (
      targets.includes("department_head") &&
      params.departmentHeadUserId &&
      user.id === params.departmentHeadUserId
    ) {
      recipients.add(user.email);
    }
    if (
      targets.includes("assigned_user") &&
      typeof targetStage?.assignedUserId === "string" &&
      user.id === targetStage.assignedUserId
    ) {
      recipients.add(user.email);
    }
    if (
      targets.includes("target_stage_roles") &&
      (nextStageRoles.has(canonicalRole) || nextStageRoles.has(user.role))
    ) {
      recipients.add(user.email);
    }
  }

  const recipientList = Array.from(recipients);
  const subject = renderWorkflowEmailSubject(
    params.transition.emailSubjectTemplate,
    {
      submissionNumber: params.submissionNumber,
      formName: params.formName,
      fromStage: params.fromStageLabel,
      toStage: params.toStageLabel,
      actorName: params.actorName,
      status: params.statusCategory,
    },
  );

  if (!mailer || recipientList.length === 0) {
    logger.info(
      {
        submissionNumber: params.submissionNumber,
        toStageId: params.toStageId,
        recipientsCount: recipientList.length,
        smtpConfigured: Boolean(mailer),
      },
      "[WorkflowNotification] Transition notification skipped (SMTP unconfigured or no recipients)",
    );
    return {
      sent: false,
      recipients: recipientList,
      reason: !mailer ? "smtp_not_configured" : "no_recipients",
    };
  }

  const detailUrl = `${config.frontendOrigin}/${
    params.formKey === "tsrf"
      ? `tsrf/${params.submissionId}`
      : `forms/${params.formKey}/submissions/${params.submissionId}`
  }`;

  const textLines = [
    `Form: ${params.formName}`,
    `Reference #: ${params.submissionNumber}`,
    `Stage Transition: ${params.fromStageLabel} → ${params.toStageLabel}`,
    `Status: ${params.statusCategory}`,
    `Updated by: ${params.actorName} (${params.actorRole})`,
    ...(params.comment ? [`Remarks: ${params.comment}`] : []),
    "",
    `View submission: ${detailUrl}`,
  ];

  try {
    await mailer.sendMail({
      from: config.smtpFrom,
      to: recipientList.join(", "),
      subject,
      text: textLines.join("\n"),
    });
    return { sent: true, recipients: recipientList };
  } catch (error) {
    logger.error(
      {
        error,
        submissionNumber: params.submissionNumber,
        toStageId: params.toStageId,
      },
      "[WorkflowNotification] Failed to send transition email",
    );
    return { sent: false, recipients: recipientList, reason: "send_failed" };
  }
}

