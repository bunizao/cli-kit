import { Command } from "commander";
import { colorEnabled } from "./color.js";
import { styledHelp } from "./help.js";
import { SHARED_NOUNS } from "./nouns.js";
export const VERBS = ["list", "show", "read", "get", "search", "send", "submit", "set", "mark-read"];
const VERB_SET = new Set(VERBS);
const SHARED = Object.values(SHARED_NOUNS);
const mutations = new WeakSet();
const ACTION_GROUPS = new Set(["auth", "skills"]);
const ACTIONS = {
    auth: new Set(["install", "uninstall", "login", "status", "logout", "keepalive"]),
    skills: new Set(["generate", "add"]),
};
export function createProgram(meta) {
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
export function mutating(command) {
    mutations.add(command);
    return command;
}
/** Whether `mutating` marked this command, for a CLI that describes its own command tree. */
export function isMutating(command) {
    return mutations.has(command);
}
export function commandsJson(program, options = {}) {
    const compact = Boolean(options.compact);
    return {
        name: program.name(),
        version: program.version() ?? "",
        description: program.description(),
        commands: program.commands.filter((command) => command.name() !== "help").map((command) => describe(command, undefined, compact)),
    };
}
function describe(command, noun, compact = false) {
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
        };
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
function describeArgument(argument, compact = false) {
    if (compact) {
        return {
            name: argument.name(),
            ...(argument.description ? { description: argument.description } : {}),
            ...(argument.required ? { required: true } : {}),
            ...(argument.variadic ? { variadic: true } : {}),
            ...(argument.argChoices ? { enumValues: argument.argChoices } : {}),
        };
    }
    return {
        name: argument.name(),
        description: argument.description,
        required: argument.required,
        variadic: argument.variadic,
        ...(argument.argChoices ? { enumValues: argument.argChoices } : {}),
    };
}
function describeOption(option, compact = false) {
    if (compact) {
        return {
            flags: option.flags,
            ...(option.description ? { description: option.description } : {}),
            ...(option.required ? { required: true } : {}),
            ...(option.variadic ? { variadic: true } : {}),
            ...(option.argChoices ? { enumValues: option.argChoices } : {}),
        };
    }
    return {
        flags: option.flags,
        description: option.description,
        required: option.required,
        variadic: option.variadic,
        ...(option.argChoices ? { enumValues: option.argChoices } : {}),
    };
}
