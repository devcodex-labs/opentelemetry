import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createFileSpanExporter } from "../src/core/exporter.js";

it("writes SDK parent span IDs and preserves legacy and root records", () => {
  const dir = mkdtempSync(join(tmpdir(), "otel-file-exporter-"));
  try {
    const done = vi.fn();
    createFileSpanExporter(dir).export([
      { name: "sdk-child", parentSpanContext: { spanId: "sdk-parent" } },
      { name: "legacy-child", parentSpanId: "legacy-parent" },
      { name: "root" },
    ], done);

    expect(done).toHaveBeenCalledExactlyOnceWith({ code: 0 });
    const records = readFileSync(join(dir, `traces.${process.pid}.jsonl`), "utf8")
      .trim().split("\n").map((line) => JSON.parse(line));
    expect(records).toEqual([
      { name: "sdk-child", parentSpanId: "sdk-parent" },
      { name: "legacy-child", parentSpanId: "legacy-parent" },
      { name: "root" },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
