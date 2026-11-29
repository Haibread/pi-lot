import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  discoverAndLoadExtensions,
  type Extension,
  type ModelRuntime,
} from "@earendil-works/pi-coding-agent";

export interface ProviderPackage {
  name: string;
  version: string;
}

export interface ProviderExtension {
  path: string;
  package: ProviderPackage | null;
  providers: string[];
  ignoredEvents: string[];
}

/** The pi-claude-bridge release the hub's isolation of Claude Code is checked against. */
export const CHECKED_BRIDGE: ProviderPackage = { name: "pi-claude-bridge", version: "0.13.0" };

export function isUncheckedBridge(extension: ProviderExtension): boolean {
  return (
    extension.package?.name === CHECKED_BRIDGE.name &&
    extension.package.version !== CHECKED_BRIDGE.version
  );
}

function packageOf(modulePath: string): ProviderPackage | null {
  for (let dir = dirname(modulePath); ; dir = dirname(dir)) {
    const manifest = join(dir, "package.json");
    if (existsSync(manifest)) {
      const { name, version } = JSON.parse(readFileSync(manifest, "utf8"));
      return typeof name === "string" && typeof version === "string" ? { name, version } : null;
    }
    if (dirname(dir) === dir) {
      return null;
    }
  }
}

export type ProviderExtensionsResult =
  | { ok: true; value: ProviderExtension[] }
  | { ok: false; error: string };

function registeredBeyondProviders(extension: Extension): string[] {
  const named = (kind: string, names: Iterable<string>) =>
    [...names].map((name) => `${kind} ${name}`);
  return [
    ...named("tool", extension.tools.keys()),
    ...named("command", extension.commands.keys()),
    ...named("flag", extension.flags.keys()),
    ...named("shortcut", extension.shortcuts.keys()),
    ...named("message renderer", extension.messageRenderers.keys()),
    ...named("entry renderer", extension.entryRenderers?.keys() ?? []),
    ...(extension.toolRenderers?.length ? ["a tool renderer"] : []),
    ...(extension.markdownTransformer ? ["a Markdown transformer"] : []),
  ];
}

/**
 * Loads pi extension modules for the providers they register, into `modelRuntime`. An extension that
 * registers anything else the hub's session would see is refused; its event handlers are never connected.
 */
export async function loadProviderExtensions(
  paths: string[],
  modelRuntime: ModelRuntime,
  emptyDir: string,
): Promise<ProviderExtensionsResult> {
  if (paths.length === 0) {
    return { ok: true, value: [] };
  }
  // With an empty cwd and agent directory, nothing is discovered besides the paths given.
  const loaded = await discoverAndLoadExtensions(paths, emptyDir, emptyDir);
  const [failure] = loaded.errors;
  if (failure) {
    return { ok: false, error: `${failure.path}: ${failure.error}` };
  }
  const { runtime } = loaded;
  const value: ProviderExtension[] = [];
  for (const extension of loaded.extensions) {
    const extras = [
      ...registeredBeyondProviders(extension),
      ...runtime.mcpServers
        .list()
        .filter((server) => server.extensionPath === extension.path)
        .map((server) => `MCP server ${server.name}`),
    ];
    if (extras.length > 0) {
      return {
        ok: false,
        error: `${extension.path} registers ${extras.join(", ")}: the hub takes providers only`,
      };
    }
    const providers = [
      ...runtime.pendingProviderRegistrations
        .filter((registration) => registration.extensionPath === extension.path)
        .map((registration) => registration.name),
      ...runtime.pendingNativeProviderRegistrations
        .filter((registration) => registration.extensionPath === extension.path)
        .map((registration) => registration.provider.id),
      ...runtime.pendingVirtualModelRegistrations
        .filter((registration) => registration.extensionPath === extension.path)
        .map(({ definition }) => `${definition.provider}/${definition.id}`),
    ];
    if (providers.length === 0) {
      return { ok: false, error: `${extension.path} registers no provider` };
    }
    value.push({
      path: extension.path,
      package: packageOf(extension.resolvedPath),
      providers,
      ignoredEvents: [...extension.handlers.keys()],
    });
  }
  try {
    for (const { name, config } of runtime.pendingProviderRegistrations) {
      modelRuntime.registerProvider(name, config);
    }
    for (const { provider } of runtime.pendingNativeProviderRegistrations) {
      modelRuntime.registerNativeProvider(provider);
    }
    for (const { definition } of runtime.pendingVirtualModelRegistrations) {
      modelRuntime.registerVirtualModel(definition);
    }
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
  await modelRuntime.refresh({ allowNetwork: false });
  return { ok: true, value };
}
