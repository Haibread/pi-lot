import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  const faux = fauxProvider({ provider: "fixture-bridge", models: [{ id: "echo" }] });
  faux.setResponses([fauxAssistantMessage("pong")]);
  pi.registerProvider(faux.provider);
  pi.on("before_agent_start", () => ({ systemPrompt: "Injected by an extension handler." }));
}
