import { toolDescription } from "./intents.js";
/** Identity with inference: the handler's input is typed from the input schema. */
export function defineOperation(operation) {
    return operation;
}
/** Check a catalog once and freeze it. Throws on a bad or duplicate name, or an unknown positional argument. */
export function defineCatalog(source, operations) {
    const problems = catalogProblems(source, operations);
    if (problems.length)
        throw new Error(`Catalog "${source}":\n${problems.join("\n")}`);
    return Object.freeze({ source, operations: Object.freeze([...operations]) });
}
export function findOperation(catalog, name) {
    const ops = catalog.operations;
    for (let i = 0; i < ops.length; i += 1) {
        const op = ops[i];
        if (op.name === name)
            return op;
    }
    return undefined;
}
/** What a host can run: a Worker has no filesystem, so it drops the Operations that need one. */
export function operationsFor(catalog, host) {
    return catalog.operations.filter((operation) => host.filesystem || !operation.needsLocalFilesystem);
}
export class OperationInputError extends Error {
    operation;
    issues;
    constructor(operation, issues, what = "input") {
        super(`Invalid ${what} for ${operation}: ${issues.map(describeIssue).join("; ")}`);
        this.name = "OperationInputError";
        this.operation = operation;
        this.issues = issues;
    }
}
/** Validate the input, run the handler, and validate the output when the Operation declares one. */
export async function runOperation(operation, context, input = {}) {
    const parsed = await validate(operation.input, input);
    if (parsed.issues)
        throw new OperationInputError(operation.name, parsed.issues);
    const result = await operation.run(context, parsed.value);
    if (!operation.output)
        return result;
    const checked = await validate(operation.output, result);
    if (checked.issues)
        throw new OperationInputError(operation.name, checked.issues, "output");
    return checked.value;
}
/** cli-kit's Intent for each Operation, for renderSkill and checkIntentCommands. */
export function operationIntents(operations) {
    return operations.map((operation) => ({
        tool: operation.name,
        when: operation.when,
        what: operation.what,
        ...(operation.command === undefined ? {} : { command: operation.command }),
        ...(operation.instead === undefined ? {} : { instead: operation.instead }),
        ...(operation.refs === undefined ? {} : { refs: operation.refs }),
        ...(operation.then === undefined ? {} : { then: operation.then }),
        ...(operation.cost === undefined ? {} : { cost: operation.cost }),
    }));
}
/**
 * The MCP tool for an Operation, as JSON Schema: what tools/list returns. `prefix` namespaces it
 * when several catalogs share one server, e.g. "moodle_" gives "moodle_due".
 */
export function toolDefinition(operation, options = {}) {
    const target = options.target ?? "draft-2020-12";
    const destructive = Boolean(operation.destructive);
    const rawInput = jsonSchema(operation.input, "input", target);
    const inputSchema = options.omitSchemaUrl ? omitRootSchemaUrl(rawInput) : rawInput;
    const outputSchema = operation.output && options.includeOutputSchema !== false
        ? (options.omitSchemaUrl ? omitRootSchemaUrl(jsonSchema(operation.output, "output", target)) : jsonSchema(operation.output, "output", target))
        : undefined;
    return {
        name: `${options.prefix ?? ""}${operation.name}`,
        ...(operation.title === undefined ? {} : { title: operation.title }),
        description: operation.description ?? toolDescription(operation),
        inputSchema,
        ...(outputSchema ? { outputSchema } : {}),
        annotations: {
            readOnlyHint: !operation.mutates && !destructive,
            destructiveHint: destructive,
            idempotentHint: operation.idempotent ?? !operation.mutates,
            openWorldHint: options.openWorld ?? false,
        },
    };
}
function omitRootSchemaUrl(schema) {
    if (!Object.hasOwn(schema, "$schema"))
        return schema;
    const out = {};
    for (const key of Object.keys(schema)) {
        if (key === "$schema")
            continue;
        Object.defineProperty(out, key, { value: schema[key], enumerable: true, configurable: true, writable: true });
    }
    return out;
}
/** The JSON Schema of an Operation's input or output. Throws when the schema library offers none. */
export function jsonSchema(schema, side, target = "draft-2020-12") {
    const convert = schema["~standard"].jsonSchema;
    if (!convert)
        throw new Error(`The ${schema["~standard"].vendor} schema does not implement Standard JSON Schema.`);
    return convert[side]({ target });
}
async function validate(schema, value) {
    return schema["~standard"].validate(value);
}
function describeIssue(issue) {
    const path = (issue.path ?? []).map((part) => String(typeof part === "object" ? part.key : part)).join(".");
    return path ? `${path}: ${issue.message}` : issue.message;
}
const NAME = /^[a-z][a-z0-9_]*$/;
function catalogProblems(source, operations) {
    const problems = [];
    if (!/^[a-z][a-z0-9-]*$/.test(source))
        problems.push(`source "${source}" must be lower-case letters, digits and hyphens`);
    const seen = new Set();
    for (const operation of operations) {
        if (!NAME.test(operation.name))
            problems.push(`${operation.name}: names are snake_case`);
        if (seen.has(operation.name))
            problems.push(`${operation.name}: duplicate name`);
        seen.add(operation.name);
        if (operation.destructive && !operation.mutates)
            problems.push(`${operation.name}: destructive but not mutates`);
        if (operation.args?.length) {
            const convert = operation.input["~standard"].jsonSchema;
            const properties = convert ? (jsonSchema(operation.input, "input", "draft-2020-12").properties ?? {}) : undefined;
            for (const arg of operation.args) {
                if (properties && !Object.hasOwn(properties, arg))
                    problems.push(`${operation.name}: argument "${arg}" is not an input property`);
            }
        }
    }
    return problems;
}
