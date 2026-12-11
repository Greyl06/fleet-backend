import { mapInternalRole } from "../auth/abilities.js";

/** Canonical role groups every workflow may always reference. */
export const WORKFLOW_ROLE_GROUPS: ReadonlySet<string> = new Set([
  "admin",
  "fleet_team",
  "procurement",
  "finance",
  "approver",
  "executive_approver",
  "department_requester",
]);

/**
 * Roles a workflow may reference: the canonical groups plus every system role
 * key (from the roles table) that resolves to a role able to sign in.
 */
export function buildAllowedWorkflowRoles(
  systemRoleKeys: Iterable<string>,
): Set<string> {
  const allowed = new Set(WORKFLOW_ROLE_GROUPS);
  for (const key of systemRoleKeys) {
    if (typeof key === "string" && key && mapInternalRole(key) !== null)
      allowed.add(key);
  }
  return allowed;
}

/** Reads a transition's role list, accepting the legacy single `role` field. */
export function transitionRoles(transition: Record<string, unknown>): string[] {
  const raw = Array.isArray(transition.roles)
    ? transition.roles
    : typeof transition.role === "string"
      ? [transition.role]
      : [];
  return raw.filter((role): role is string => typeof role === "string");
}

/**
 * A user matches when the list names either their canonical role group
 * (e.g. "fleet_team") or their specific system role (e.g. "fleet_manager").
 */
export function userMatchesRoles(
  user: { role: string; systemRole?: string } | undefined | null,
  roles: readonly string[],
): boolean {
  if (!user) return false;
  if (roles.includes(user.role)) return true;
  return Boolean(user.systemRole && roles.includes(user.systemRole));
}
