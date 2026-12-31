import { existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import { defineConfig } from "vitest/config";
import { BaseSequencer, type TestSpecification } from "vitest/node";

// Measured fallback durations (ms) for heavy-tail scheduling when no dynamic timings-manifest.json is present.
const STATIC_HEAVY_WEIGHTS_MS: Record<string, number> = {
  "evaluation-integrity.test.ts": 15_000,
  "retrieval-and-learning-integrity.test.ts": 16_040,
  "hardening-closure.test.ts": 10_290,
  "pg1-d-env-equivalence.test.ts": 9_820,
  "channels.test.ts": 8_620,
  "calibration-and-replay.test.ts": 7_760,
  "acp.test.ts": 6_190,
  "originals-and-partitioned-replay.test.ts": 5_390,
  "native-room.test.ts": 5_260,
  "b2-worktree-isolation.test.ts": 4_780,
  "c1-privacy-trust-recovery-w5.test.ts": 4_600,
  "v1-1-1-closure.test.ts": 4_500,
  "wave2-adversarial-closure.test.ts": 4_300,
  "wave3-adversarial-closure.test.ts": 4_100,
  "b2-aside-handoff-audit.test.ts": 3_800,
  "recovery.test.ts": 3_600,
  "modules.test.ts": 3_400,
};

function loadDynamicTimingsMs(): Record<string, number> {
  const manifestPath = process.env.KEELBAY_VITEST_TIMINGS_MANIFEST?.trim();
  if (!manifestPath || !existsSync(manifestPath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as { files?: Record<string, number> };
    return parsed?.files && typeof parsed.files === "object" ? parsed.files : {};
  } catch {
    return {};
  }
}

class HeavyFirstSequencer extends BaseSequencer {
  async sort(files: TestSpecification[]) {
    const dynamic = loadDynamicTimingsMs();
    const weightOf = (spec: TestSpecification) => {
      const name = basename(spec.moduleId);
      const dyn = dynamic[spec.moduleId] ?? dynamic[name];
      if (typeof dyn === "number" && Number.isFinite(dyn) && dyn >= 0) return dyn;
      return STATIC_HEAVY_WEIGHTS_MS[name] ?? 500;
    };
    return [...files].sort(
      (a, b) => weightOf(b) - weightOf(a) || a.moduleId.localeCompare(b.moduleId),
    );
  }
}

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    testTimeout: 20000,
    // Bound concurrent SQLite WAL (PRAGMA synchronous=FULL) + loopback MCP workers so default
    // `npm test` stays deterministic without disk F_FULLFSYNC starvation on high-core hosts.
    maxWorkers: 4,
    sequence: {
      sequencer: HeavyFirstSequencer,
    },
  },
});
