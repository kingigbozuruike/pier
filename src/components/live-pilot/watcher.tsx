"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { pilotTick } from "@/app/live-pilot/actions";

/**
 * The screen's own clock. It asks the server to take the next step — check the mailbox, read one
 * message, look up the market — and redraws when something changed. There is nothing here for a person
 * to press: a message that arrives is read within one interval, and a screen left open keeps up.
 */
const intervalMs = 15_000;

export function PilotWatcher() {
  const router = useRouter();
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      if (document.visibilityState === "visible") {
        try {
          const result = await pilotTick();
          if (live && result.changed) router.refresh();
        } catch {
          // A tick that cannot run leaves the screen as it is; the next one tries again.
        }
      }
      if (live) timer = setTimeout(tick, intervalMs);
    };
    void tick();
    const onVisible = () => {
      if (document.visibilityState === "visible" && live) {
        clearTimeout(timer);
        void tick();
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      live = false;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [router]);
  return null;
}
