import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// The provider-config form of registerProvider, as pi-claude-bridge calls it.
export default function (pi: ExtensionAPI) {
  const faux = fauxProvider({ api: "legacy-api", models: [{ id: "echo" }] });
  faux.setResponses([fauxAssistantMessage("pong")]);
  const [model] = faux.models;
  pi.registerProvider("legacy", {
    baseUrl: "legacy",
    apiKey: "not-used",
    api: "legacy-api",
    models: [
      {
        id: "echo",
        name: "Echo",
        reasoning: false,
        input: ["text"],
        cost: model.cost,
        contextWindow: model.contextWindow,
        maxTokens: model.maxTokens,
      },
    ],
    streamSimple: (requested, context, options) =>
      faux.provider.streamSimple(requested, context, options),
  });
}
