"use server";

import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import type { ActionState } from "@/server/action-state";
import {
  PILOT_SESSION_ADAPTER, PILOT_SESSION_COOKIE, PILOT_SESSION_TTL_MS, pilotOriginRefusal, pilotRequestAllowed,
  pilotSignInConfig, pilotSignInRefusal, redeemPilotPairingCode, revokePilotSession,
} from "@/server/auth/pilot-signin";
import { getConfig } from "@/server/config";
import { getPool } from "@/server/db/pool";

const refused = "Sign-in was refused. Use the loopback pilot address on this Mac and a fresh pairing code.";

/** Same-origin POST on the exact configured loopback origin only. */
export async function signInWithPairingCode(_previous: ActionState, form: FormData): Promise<ActionState> {
  const config = getConfig();
  if (config.mode !== "local" || config.sessionAdapter !== PILOT_SESSION_ADAPTER) {
    return { ok: false, message: refused };
  }
  let token: string;
  try {
    const pilot = pilotSignInConfig();
    const requestHeaders = await headers();
    if (!pilotRequestAllowed(pilot, (name) => requestHeaders.get(name))) {
      return { ok: false, message: pilotOriginRefusal };
    }
    const code = form.get("code");
    if (typeof code !== "string") return { ok: false, message: pilotSignInRefusal };
    token = await redeemPilotPairingCode(getPool(), pilot, code);
  } catch {
    return { ok: false, message: pilotSignInRefusal };
  }
  (await cookies()).set(PILOT_SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "strict",
    path: "/",
    maxAge: Math.floor(PILOT_SESSION_TTL_MS / 1000),
  });
  redirect("/");
}

export async function signOutOfPilot(): Promise<void> {
  const cookieStore = await cookies();
  const token = cookieStore.get(PILOT_SESSION_COOKIE)?.value;
  cookieStore.delete(PILOT_SESSION_COOKIE);
  if (token && getConfig().sessionAdapter === PILOT_SESSION_ADAPTER) {
    try {
      await revokePilotSession(getPool(), pilotSignInConfig(), token);
    } catch {
      // The cookie is already gone; an unreachable store still fails closed because no cookie remains.
    }
  }
  redirect("/");
}
