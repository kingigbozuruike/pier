import { redirect } from "next/navigation";

/** Native denial document; Next's render-error shell requires JavaScript. */
export function nativeNotFound(): never {
  redirect("/not-found");
}
