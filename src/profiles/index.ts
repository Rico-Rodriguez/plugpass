import type { HostProfile, ProfileRuleSet } from "../types";
import strictData from "./strict.json";
import claudeStyleData from "./claude-style.json";
import cursorStyleData from "./cursor-style.json";
import lenientData from "./lenient.json";

/**
 * The host behavior rule pack (SPEC §5 L5).
 *
 * Profiles are DATA — one JSON file per profile in this directory,
 * versioned and PR-able like a lint rule set. This module only loads and
 * validates them; the replay engine (engine.ts) judges live sessions
 * against whatever the data says. To change how a host is modelled, edit
 * the JSON, not the engine.
 */

const SEVERITIES = ["fail", "warn", "ignore"] as const;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function fail(file: string, problem: string): never {
  throw new Error(`invalid profile data in src/profiles/${file}: ${problem}`);
}

function validateProfile(data: unknown, file: string): HostProfile {
  if (!isRecord(data)) fail(file, "top level is not an object");
  const { name, version, description, rules } = data as Record<string, unknown>;
  if (typeof name !== "string" || name.length === 0) fail(file, "name is missing");
  if (typeof version !== "string" || version.length === 0) {
    fail(file, "version is missing");
  }
  if (typeof description !== "string" || description.length === 0) {
    fail(file, "description is missing");
  }
  if (!isRecord(rules)) fail(file, "rules is not an object");
  const r = rules as Record<string, unknown>;
  if (r.stdoutTolerance !== "fail" && r.stdoutTolerance !== "warn") {
    fail(file, `rules.stdoutTolerance must be "fail" or "warn"`);
  }
  if (
    typeof r.initTimeoutMs !== "number" ||
    !Number.isFinite(r.initTimeoutMs) ||
    r.initTimeoutMs <= 0
  ) {
    fail(file, "rules.initTimeoutMs must be a positive number");
  }
  for (const key of ["requireToolDescriptions", "requireDescribedProperties"] as const) {
    if (!SEVERITIES.includes(r[key] as (typeof SEVERITIES)[number])) {
      fail(file, `rules.${key} must be "fail", "warn", or "ignore"`);
    }
  }
  if (
    !Array.isArray(r.acceptedProtocolVersions) ||
    r.acceptedProtocolVersions.length === 0 ||
    r.acceptedProtocolVersions.some((v) => typeof v !== "string")
  ) {
    fail(file, "rules.acceptedProtocolVersions must be a non-empty string array");
  }
  return {
    name: name as string,
    version: version as string,
    description: description as string,
    rules: rules as unknown as ProfileRuleSet,
  };
}

/** Every shipped profile, in report order. */
export const ALL_PROFILES: HostProfile[] = [
  validateProfile(strictData, "strict.json"),
  validateProfile(claudeStyleData, "claude-style.json"),
  validateProfile(cursorStyleData, "cursor-style.json"),
  validateProfile(lenientData, "lenient.json"),
];

export const PROFILE_NAMES: string[] = ALL_PROFILES.map((p) => p.name);

export function getProfile(name: string): HostProfile | undefined {
  return ALL_PROFILES.find((p) => p.name === name);
}
