import { createDispatchOutboxJob, syntheticMailAdapter } from "../sourcing/outbox";
import { planSourcingRunJob } from "../sourcing/service";
import type { JobDefinitions } from "./jobs";

export const JOB_DEFINITIONS: JobDefinitions = {
  plan_sourcing_run: planSourcingRunJob,
  dispatch_outbox: createDispatchOutboxJob(syntheticMailAdapter),
};
