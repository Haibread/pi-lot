import { fauxProvider } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  pi.registerProvider(fauxProvider({ provider: "fixture-mcp" }).provider);
  pi.registerMcpServer("docs", { url: "https://mcp.example.org/docs" });
}
