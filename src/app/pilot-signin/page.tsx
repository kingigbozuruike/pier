import { redirect } from "next/navigation";

/**
 * The pilot sign-in is not a page: the shell shows it in place when the pilot is configured, and
 * everything else stays closed. A link to this route therefore lands on Projects with the reason
 * instead of a bare 404.
 */
export default function PilotSignInPage() {
  redirect("/");
}
