import { planSourcingRunJob } from "../sourcing/service";
import type { JobDefinitions } from "./jobs";

export const JOB_DEFINITIONS: JobDefinitions = {
  plan_sourcing_run: planSourcingRunJob,
};
