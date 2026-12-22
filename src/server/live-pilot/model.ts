import type { AnthropicMessages } from "../gc-intake/model-interpretation";
import { anthropicMessages } from "../model/anthropic";

/**
 * The interpretation Pier runs for the pilot. A live run uses the configured Anthropic key behind the
 * model gate; a fixture run replays the transcripts beside the mailbox instead, so the same code path
 * can be exercised without a provider call. Nothing else chooses a model.
 */
export interface PilotModel {
  enabled: boolean;
  reason: string;
  provider?: AnthropicMessages;
}

export function pilotModel(options: { offline: boolean; allowed: boolean; reason: string }): PilotModel {
  if (options.offline) {
    const dir = `${process.env.PIER_PILOT_FIXTURE_DIR?.trim() || "tests/fixtures/live-pilot"}/model`;
    return {
      enabled: true, reason: "",
      // Loaded lazily so a live run never carries the fixture reader.
      provider: { kind: "anthropic-messages",
        messages: async (request) => (await import("./offline-model")).fixtureModel(dir).messages(request) },
    };
  }
  if (!options.allowed) return { enabled: false, reason: options.reason };
  const key = process.env.ANTHROPIC_API_KEY?.trim() ?? "";
  if (!key) return { enabled: false, reason: "Pier has no model key configured." };
  return { enabled: true, reason: "", provider: anthropicMessages(key) };
}

/**
 * The same model, and a way to ask afterwards whether it was called. A step that failed before the model
 * was reached cost nothing and can simply be tried again; one that failed after it has been paid for, and
 * only that kind counts against a message's small fixed number of tries.
 */
export function countModelCalls(model: PilotModel) {
  let calls = 0;
  const provider = model.provider
    ? { ...model.provider, messages: (request: Parameters<AnthropicMessages["messages"]>[0]) => {
      calls += 1;
      return model.provider!.messages(request);
    } } as AnthropicMessages
    : undefined;
  return { model: { ...model, provider } as PilotModel, called: () => calls > 0 };
}
