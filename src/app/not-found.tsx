import { SearchX } from "lucide-react";
import Link from "next/link";
import { StatusPage } from "@/components/workspace/status-page";

export default function NotFound() {
  return (
    <StatusPage
      icon={SearchX}
      title="Not found"
      action={
        <Link href="/" className="btn btn-secondary">
          Back to projects
        </Link>
      }
    >
      This page does not exist, or you do not have access to it. If a colleague shared a link, it may
      belong to another organization&rsquo;s project.
    </StatusPage>
  );
}
