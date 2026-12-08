import { Command } from "commander";
export declare const VERBS: readonly ["list", "show", "read", "get", "search", "send", "submit", "set", "mark-read"];
export interface CommandDescription {
    readonly name: string;
    readonly noun?: string;
    readonly verb?: string;
    readonly aliases: readonly string[];
    readonly description: string;
    readonly positionals: readonly PositionalDescription[];
    readonly options: readonly OptionDescription[];
    readonly mutating: boolean;
    readonly commands: readonly CommandDescription[];
}
export interface PositionalDescription {
    readonly name: string;
    readonly description: string;
    readonly required: boolean;
    readonly variadic: boolean;
    readonly enumValues?: readonly string[];
}
export interface OptionDescription {
    readonly flags: string;
    readonly description: string;
    readonly required: boolean;
    readonly variadic: boolean;
    readonly enumValues?: readonly string[];
}
export interface ProgramDescription {
    readonly name: string;
    readonly version: string;
    readonly description: string;
    readonly commands: readonly CommandDescription[];
}
export declare function createProgram(meta: {
    name: string;
    version: string;
    description: string;
}): Command;
export declare function mutating(command: Command): Command;
/** Whether `mutating` marked this command, for a CLI that describes its own command tree. */
export declare function isMutating(command: Command): boolean;
export interface CompactPositionalDescription {
    readonly name: string;
    readonly description?: string;
    readonly required?: true;
    readonly variadic?: true;
    readonly enumValues?: readonly string[];
}
export interface CompactOptionDescription {
    readonly flags: string;
    readonly description?: string;
    readonly required?: true;
    readonly variadic?: true;
    readonly enumValues?: readonly string[];
}
export interface CompactCommandDescription {
    readonly name: string;
    readonly noun?: string;
    readonly verb?: string;
    readonly aliases?: readonly string[];
    readonly description?: string;
    readonly positionals?: readonly CompactPositionalDescription[];
    readonly options?: readonly CompactOptionDescription[];
    readonly mutating?: true;
    readonly commands?: readonly CompactCommandDescription[];
}
export interface CompactProgramDescription {
    readonly name: string;
    readonly version: string;
    readonly description: string;
    readonly commands: readonly CompactCommandDescription[];
}
export interface CommandsJsonOptions {
    /** Omit default empty arrays, empty descriptions, false flags, and redundant child `noun` keys. */
    readonly compact?: boolean;
}
export declare function commandsJson(program: Command, options: {
    readonly compact: true;
}): CompactProgramDescription;
export declare function commandsJson(program: Command, options?: {
    readonly compact?: false;
}): ProgramDescription;
export declare function commandsJson(program: Command, options?: CommandsJsonOptions): ProgramDescription | CompactProgramDescription;
