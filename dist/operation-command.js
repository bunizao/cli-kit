import { Command, Option } from "commander";
import { jsonSchema } from "./operations.js";
import { mutating } from "./program.js";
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
