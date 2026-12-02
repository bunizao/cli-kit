import { Command, Option } from "commander";
import { toolDescription } from "./intents.js";
import { mutating } from "./program.js";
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
    return catalog.operations.find((operation) => operation.name === name);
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
    return {
        name: `${options.prefix ?? ""}${operation.name}`,
        ...(operation.title === undefined ? {} : { title: operation.title }),
        description: toolDescription(operation),
        inputSchema: jsonSchema(operation.input, "input", target),
        ...(operation.output ? { outputSchema: jsonSchema(operation.output, "output", target) } : {}),
        annotations: {
            readOnlyHint: !operation.mutates && !destructive,
            destructiveHint: destructive,
            idempotentHint: operation.idempotent ?? !operation.mutates,
            openWorldHint: options.openWorld ?? false,
        },
    };
}
/** The JSON Schema of an Operation's input or output. Throws when the schema library offers none. */
export function jsonSchema(schema, side, target = "draft-2020-12") {
    const convert = schema["~standard"].jsonSchema;
    if (!convert)
        throw new Error(`The ${schema["~standard"].vendor} schema does not implement Standard JSON Schema.`);
    return convert[side]({ target });
}
/**
 * A commander command for an Operation, generated from its input schema: `args` become positional
 * arguments and every other top-level property an option. Booleans are flags, numbers are parsed,
 * arrays take several values. Validation stays with the schema, in runOperation.
 */
export function operationCommand(operation, options) {
    const schema = jsonSchema(operation.input, "input");
    const properties = (schema.properties ?? {});
    const required = new Set((schema.required ?? []));
    const positional = operation.args ?? [];
    const command = new Command(options.name ?? operation.name.replaceAll("_", "-")).description(operation.what);
    if (operation.mutates || operation.destructive)
        mutating(command);
    for (const name of positional) {
        const property = properties[name] ?? {};
        const variadic = isType(property, "array") ? "..." : "";
        const label = `${name}${variadic}`;
        command.argument(required.has(name) ? `<${label}>` : `[${label}]`, property.description ?? "");
    }
    const flags = new Map();
    for (const [name, property] of Object.entries(properties)) {
        if (positional.includes(name))
            continue;
        const flag = kebab(name);
        flags.set(camel(flag), name);
        const description = property.description ?? "";
        if (isType(property, "boolean") && !isType(property, "string")) {
            command.addOption(new Option(property.default === true ? `--no-${flag}` : `--${flag}`, description));
            continue;
        }
        const value = isType(property, "array") ? "<values...>" : "<value>";
        const option = new Option(`--${flag} ${value}`, description);
        if (property.enum)
            option.choices(property.enum.map(String));
        if (property.default !== undefined)
            option.default(property.default);
        if (required.has(name))
            option.makeOptionMandatory();
        const parse = parser(isType(property, "array") ? property.items ?? {} : property);
        if (parse && isType(property, "array")) {
            option.argParser((raw, previous) => [...(Array.isArray(previous) ? previous : []), parse(raw)]);
        }
        else if (parse) {
            option.argParser((raw) => parse(raw));
        }
        command.addOption(option);
    }
    command.action(async (...values) => {
        const self = values.at(-1);
        const input = {};
        positional.forEach((name, index) => {
            const value = values[index];
            if (value === undefined)
                return;
            const parse = parser(isType(properties[name] ?? {}, "array") ? properties[name]?.items ?? {} : properties[name] ?? {});
            input[name] = parse ? (Array.isArray(value) ? value.map((item) => parse(String(item))) : parse(String(value))) : value;
        });
        for (const [key, value] of Object.entries(self.opts())) {
            const name = flags.get(key);
            if (name !== undefined && value !== undefined)
                input[name] = value;
        }
        await options.action(input, operation, self);
    });
    return command;
}
function types(property) {
    const own = property.type === undefined ? [] : Array.isArray(property.type) ? [...property.type] : [property.type];
    return [...own, ...(property.anyOf ?? []).flatMap(types)];
}
function isType(property, type) {
    return types(property).some((candidate) => candidate === type || (type === "number" && candidate === "integer"));
}
// A reference such as `string | number` stays a string: the schema decides what an id looks like.
function parser(property) {
    if (isType(property, "string"))
        return undefined;
    if (isType(property, "number")) {
        return (raw) => {
            const value = Number(raw);
            return raw.trim() === "" || Number.isNaN(value) ? raw : value;
        };
    }
    return undefined;
}
function kebab(name) {
    return name.replace(/_/g, "-").replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();
}
function camel(flag) {
    return flag.replace(/-([a-z0-9])/g, (_, letter) => letter.toUpperCase());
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
            const properties = convert ? (convert.input({ target: "draft-2020-12" }).properties ?? {}) : undefined;
            for (const arg of operation.args) {
                if (properties && !Object.hasOwn(properties, arg))
                    problems.push(`${operation.name}: argument "${arg}" is not an input property`);
            }
        }
    }
    return problems;
}
