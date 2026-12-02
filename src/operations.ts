import { Command, Option } from "commander";

import { toolDescription, type Intent } from "./intents.js";
import { mutating } from "./program.js";

/**
 * The schema contract an Operation's input and output use: Standard Schema for validation and
 * Standard JSON Schema for rendering. Zod 4, Valibot and ArkType all implement both, so cli-kit
 * takes no schema library of its own. Only the members cli-kit reads are spelled out here.
 */
export interface OperationSchema<Input = unknown, Output = Input> {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: string;
    readonly validate: (value: unknown) => SchemaResult<Output> | Promise<SchemaResult<Output>>;
    readonly types?: { readonly input: Input; readonly output: Output } | undefined;
    readonly jsonSchema?: {
      readonly input: (options: { readonly target: JsonSchemaTarget }) => Record<string, unknown>;
      readonly output: (options: { readonly target: JsonSchemaTarget }) => Record<string, unknown>;
    } | undefined;
  };
}

export type JsonSchemaTarget = "draft-2020-12" | "draft-07" | "openapi-3.0";

export type SchemaResult<Output> =
  | { readonly value: Output; readonly issues?: undefined }
  | { readonly issues: readonly SchemaIssue[] };

export interface SchemaIssue {
  readonly message: string;
  readonly path?: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }> | undefined;
}

/** The value a schema yields after parsing: what a handler receives. */
export type SchemaOutput<S> = S extends OperationSchema<unknown, infer O> ? O : never;

/**
 * One thing a source can do, described once. A CLI command, an MCP tool and a SKILL.md row all
 * render from it, and unicorn composes the catalogs of several sources into one registry. The
 * prose fields are an Intent's, so the skill table and tool descriptions read as before.
 */
export interface Operation<Context = any, Input = any, Output = any> extends Omit<Intent, "tool"> {
  /** snake_case and unique in its catalog; it is the MCP tool name. */
  readonly name: string;
  /** A short human title, e.g. "List courses". */
  readonly title?: string;
  readonly input: OperationSchema<unknown, Input>;
  /** Omitted when the result is not JSON, e.g. file bytes. */
  readonly output?: OperationSchema<unknown, Output>;
  /** Changes something upstream that other people can see, or that the user did not ask to read. */
  readonly mutates: boolean;
  /** The change cannot be undone from here: a final submission, a public post. Implies mutates. */
  readonly destructive?: boolean;
  /** Repeating the call with the same input leaves the source as one call did. */
  readonly idempotent?: boolean;
  /** Reads or writes local files, so it only exists on a host with a filesystem (a CLI, not a Worker). */
  readonly needsLocalFilesystem?: boolean;
  /** Input properties a command line takes as positional arguments, in order. */
  readonly args?: readonly string[];
  readonly run: (context: Context, input: Input) => Promise<Output>;
}

/** Identity with inference: the handler's input is typed from the input schema. */
export function defineOperation<Context, S extends OperationSchema<unknown, any>, Output = unknown>(
  operation: Omit<Operation<Context, SchemaOutput<S>, Output>, "input" | "run"> & {
    readonly input: S;
    readonly run: (context: Context, input: SchemaOutput<S>) => Promise<Output>;
  },
): Operation<Context, SchemaOutput<S>, Output> {
  return operation as Operation<Context, SchemaOutput<S>, Output>;
}

/** One source's Operations, e.g. everything moodle-cli/core can do. */
export interface Catalog<Context = any> {
  /** Lower-case source id, e.g. "moodle"; unicorn namespaces commands and tools with it. */
  readonly source: string;
  readonly operations: readonly Operation<Context>[];
}

/** Check a catalog once and freeze it. Throws on a bad or duplicate name, or an unknown positional argument. */
export function defineCatalog<Context>(source: string, operations: readonly Operation<Context>[]): Catalog<Context> {
  const problems = catalogProblems(source, operations);
  if (problems.length) throw new Error(`Catalog "${source}":\n${problems.join("\n")}`);
  return Object.freeze({ source, operations: Object.freeze([...operations]) });
}

export function findOperation<Context>(catalog: Catalog<Context>, name: string): Operation<Context> | undefined {
  return catalog.operations.find((operation) => operation.name === name);
}

/** What a host can run: a Worker has no filesystem, so it drops the Operations that need one. */
export function operationsFor<Context>(
  catalog: Catalog<Context>,
  host: { readonly filesystem: boolean },
): readonly Operation<Context>[] {
  return catalog.operations.filter((operation) => host.filesystem || !operation.needsLocalFilesystem);
}

export class OperationInputError extends Error {
  readonly operation: string;
  readonly issues: readonly SchemaIssue[];

  constructor(operation: string, issues: readonly SchemaIssue[], what = "input") {
    super(`Invalid ${what} for ${operation}: ${issues.map(describeIssue).join("; ")}`);
    this.name = "OperationInputError";
    this.operation = operation;
    this.issues = issues;
  }
}

/** Validate the input, run the handler, and validate the output when the Operation declares one. */
export async function runOperation<Context, Output>(
  operation: Operation<Context, any, Output>,
  context: Context,
  input: unknown = {},
): Promise<Output> {
  const parsed = await validate(operation.input, input);
  if (parsed.issues) throw new OperationInputError(operation.name, parsed.issues);
  const result = await operation.run(context, parsed.value);
  if (!operation.output) return result;
  const checked = await validate(operation.output, result);
  if (checked.issues) throw new OperationInputError(operation.name, checked.issues, "output");
  return checked.value;
}

