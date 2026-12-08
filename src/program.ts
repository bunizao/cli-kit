import { Command, type Argument, type Option } from "commander";

import { colorEnabled } from "./color.js";
import { styledHelp } from "./help.js";
import { SHARED_NOUNS, type NounSpec } from "./nouns.js";

export const VERBS = ["list", "show", "read", "get", "search", "send", "submit", "set", "mark-read"] as const;

const VERB_SET = new Set<string>(VERBS);
const SHARED: readonly NounSpec[] = Object.values(SHARED_NOUNS);
const mutations = new WeakSet<Command>();
const ACTION_GROUPS = new Set(["auth", "skills"]);
const ACTIONS: Readonly<Record<string, ReadonlySet<string>>> = {
  auth: new Set(["install", "uninstall", "login", "status", "logout", "keepalive"]),
  skills: new Set(["generate", "add"]),
};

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

export function createProgram(meta: { name: string; version: string; description: string }): Command {
  const program = new Command()
    .name(meta.name)
    .version(meta.version, "-V, --version", "Show the version")
    .description(meta.description)
    .helpOption("-h, --help", "Show help")
    .helpCommand("help [command]", "Show help for a command")
    .showSuggestionAfterError()
    .exitOverride()
    .configureHelp(styledHelp())
    .option("--json", "Emit JSON")
    .option("--yaml", "Emit YAML")
    .option("--table", "Emit a human-readable table")
    .option("--fields <fields>", "Select top-level fields")
    .option("-o, --output <file>", "Write output to a file")
    .option("--verbose", "Enable debug logging")
    .option("--no-color", "Disable color output")
    .option("-y, --yes", "Confirm mutations non-interactively")
    .option("--dry-run", "Print the mutation plan without applying it");
  program.configureOutput({
    outputError: () => undefined,
    getOutHasColors: () => program.opts().color !== false && colorEnabled(process.stdout),
    getErrHasColors: () => program.opts().color !== false && colorEnabled(process.stderr),
  });
  return program;
}

export function mutating(command: Command): Command {
  mutations.add(command);
  return command;
}

/** Whether `mutating` marked this command, for a CLI that describes its own command tree. */
export function isMutating(command: Command): boolean {
  return mutations.has(command);
}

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

export function commandsJson(program: Command, options: { readonly compact: true }): CompactProgramDescription;
export function commandsJson(program: Command, options?: { readonly compact?: false }): ProgramDescription;
export function commandsJson(program: Command, options?: CommandsJsonOptions): ProgramDescription | CompactProgramDescription;
export function commandsJson(program: Command, options: CommandsJsonOptions = {}): ProgramDescription | CompactProgramDescription {
  const compact = Boolean(options.compact);
  return {
    name: program.name(),
    version: program.version() ?? "",
    description: program.description(),
    commands: program.commands.filter((command) => command.name() !== "help").map((command) => describe(command, undefined, compact)),
  };
}

function describe(command: Command, noun?: string, compact = false): CommandDescription {
  const currentNoun = noun ?? command.name();
  const verb = noun && !ACTION_GROUPS.has(noun) ? command.name() : undefined;
  if (noun && ACTION_GROUPS.has(noun) && !ACTIONS[noun]?.has(command.name())) {
    throw new Error(`Unsupported action "${command.name()}" on group "${noun}".`);
  }
  // A shared noun's name and aliases belong to that noun alone, whether used as a name or an alias.
  for (const word of noun ? [] : [currentNoun, ...command.aliases()]) {
    const owner = SHARED.find((spec) => spec.name === word || spec.aliases?.includes(word));
    if (owner && owner.name !== currentNoun) {
      throw new Error(`"${word}" belongs to the shared noun "${owner.name}"; name that command "${owner.name}".`);
    }
  }
  if (verb && !VERB_SET.has(verb)) {
    throw new Error(`Unsupported verb "${verb}" on noun "${noun}".`);
  }
  const shared = SHARED.find((spec) => spec.name === noun);
  if (verb && shared && !shared.verbs.includes(verb)) {
    throw new Error(`Unsupported verb "${verb}" on shared noun "${noun}".`);
  }

  const aliases = command.aliases();
  const description = command.description();
  const positionals = command.registeredArguments.map((argument) => describeArgument(argument, compact));
  // Match help output: options created with .hideHelp() stay out of the description.
  const options = command.options.filter((option) => !option.hidden).map((option) => describeOption(option, compact));
  const isMut = mutations.has(command);
  const children = command.commands.filter((child) => child.name() !== "help").map((child) => describe(child, currentNoun, compact));

  if (compact) {
    return {
      name: command.name(),
      ...(!noun ? { noun: currentNoun } : {}),
      ...(verb ? { verb } : {}),
      ...(aliases.length ? { aliases } : {}),
      ...(description ? { description } : {}),
      ...(positionals.length ? { positionals } : {}),
      ...(options.length ? { options } : {}),
      ...(isMut ? { mutating: true } : {}),
      ...(children.length ? { commands: children } : {}),
    } as CommandDescription;
  }

  return {
    name: command.name(),
    noun: currentNoun,
    ...(verb ? { verb } : {}),
    aliases,
    description,
    positionals,
    options,
    mutating: isMut,
    commands: children,
  };
}

function describeArgument(argument: Argument, compact = false): PositionalDescription {
  if (compact) {
    return {
      name: argument.name(),
      ...(argument.description ? { description: argument.description } : {}),
      ...(argument.required ? { required: true } : {}),
      ...(argument.variadic ? { variadic: true } : {}),
      ...(argument.argChoices ? { enumValues: argument.argChoices } : {}),
    } as PositionalDescription;
  }
  return {
    name: argument.name(),
    description: argument.description,
    required: argument.required,
    variadic: argument.variadic,
    ...(argument.argChoices ? { enumValues: argument.argChoices } : {}),
  };
}

function describeOption(option: Option, compact = false): OptionDescription {
  if (compact) {
    return {
      flags: option.flags,
      ...(option.description ? { description: option.description } : {}),
      ...(option.required ? { required: true } : {}),
      ...(option.variadic ? { variadic: true } : {}),
      ...(option.argChoices ? { enumValues: option.argChoices } : {}),
    } as OptionDescription;
  }
  return {
    flags: option.flags,
    description: option.description,
    required: option.required,
    variadic: option.variadic,
    ...(option.argChoices ? { enumValues: option.argChoices } : {}),
  };
}
