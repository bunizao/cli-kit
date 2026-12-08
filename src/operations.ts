import { toolDescription, type Intent } from "./intents.js";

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
  /**
   * The full tool description, for a source that writes it as one paragraph. Without it the
   * description renders from the Intent fields with toolDescription.
   */
  readonly description?: string;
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
  const ops = catalog.operations;
  for (let i = 0; i < ops.length; i += 1) {
    const op = ops[i]!;
    if (op.name === name) return op;
  }
  return undefined;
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
  options: {
    readonly prefix?: string;
    readonly openWorld?: boolean;
    readonly target?: JsonSchemaTarget;
    readonly includeOutputSchema?: boolean;
    /** Omit the root `$schema` dialect URI when the consumer already knows the JSON Schema target. */
    readonly omitSchemaUrl?: boolean;
  } = {},
): ToolDefinition {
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

function omitRootSchemaUrl(schema: Record<string, unknown>): Record<string, unknown> {
  if (!Object.hasOwn(schema, "$schema")) return schema;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(schema)) {
    if (key === "$schema") continue;
    Object.defineProperty(out, key, { value: schema[key], enumerable: true, configurable: true, writable: true });
  }
  return out;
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
      const properties = convert ? (jsonSchema(operation.input, "input", "draft-2020-12").properties ?? {}) as Record<string, unknown> : undefined;
      for (const arg of operation.args) {
        if (properties && !Object.hasOwn(properties, arg)) problems.push(`${operation.name}: argument "${arg}" is not an input property`);
      }
    }
  }
  return problems;
}
