/**
 * Server-derived tenant and actor context. Domain services take an Actor and
 * never accept an org ID from request input.
 */
export interface Actor {
  orgId: string;
  userId: string;
  role: "admin" | "buyer";
  displayName: string;
  orgName: string;
}
