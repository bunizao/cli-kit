import { Command } from "commander";
import { type Intent } from "./intents.js";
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
        readonly types?: {
            readonly input: Input;
            readonly output: Output;
        } | undefined;
        readonly jsonSchema?: {
            readonly input: (options: {
                readonly target: JsonSchemaTarget;
            }) => Record<string, unknown>;
            readonly output: (options: {
                readonly target: JsonSchemaTarget;
            }) => Record<string, unknown>;
        } | undefined;
    };
}
export type JsonSchemaTarget = "draft-2020-12" | "draft-07" | "openapi-3.0";
export type SchemaResult<Output> = {
    readonly value: Output;
    readonly issues?: undefined;
} | {
    readonly issues: readonly SchemaIssue[];
};
export interface SchemaIssue {
    readonly message: string;
    readonly path?: ReadonlyArray<PropertyKey | {
        readonly key: PropertyKey;
    }> | undefined;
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
export declare function defineOperation<Context, S extends OperationSchema<unknown, any>, Output = unknown>(operation: Omit<Operation<Context, SchemaOutput<S>, Output>, "input" | "run"> & {
    readonly input: S;
    readonly run: (context: Context, input: SchemaOutput<S>) => Promise<Output>;
}): Operation<Context, SchemaOutput<S>, Output>;
/** One source's Operations, e.g. everything moodle-cli/core can do. */
export interface Catalog<Context = any> {
    /** Lower-case source id, e.g. "moodle"; unicorn namespaces commands and tools with it. */
    readonly source: string;
    readonly operations: readonly Operation<Context>[];
}
/** Check a catalog once and freeze it. Throws on a bad or duplicate name, or an unknown positional argument. */
export declare function defineCatalog<Context>(source: string, operations: readonly Operation<Context>[]): Catalog<Context>;
export declare function findOperation<Context>(catalog: Catalog<Context>, name: string): Operation<Context> | undefined;
/** What a host can run: a Worker has no filesystem, so it drops the Operations that need one. */
export declare function operationsFor<Context>(catalog: Catalog<Context>, host: {
    readonly filesystem: boolean;
}): readonly Operation<Context>[];
export declare class OperationInputError extends Error {
    readonly operation: string;
    readonly issues: readonly SchemaIssue[];
    constructor(operation: string, issues: readonly SchemaIssue[], what?: string);
}
/** Validate the input, run the handler, and validate the output when the Operation declares one. */
export declare function runOperation<Context, Output>(operation: Operation<Context, any, Output>, context: Context, input?: unknown): Promise<Output>;
/** cli-kit's Intent for each Operation, for renderSkill and checkIntentCommands. */
export declare function operationIntents(operations: readonly Operation[]): Intent[];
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
export declare function toolDefinition(operation: Operation, options?: {
    readonly prefix?: string;
    readonly openWorld?: boolean;
    readonly target?: JsonSchemaTarget;
}): ToolDefinition;
/** The JSON Schema of an Operation's input or output. Throws when the schema library offers none. */
export declare function jsonSchema(schema: OperationSchema, side: "input" | "output", target?: JsonSchemaTarget): Record<string, unknown>;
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
export declare function operationCommand<Context, Output>(operation: Operation<Context, any, Output>, options: CommandOptions<Context, Output>): Command;
