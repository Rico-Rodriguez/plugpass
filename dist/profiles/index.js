"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.PROFILE_NAMES = exports.ALL_PROFILES = void 0;
exports.getProfile = getProfile;
const strict_json_1 = __importDefault(require("./strict.json"));
const claude_style_json_1 = __importDefault(require("./claude-style.json"));
const cursor_style_json_1 = __importDefault(require("./cursor-style.json"));
const lenient_json_1 = __importDefault(require("./lenient.json"));
/**
 * The host behavior rule pack (SPEC §5 L5).
 *
 * Profiles are DATA — one JSON file per profile in this directory,
 * versioned and PR-able like a lint rule set. This module only loads and
 * validates them; the replay engine (engine.ts) judges live sessions
 * against whatever the data says. To change how a host is modelled, edit
 * the JSON, not the engine.
 */
const SEVERITIES = ["fail", "warn", "ignore"];
function isRecord(v) {
    return typeof v === "object" && v !== null && !Array.isArray(v);
}
function fail(file, problem) {
    throw new Error(`invalid profile data in src/profiles/${file}: ${problem}`);
}
function validateProfile(data, file) {
    if (!isRecord(data))
        fail(file, "top level is not an object");
    const { name, version, description, rules } = data;
    if (typeof name !== "string" || name.length === 0)
        fail(file, "name is missing");
    if (typeof version !== "string" || version.length === 0) {
        fail(file, "version is missing");
    }
    if (typeof description !== "string" || description.length === 0) {
        fail(file, "description is missing");
    }
    if (!isRecord(rules))
        fail(file, "rules is not an object");
    const r = rules;
    if (r.stdoutTolerance !== "fail" && r.stdoutTolerance !== "warn") {
        fail(file, `rules.stdoutTolerance must be "fail" or "warn"`);
    }
    if (typeof r.initTimeoutMs !== "number" ||
        !Number.isFinite(r.initTimeoutMs) ||
        r.initTimeoutMs <= 0) {
        fail(file, "rules.initTimeoutMs must be a positive number");
    }
    for (const key of ["requireToolDescriptions", "requireDescribedProperties"]) {
        if (!SEVERITIES.includes(r[key])) {
            fail(file, `rules.${key} must be "fail", "warn", or "ignore"`);
        }
    }
    if (!Array.isArray(r.acceptedProtocolVersions) ||
        r.acceptedProtocolVersions.length === 0 ||
        r.acceptedProtocolVersions.some((v) => typeof v !== "string")) {
        fail(file, "rules.acceptedProtocolVersions must be a non-empty string array");
    }
    return {
        name: name,
        version: version,
        description: description,
        rules: rules,
    };
}
/** Every shipped profile, in report order. */
exports.ALL_PROFILES = [
    validateProfile(strict_json_1.default, "strict.json"),
    validateProfile(claude_style_json_1.default, "claude-style.json"),
    validateProfile(cursor_style_json_1.default, "cursor-style.json"),
    validateProfile(lenient_json_1.default, "lenient.json"),
];
exports.PROFILE_NAMES = exports.ALL_PROFILES.map((p) => p.name);
function getProfile(name) {
    return exports.ALL_PROFILES.find((p) => p.name === name);
}
