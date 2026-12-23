"use strict";
/** Shared types for Plugpass. */
Object.defineProperty(exports, "__esModule", { value: true });
exports.ToolError = exports.PLUGPASS_VERSION = void 0;
exports.PLUGPASS_VERSION = "0.1.6";
/**
 * A condition that means the check itself could not be run (bad arguments,
 * missing/invalid config, command not found). Maps to exit code 2.
 */
class ToolError extends Error {
}
exports.ToolError = ToolError;
