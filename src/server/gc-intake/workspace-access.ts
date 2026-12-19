import type { Actor } from "../actor";

/**
 * The workspace screen and its CSV export share one gate: the local synthetic demo
 * for an org admin. The read model still enforces project access on its own.
 */
export function canViewGcWorkspace(actor: Actor | null, mode: string): actor is Actor {
  return !!actor && actor.role === "admin" && mode === "local";
}
