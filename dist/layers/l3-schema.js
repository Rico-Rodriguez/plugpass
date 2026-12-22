"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.MAX_ANYOF_BRANCHES = exports.MAX_SCHEMA_DEPTH = void 0;
exports.evaluateL3 = evaluateL3;
/**
 * L3 — tool schema sanity.
 *
 * Every finding is phrased as what a *model* will do with the schema,
 * not as schema pedantry (SPEC §5 L3). A model decides when to call a
 * tool from its description, and how to fill parameters from their
 * names + descriptions. Anything that leaves the model guessing is a
 * finding here, even if a strict JSON Schema validator would pass it.
 */
const VALID_TYPES = new Set([
    "string",
    "number",
    "integer",
    "boolean",
    "object",
    "array",
    "null",
]);
/** Parameter names that carry no meaning on their own. */
const GENERIC_PARAM_NAMES = new Set([
    "x",
    "y",
    "z",
    "data",
    "input",
    "value",
    "val",
    "param",
    "params",
    "arg",
    "args",
    "obj",
    "object",
    "item",
    "thing",
    "stuff",
    "info",
    "payload",
    "content",
    "text",
]);
/** Nesting deeper than this and models lose track of the shape. */
exports.MAX_SCHEMA_DEPTH = 4;
/** An anyOf with more branches than this is soup, not a choice. */
exports.MAX_ANYOF_BRANCHES = 3;
function isRecord(v) {
    return typeof v === "object" && v !== null && !Array.isArray(v);
}
function hasDescription(v) {
    return typeof v === "string" && v.trim().length > 0;
}
/** Depth of nested schema structure via properties/items/combinators. */
function schemaDepth(schema, seen = 0) {
    if (!isRecord(schema) || seen > 20)
        return 0;
    let max = 0;
    if (isRecord(schema.properties)) {
        for (const sub of Object.values(schema.properties)) {
            max = Math.max(max, schemaDepth(sub, seen + 1));
        }
    }
    if (schema.items !== undefined)
        max = Math.max(max, schemaDepth(schema.items, seen + 1));
    // Combinators are judged separately (anyOf soup), not as nesting depth:
    // a flat anyOf of scalars is not deep, however many branches it has.
    return 1 + max;
}
function countAnyOf(schema, seen = 0) {
    if (!isRecord(schema) || seen > 20)
        return { nodes: 0, maxBranches: 0 };
    let nodes = 0;
    let maxBranches = 0;
    if (Array.isArray(schema.anyOf)) {
        // Audit item #24: `anyOf: [X, {type: "null"}]` is the standard
        // nullable idiom, not soup. Null branches don't count, and an
        // anyOf with a single real branch is not a soup node at all.
        const realBranches = schema.anyOf.filter((b) => !(isRecord(b) && b.type === "null"));
        if (realBranches.length > 1) {
            nodes += 1;
            maxBranches = Math.max(maxBranches, realBranches.length);
        }
        for (const sub of schema.anyOf) {
            const r = countAnyOf(sub, seen + 1);
            nodes += r.nodes;
            maxBranches = Math.max(maxBranches, r.maxBranches);
        }
    }
    if (isRecord(schema.properties)) {
        for (const sub of Object.values(schema.properties)) {
            const r = countAnyOf(sub, seen + 1);
            nodes += r.nodes;
            maxBranches = Math.max(maxBranches, r.maxBranches);
        }
    }
    if (schema.items !== undefined) {
        const r = countAnyOf(schema.items, seen + 1);
        nodes += r.nodes;
        maxBranches = Math.max(maxBranches, r.maxBranches);
    }
    for (const key of ["oneOf", "allOf"]) {
        const arr = schema[key];
        if (Array.isArray(arr)) {
            for (const sub of arr) {
                const r = countAnyOf(sub, seen + 1);
                nodes += r.nodes;
                maxBranches = Math.max(maxBranches, r.maxBranches);
            }
        }
    }
    return { nodes, maxBranches };
}
/**
 * Lightweight JSON Schema validity check (no dependencies). Returns a
 * list of structural problems; empty means the schema is well-formed
 * enough for a host to parse. This is intentionally not a full draft
 * validator — it catches the shapes that break hosts and models.
 */
