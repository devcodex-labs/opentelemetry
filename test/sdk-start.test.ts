import { afterEach, describe, expect, it, vi } from "vitest";

import { shutdownOtelSdk } from "../src/core/sdk-start.js";
import { handOffPreloadShutdown, registerSdkShutdown, sdkRuntime } from "../src/core/sdk-runtime.js";

const SDK_RUNTIME_KEY = Symbol.for("vextjs-opentelemetry.v1.sdk-runtime");
const runtimeStore = globalThis as unknown as Record<symbol, unknown>;

describe("shutdownOtelSdk", () => {
  afterEach(() => {
    delete runtimeStore[SDK_RUNTIME_KEY];
  });

  it("is a no-op before the SDK is initialized", async () => {
    await expect(shutdownOtelSdk()).resolves.toBeUndefined();
  });

  it("shares one shutdown promise across repeated callers", async () => {
    const shutdown = vi.fn(async () => undefined);
    runtimeStore[SDK_RUNTIME_KEY] = {
      started: true,
      shutdown,
    };

    const first = shutdownOtelSdk();
    const second = shutdownOtelSdk();

    expect(first).toBe(second);
    await expect(Promise.all([first, second])).resolves.toEqual([
      undefined,
      undefined,
    ]);
    expect(shutdown).toHaveBeenCalledTimes(1);
  });

  it("lets a successful Vext setup drain before shutting down its automatic preload", async () => {
    const shutdown = vi.fn(async () => undefined);
    const register = vi.fn();
    const before = process.listenerCount("SIGTERM");
    sdkRuntime().started = true;
    registerSdkShutdown(shutdown, false, true);
    try {
      expect(process.listenerCount("SIGTERM")).toBe(before + 1);
      handOffPreloadShutdown(register);
      handOffPreloadShutdown(register);
      expect(process.listenerCount("SIGTERM")).toBe(before);
      expect(register).toHaveBeenCalledExactlyOnceWith(shutdownOtelSdk);
      expect(shutdown).not.toHaveBeenCalled();
      await register.mock.calls[0][0]();
      expect(shutdown).toHaveBeenCalledOnce();
    } finally {
      await shutdownOtelSdk();
    }
  });
});
