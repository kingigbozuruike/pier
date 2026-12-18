import { IntakePage } from "../workspace";

export const metadata = { title: "Intake review" };

export default async function ReviewPage({ params, searchParams }: {
  params: Promise<{ intakeId: string }>; searchParams: Promise<{ recorded?: string }>;
}) {
  const [{ intakeId }, query] = await Promise.all([params, searchParams]);
  return <IntakePage selected={intakeId} recorded={query.recorded === "1"} />;
}
