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
