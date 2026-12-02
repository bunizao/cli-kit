import { Command } from "commander";
import { type Operation } from "./operations.js";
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