/** Resolve a local JSON Pointer ("", "/a/b") against the root schema. */
function resolvePointer(root, pointer) {
    if (pointer === "")
        return root;
    if (!pointer.startsWith("/"))
        return undefined;
    let cur = root;
    for (const rawSeg of pointer.slice(1).split("/")) {
        const seg = rawSeg.replace(/~1/g, "/").replace(/~0/g, "~");
        if (Array.isArray(cur)) {
            const i = Number(seg);
            if (!Number.isInteger(i) || i < 0 || i >= cur.length)
                return undefined;
            cur = cur[i];
        }
        else if (isRecord(cur) && seg in cur) {
            cur = cur[seg];
        }
        else {
            return undefined;
        }
    }
    return cur;
}
function validateSchema(schema, path, problems, ctx) {
    // Audit item #24: boolean schemas are valid JSON Schema — `true`
    // accepts anything, `false` accepts nothing. `items: true` used to be
    // reported as "not a schema object".
    if (typeof schema === "boolean")
        return;
    if (!isRecord(schema)) {
        problems.push(`${path} is not a schema object`);
        return;
    }
    if (schema.type !== undefined) {
        const types = Array.isArray(schema.type) ? schema.type : [schema.type];
        for (const t of types) {
            if (typeof t !== "string" || !VALID_TYPES.has(t)) {
                problems.push(`${path}.type ${JSON.stringify(t)} is not a valid JSON Schema type`);
            }
        }
    }
    // Audit item #24: $ref was never looked at, so a dangling reference
    // passed silently. Local refs must resolve (and their targets are
    // validated once); external refs cannot be resolved by a host at all.
    if (typeof schema.$ref === "string") {
        const ref = schema.$ref;
        if (ref.startsWith("#")) {
            const pointer = ref.slice(1);
            if (!ctx.validatedRefs.has(pointer)) {
                ctx.validatedRefs.add(pointer);
                const target = resolvePointer(ctx.root, pointer);
                if (target === undefined) {
                    problems.push(`${path}.$ref ${JSON.stringify(ref)} does not resolve to anything in this schema`);
                }
                else {
                    validateSchema(target, `${path}.$ref`, problems, ctx);
                }
            }
        }
        else {
            problems.push(`${path}.$ref ${JSON.stringify(ref)} points outside this schema — a host cannot resolve external references in a tool schema`);
        }
    }
    if (isRecord(schema.$defs)) {
        for (const [k, v] of Object.entries(schema.$defs)) {
            ctx.validatedRefs.add(`/$defs/${k.replace(/~/g, "~0").replace(/\//g, "~1")}`);
            validateSchema(v, `${path}.$defs.${k}`, problems, ctx);
        }
    }
    if (schema.properties !== undefined) {
        if (!isRecord(schema.properties)) {
            problems.push(`${path}.properties is not an object`);
        }
        else {
            for (const [k, v] of Object.entries(schema.properties)) {
                validateSchema(v, `${path}.properties.${k}`, problems, ctx);
            }
        }
    }
    if (schema.required !== undefined) {
        if (!Array.isArray(schema.required) || schema.required.some((r) => typeof r !== "string")) {
            problems.push(`${path}.required is not an array of strings`);
        }
        else {
            // Audit item #24: duplicate entries in required.
            const seen = new Set();
            for (const r of schema.required) {
                if (seen.has(r)) {
                    problems.push(`${path}.required lists ${JSON.stringify(r)} more than once`);
                }
                seen.add(r);
            }
            // Run 2 synthesis #6: a required entry that properties never
            // declares is a contract the model cannot satisfy — it will
            // invent the argument's shape or omit it and fail at runtime.
            // Only judged when properties is present to compare against; a
            // schema that composes its properties elsewhere (allOf, $ref)
            // is not second-guessed here.
            if (isRecord(schema.properties)) {
                for (const r of schema.required) {
                    if (!(r in schema.properties)) {
                        problems.push(`${path}.required lists ${JSON.stringify(r)} but ${path}.properties does not declare it — a model cannot fill a required argument the schema never describes`);
                    }
                }
            }
        }
    }
    if (schema.items !== undefined) {
        validateSchema(schema.items, `${path}.items`, problems, ctx);
    }
    for (const key of ["anyOf", "oneOf", "allOf"]) {
        const arr = schema[key];
        if (arr !== undefined) {
            if (!Array.isArray(arr) || arr.length === 0) {
                problems.push(`${path}.${key} is not a non-empty array of schemas`);
            }
            else {
                arr.forEach((sub, i) => validateSchema(sub, `${path}.${key}[${i}]`, problems, ctx));
            }
        }
    }
    if (schema.enum !== undefined) {
        if (!Array.isArray(schema.enum) || schema.enum.length === 0) {
            problems.push(`${path}.enum is not a non-empty array`);
        }
    }
    if (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== "boolean" && !isRecord(schema.additionalProperties)) {
        problems.push(`${path}.additionalProperties is neither a boolean nor a schema`);
    }
}
function checkParams(toolName, schema, path, findings, root, refChain = new Set()) {
    if (!isRecord(schema.properties))
        return;
    for (const [param, rawSub] of Object.entries(schema.properties)) {
        const raw = isRecord(rawSub) ? rawSub : {};
        // 0.1.5 audit F11: a parameter whose schema is composed via $ref
        // used to be judged as an undescribed parameter even when the
        // referenced definition carries the description (false positive),
        // and the referenced definition's own properties were never
        // walked (false negative). Resolve local refs — the referenced
        // schema supplies what the referring one omits; the referring
        // one's own keys win. Cycles are cut by refChain.
        let sub = raw;
        let chain = refChain;
        if (typeof raw.$ref === "string" &&
            raw.$ref.startsWith("#") &&
            !refChain.has(raw.$ref)) {
            const target = resolvePointer(root, raw.$ref.slice(1));
            if (isRecord(target)) {
                sub = { ...target, ...raw };
                chain = new Set([...refChain, raw.$ref]);
            }
        }
        const described = hasDescription(sub.description);
        const paramPath = path ? `${path}.${param}` : param;
        if (!described) {
            findings.push({
                tool: toolName,
                kind: "missing-parameter-description",
                parameter: param,
                message: `parameter "${paramPath}" has no description — the model will guess what to put in "${param}" from its name alone and will often guess wrong`,
            });
        }
        // Audit item #24: a single-letter parameter WITH a description
        // (the standard x/y coordinate shape) is fine — the model reads the
        // description. Only an undescribed single letter is a finding.
        if (param.length === 1 && !described) {
            findings.push({
                tool: toolName,
                kind: "single-letter-parameter",
                parameter: param,
                message: `parameter "${paramPath}" is a single letter with no description — the model has no way to know what "${param}" means and will fill it with a plausible guess instead of the right value`,
            });
        }
        else if (GENERIC_PARAM_NAMES.has(param.toLowerCase()) && !described) {
            findings.push({
                tool: toolName,
                kind: "generic-parameter-name",
                parameter: param,
                message: `parameter "${paramPath}" is a generic name with no description — the model cannot tell what "${param}" should contain and will improvise its format and content`,
            });
        }
        // Recurse into nested object properties.
        if (isRecord(sub.properties)) {
            checkParams(toolName, sub, paramPath, findings, root, chain);
        }
        if (isRecord(sub.items) && isRecord(sub.items.properties)) {
            checkParams(toolName, sub.items, `${paramPath}[]`, findings, root, chain);
        }
    }
}
/** Judge the tools returned by tools/list. Pure function — unit-testable. */
function evaluateL3(tools) {
    const base = { layer: "L3", label: "schema" };
    const findings = [];
    if (!Array.isArray(tools) || tools.length === 0) {
        return {
            ...base,
            ok: true,
            detail: "tools/list returned 0 tool(s) — no schemas to check",
            findings: [],
        };
    }
    for (const rawTool of tools) {
        const tool = isRecord(rawTool) ? rawTool : {};
        const toolName = typeof tool.name === "string" && tool.name.trim() ? tool.name : "(unnamed tool)";
        if (typeof tool.name !== "string" || tool.name.trim().length === 0) {
            findings.push({
                tool: toolName,
                kind: "missing-tool-name",
                message: `a tool has no name — the model cannot call a tool it cannot name, so this tool is dead weight`,
            });
        }
        if (!hasDescription(tool.description)) {
            findings.push({
                tool: toolName,
                kind: "missing-tool-description",
                message: `tool "${toolName}" has no description — the model guesses when to call this tool (and when not to), so it will be called at the wrong times or never`,
            });
        }
        const schema = tool.inputSchema;
        if (schema === undefined || schema === null) {
            findings.push({
                tool: toolName,
                kind: "missing-input-schema",
                message: `tool "${toolName}" has no inputSchema — the model has no contract for its arguments and will invent argument names and shapes`,
            });
            continue;
        }
        if (!isRecord(schema)) {
            findings.push({
                tool: toolName,
                kind: "invalid-json-schema",
                message: `tool "${toolName}" has an inputSchema that is not a JSON Schema object — hosts may reject the tool outright and the model never gets to use it`,
            });
            continue;
        }
        const problems = [];
        // Audit item #24: the root of a tool's inputSchema describes the
        // arguments OBJECT — any other root type is a contract error, and
        // so is a MISSING root type (FG-1): the MCP Tool contract requires
        // inputSchema to declare "type": "object"; a typeless schema admits
        // non-object arguments and strict hosts reject it.
        if (schema.type === undefined) {
            problems.push(`inputSchema.type is missing — a tool's inputSchema must declare "type": "object" for its arguments`);
        }
        else if (schema.type !== "object") {
            problems.push(`inputSchema.type is ${JSON.stringify(schema.type)} — a tool's inputSchema must describe an object of arguments`);
        }
        validateSchema(schema, "inputSchema", problems, {
            root: schema,
            validatedRefs: new Set(),
        });
        for (const problem of problems) {
            findings.push({
                tool: toolName,
                kind: "invalid-json-schema",
                message: `tool "${toolName}" has an invalid JSON Schema (${problem}) — strict hosts may drop the tool and the model will never see it`,
            });
        }
        checkParams(toolName, schema, "", findings, schema);
        // Audit item #24: depth counts nesting BELOW the root schema — the
        // root itself is the arguments object, not a level of nesting.
        const depth = schemaDepth(schema) - 1;
        if (depth > exports.MAX_SCHEMA_DEPTH) {
            findings.push({
                tool: toolName,
                kind: "pathological-nesting",
                message: `tool "${toolName}" nests its inputSchema ${depth} levels deep — the model will lose track of where values belong and will mis-nest or drop the inner fields`,
            });
        }
        const anyOf = countAnyOf(schema);
        if (anyOf.maxBranches > exports.MAX_ANYOF_BRANCHES || anyOf.nodes >= 3) {
            const branches = anyOf.maxBranches;
            findings.push({
                tool: toolName,
                kind: "anyof-soup",
                message: `tool "${toolName}" leans on anyOf soup (${anyOf.nodes} anyOf node(s), up to ${branches} branches in one) — the model cannot tell which shape is wanted and will pick a branch at random or blend them`,
            });
        }
    }
    // Duplicate tool names: hosts key tools by name, so two tools
    // sharing a name cannot both be reached, however clean each schema
    // is on its own. One finding per duplicated name.
    const nameCounts = new Map();
    for (const rawTool of tools) {
        if (!isRecord(rawTool))
            continue;
        if (typeof rawTool.name === "string" && rawTool.name.trim().length > 0) {
            nameCounts.set(rawTool.name, (nameCounts.get(rawTool.name) ?? 0) + 1);
        }
    }
    for (const [name, count] of nameCounts) {
        if (count > 1) {
            findings.push({
                tool: name,
                kind: "duplicate-tool-name",
                message: `hosts key tools by name, so all but one of the ${count} tools named "${name}" are unreachable — the model can never call them`,
            });
        }
    }
    if (findings.length === 0) {
        return {
            ...base,
            ok: true,
            detail: `${tools.length} tool(s) checked — every tool is described, every parameter is named and described, no pathological nesting or anyOf soup`,
            findings: [],
        };
    }
    const lines = findings.map((f) => `    - ${f.message}`);
    return {
        ...base,
        ok: false,
        detail: `${tools.length} tool(s) checked — ${findings.length} finding(s):\n${lines.join("\n")}`,
        findings,
    };
}