/** cli-kit's Intent for each Operation, for renderSkill and checkIntentCommands. */
export function operationIntents(operations: readonly Operation[]): Intent[] {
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

export interface ToolDefinition {
  readonly name: string;
  readonly title?: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly outputSchema?: Record<string, unknown>;
  readonly annotations: {
    readonly readOnlyHint: boolean;
    readonly destructiveHint: boolean;
    readonly idempotentHint: boolean;
    readonly openWorldHint: boolean;
  };
}

/**
 * The MCP tool for an Operation, as JSON Schema: what tools/list returns. `prefix` namespaces it
 * when several catalogs share one server, e.g. "moodle_" gives "moodle_due".
 */
export function toolDefinition(
  operation: Operation,
  options: { readonly prefix?: string; readonly openWorld?: boolean; readonly target?: JsonSchemaTarget } = {},
): ToolDefinition {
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
export function jsonSchema(
  schema: OperationSchema,
  side: "input" | "output",
  target: JsonSchemaTarget = "draft-2020-12",
): Record<string, unknown> {
  const convert = schema["~standard"].jsonSchema;
  if (!convert) throw new Error(`The ${schema["~standard"].vendor} schema does not implement Standard JSON Schema.`);
  return convert[side]({ target });
}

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
  const command = new Command(options.name ?? operation.name.replaceAll("_", "-")).description(operation.what);
  if (operation.mutates || operation.destructive) mutating(command);

  for (const name of positional) {
    const property = properties[name] ?? {};
    const variadic = isType(property, "array") ? "..." : "";
    const label = `${name}${variadic}`;
    command.argument(required.has(name) ? `<${label}>` : `[${label}]`, property.description ?? "");
  }

  const flags = new Map<string, string>();
  for (const [name, property] of Object.entries(properties)) {
    if (positional.includes(name)) continue;
    const flag = kebab(name);
    flags.set(camel(flag), name);
    const description = property.description ?? "";
    if (isType(property, "boolean") && !isType(property, "string")) {
      command.addOption(new Option(property.default === true ? `--no-${flag}` : `--${flag}`, description));
      continue;
    }
    const value = isType(property, "array") ? "<values...>" : "<value>";
    const option = new Option(`--${flag} ${value}`, description);
    if (property.enum) option.choices(property.enum.map(String));
    if (property.default !== undefined) option.default(property.default);
    if (required.has(name)) option.makeOptionMandatory();
    const parse = parser(isType(property, "array") ? property.items ?? {} : property);
    if (parse && isType(property, "array")) {
      option.argParser((raw: string, previous: unknown) => [...(Array.isArray(previous) ? previous : []), parse(raw)]);
    } else if (parse) {
      option.argParser((raw: string) => parse(raw));
    }
    command.addOption(option);
  }

  command.action(async (...values: unknown[]) => {
    const self = values.at(-1) as Command;
    const input: Record<string, unknown> = {};
    positional.forEach((name, index) => {
      const value = values[index];
      if (value === undefined) return;
      const parse = parser(isType(properties[name] ?? {}, "array") ? properties[name]?.items ?? {} : properties[name] ?? {});
      input[name] = parse ? (Array.isArray(value) ? value.map((item) => parse(String(item))) : parse(String(value))) : value;
    });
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

function types(property: JsonProperty): string[] {
  const own = property.type === undefined ? [] : Array.isArray(property.type) ? [...property.type] : [property.type as string];
  return [...own, ...(property.anyOf ?? []).flatMap(types)];
}

function isType(property: JsonProperty, type: string): boolean {
  return types(property).some((candidate) => candidate === type || (type === "number" && candidate === "integer"));
}

// A reference such as `string | number` stays a string: the schema decides what an id looks like.
function parser(property: JsonProperty): ((raw: string) => unknown) | undefined {
  if (isType(property, "string")) return undefined;
  if (isType(property, "number")) {
    return (raw) => {
      const value = Number(raw);
      return raw.trim() === "" || Number.isNaN(value) ? raw : value;
    };
  }
  return undefined;
}

function kebab(name: string): string {
  return name.replace(/_/g, "-").replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();
}

function camel(flag: string): string {
  return flag.replace(/-([a-z0-9])/g, (_, letter: string) => letter.toUpperCase());
}

async function validate<Output>(schema: OperationSchema<unknown, Output>, value: unknown): Promise<SchemaResult<Output>> {
  return schema["~standard"].validate(value);
}

function describeIssue(issue: SchemaIssue): string {
  const path = (issue.path ?? []).map((part) => String(typeof part === "object" ? part.key : part)).join(".");
  return path ? `${path}: ${issue.message}` : issue.message;
}

const NAME = /^[a-z][a-z0-9_]*$/;

function catalogProblems(source: string, operations: readonly Operation[]): string[] {
  const problems: string[] = [];
  if (!/^[a-z][a-z0-9-]*$/.test(source)) problems.push(`source "${source}" must be lower-case letters, digits and hyphens`);
  const seen = new Set<string>();
  for (const operation of operations) {
    if (!NAME.test(operation.name)) problems.push(`${operation.name}: names are snake_case`);
    if (seen.has(operation.name)) problems.push(`${operation.name}: duplicate name`);
    seen.add(operation.name);
    if (operation.destructive && !operation.mutates) problems.push(`${operation.name}: destructive but not mutates`);
    if (operation.args?.length) {
      const convert = operation.input["~standard"].jsonSchema;
      const properties = convert ? (convert.input({ target: "draft-2020-12" }).properties ?? {}) as Record<string, unknown> : undefined;
      for (const arg of operation.args) {
        if (properties && !Object.hasOwn(properties, arg)) problems.push(`${operation.name}: argument "${arg}" is not an input property`);
      }
    }
  }
  return problems;
}
