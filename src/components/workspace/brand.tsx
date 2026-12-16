import { Anchor } from "lucide-react";
import Link from "next/link";

export function Brand({ workspace }: { workspace?: string }) {
  return (
    <Link href="/" className="flex min-w-0 items-center gap-2.5 rounded-lg pointer-coarse:min-h-11">
      <span className="grid size-7 shrink-0 place-items-center rounded-md bg-primary text-on-primary">
        <Anchor aria-hidden="true" className="size-4" strokeWidth={2.25} />
      </span>
      <span className="min-w-0 leading-tight">
        <span className="block text-sm font-semibold tracking-tight text-fg">Pier</span>
        {workspace ? <span title={workspace} className="line-clamp-2 text-xs text-muted">{workspace}</span> : null}
      </span>
    </Link>
  );
}
