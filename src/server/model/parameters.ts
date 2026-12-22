/**
 * The request parameters a model accepts. `inference_geo` pins where inference runs and is only
 * accepted by the newer models: sending it to a model that does not take it is a 400 for every call,
 * so each call site asks here instead of hard-coding the pair.
 */
const geoPinned = /^claude-(?:(?:opus|sonnet)-4-(?:[6-9]|\d{2})|(?:opus|sonnet|haiku)-[5-9])(?:-|$)/;

export function modelParameters(model: string): { service_tier: "standard_only"; inference_geo?: "global" } {
  return geoPinned.test(model) ? { service_tier: "standard_only", inference_geo: "global" }
    : { service_tier: "standard_only" };
}
