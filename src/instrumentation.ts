// Optional explicit preload, also discovered through package.json vext.preload.
import { preloadOtel } from "./instrumentation-main.js";

try {
  await preloadOtel();
} catch {
  console.warn("[vextjs-opentelemetry] preload SDK initialization failed");
}
