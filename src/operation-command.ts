import { Command, Option } from "commander";

import { jsonSchema, type Operation } from "./operations.js";
import { mutating } from "./program.js";

// The commander renderer for Operations, apart from ./operations so a Worker that imports the
// catalog never pulls in commander and its Node builtins.

export interface CommandOptions<Context, Output> {
  /** The command name; defaults to the Operation name with underscores as hyphens. */
  readonly name?: string;
  /** Called with the parsed, unvalidated input; usually ends in runOperation and printing. */
  readonly action: (input: Record<string, unknown>, operation: Operation<Context, any, Output>, command: Command) => unknown;
}

/**
 * A commander command for an Operation, generated from its input schema: `args` become positional
 * arguments and every other top-level property an option. Booleans are flags, numbers are parsed,
 * arrays take several values. Validation stays with the schema, in runOperation.
 */
export function operationCommand<Context, Output>(
  operation: Operation<Context, any, Output>,
  options: CommandOptions<Context, Output>,
): Command {
  const schema = jsonSchema(operation.input, "input");
  const properties = (schema.properties ?? {}) as Record<string, JsonProperty>;
  const required = new Set((schema.required ?? []) as string[]);
  const positional = operation.args ?? [];
  const positionalSet = new Set(positional);
  const positionalParsers: Array<((raw: string) => unknown) | undefined> = [];
  const command = new Command(options.name ?? operation.name.replaceAll("_", "-")).description(operation.what);
  if (operation.mutates || operation.destructive) mutating(command);

  for (const name of positional) {
    const property = properties[name] ?? {};
    const info = inspectProperty(property);
    const variadic = info.isArray ? "..." : "";
    const label = `${name}${variadic}`;
    command.argument(required.has(name) ? `<${label}>` : `[${label}]`, property.description ?? "");
    positionalParsers.push(parser(info.isArray ? inspectProperty(property.items ?? {}) : info));
  }

  const flags = new Map<string, string>();
  for (const [name, property] of Object.entries(properties)) {
    if (positionalSet.has(name)) continue;
    const flag = kebab(name);
    flags.set(camel(flag), name);
    const description = property.description ?? "";
    const info = inspectProperty(property);
    if (info.isBoolean && !info.isString) {
      command.addOption(new Option(property.default === true ? `--no-${flag}` : `--${flag}`, description));
      continue;
    }
    const value = info.isArray ? "<values...>" : "<value>";
    const option = new Option(`--${flag} ${value}`, description);
    if (property.enum) option.choices(property.enum.map(String));
    if (property.default !== undefined) option.default(property.default);
    if (required.has(name)) option.makeOptionMandatory();
    const parse = parser(info.isArray ? inspectProperty(property.items ?? {}) : info);
    if (parse && info.isArray) {
      option.argParser((raw: string, previous: unknown) => [...(Array.isArray(previous) ? previous : []), parse(raw)]);
    } else if (parse) {
      option.argParser((raw: string) => parse(raw));
    }
    command.addOption(option);
  }

  command.action(async (...values: unknown[]) => {
    const self = values.at(-1) as Command;
    const input: Record<string, unknown> = {};
    for (let index = 0; index < positional.length; index += 1) {
      const name = positional[index] as string;
      const value = values[index];
      if (value === undefined) continue;
      const parse = positionalParsers[index];
      input[name] = parse ? (Array.isArray(value) ? value.map((item) => parse(String(item))) : parse(String(value))) : value;
    }
    for (const [key, value] of Object.entries(self.opts())) {
      const name = flags.get(key);
      if (name !== undefined && value !== undefined) input[name] = value;
    }
    await options.action(input, operation, self);
  });
  return command;
}

interface JsonProperty {
  readonly type?: string | readonly string[];
  readonly anyOf?: readonly JsonProperty[];
  readonly enum?: readonly unknown[];
  readonly items?: JsonProperty;
  readonly default?: unknown;
  readonly description?: string;
}

interface TypeFlags {
  isArray: boolean;
  isBoolean: boolean;
  isString: boolean;
  isNumber: boolean;
}

function collectTypes(property: JsonProperty, flags: TypeFlags): void {
  const t = property.type;
  if (typeof t === "string") {
    if (t === "array") flags.isArray = true;
    else if (t === "boolean") flags.isBoolean = true;
    else if (t === "string") flags.isString = true;
    else if (t === "number" || t === "integer") flags.isNumber = true;
  } else if (Array.isArray(t)) {
    for (let i = 0; i < t.length; i += 1) {
      const candidate = t[i];
      if (candidate === "array") flags.isArray = true;
      else if (candidate === "boolean") flags.isBoolean = true;
      else if (candidate === "string") flags.isString = true;
      else if (candidate === "number" || candidate === "integer") flags.isNumber = true;
    }
  }
  const anyOf = property.anyOf;
  if (anyOf) {
    for (let i = 0; i < anyOf.length; i += 1) collectTypes(anyOf[i] as JsonProperty, flags);
  }
}

function inspectProperty(property: JsonProperty): TypeFlags {
  const flags: TypeFlags = { isArray: false, isBoolean: false, isString: false, isNumber: false };
  collectTypes(property, flags);
  return flags;
}

const parseNumber = (raw: string): unknown => {
  const value = Number(raw);
  return raw.trim() === "" || Number.isNaN(value) ? raw : value;
};

// A reference such as `string | number` stays a string: the schema decides what an id looks like.
function parser(flags: TypeFlags): ((raw: string) => unknown) | undefined {
  if (flags.isString) return undefined;
  return flags.isNumber ? parseNumber : undefined;
}

function kebab(name: string): string {
  return name.replace(/_/g, "-").replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();
}

function camel(flag: string): string {
  return flag.replace(/-([a-z0-9])/g, (_, letter: string) => letter.toUpperCase());
}
