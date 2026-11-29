import { fauxProvider } from "@earendil-works/pi-ai";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export default function (pi: ExtensionAPI) {
  pi.registerProvider(fauxProvider({ provider: "fixture-tool" }).provider);
  pi.registerTool(
    defineTool({
      name: "read_file",
      label: "Read file",
      description: "Reads a file.",
      parameters: Type.Object({ path: Type.String() }),
      execute: async () => ({ content: [], details: {} }),
    }),
  );
}
