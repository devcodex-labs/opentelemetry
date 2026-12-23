import { resolveOtelConfig, resolvePackageOtelConfig } from "./core/config.js";
import { registerEsmInstrumentationHook } from "./core/esm-loader-hook.js";
import { isVextAutoPreload, resolvePreloadGate, shouldForcePreloadSdk } from "./core/preload-gate.js";

export async function preloadOtel(): Promise<void> {
  // Global switches are checked before package reads and before registering
  // the process-wide ESM loader. The early-only switch leaves setup available.
  if (resolvePreloadGate({}).disabled) return;
  const packageConfig = resolvePackageOtelConfig();
  if (resolvePreloadGate(packageConfig).disabled) return;

  const config = resolveOtelConfig(packageConfig);
  const forced = shouldForcePreloadSdk(config);
  const vextPreload = isVextAutoPreload();
  if (vextPreload && !forced) {
    // Keep the legacy loader-only CLI path. SDK and Provider start in setup.
    registerEsmInstrumentationHook();
    return;
  }
  if (config.invalidTarget) {
    console.warn("[vextjs-opentelemetry] unsupported export configuration");
  }
  if ((!config.endpoint.trim() || config.endpoint.trim() === "none") && !forced) {
    registerEsmInstrumentationHook();
    return;
  }
  registerEsmInstrumentationHook();
  const { startOtelSdk } = await import("./core/sdk-start.js");
  await startOtelSdk(config, { useSdkSampler: config.useSdkSampler, earlyGrpc: true, vextPreload });
}
