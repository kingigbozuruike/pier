import { IntakePage } from "./workspace";

export const metadata = { title: "Intake review" };

export default async function InboxPage({ searchParams }: { searchParams: Promise<{ inbox?: string }> }) {
  return <IntakePage focusInbox={(await searchParams).inbox === "1"} />;
}
