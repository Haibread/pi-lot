import { fauxProvider } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  pi.registerProvider(fauxProvider({ provider: "fixture-shortcut" }).provider);
  pi.registerShortcut("ctrl+shift+y", { description: "Does something.", handler: async () => {} });
}
