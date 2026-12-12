# @bunizao/cli-kit

Small shared primitives for the `ontrack`, `moodle`, and `edstem` command-line tools. The package
owns their stable command contract: verbs, error codes, exit codes, output formats, mutation
confirmation, and command self-description.

## Install

```sh
npm install https://codeload.github.com/bunizao/cli-kit/tar.gz/refs/tags/v0.1.0 commander
```

After the registry release, consumers can switch to the versioned package:

```sh
npm install @bunizao/cli-kit commander
```

Node.js 18 or newer is supported. Individual CLIs may require a newer runtime.

## Program setup

```ts
import {
  commandsJson,
  createProgram,
  insertDefaultVerb,
  mutating,
  SHARED_NOUNS,
  type NounSpec,
} from "@bunizao/cli-kit";

const program = createProgram({
  name: "example",
  version: "1.0.0",
  description: "Example CLI",
});

const courses = program.command("courses").aliases(["units", "projects"]);
courses.command("list").action(listCourses);
courses.command("show <course>").action(showCourse);
const tasks = program.command("tasks");
tasks.command("list <course>").action(listTasks);
mutating(tasks.command("set <course> <task> <state>")).action(setTaskState);

const nouns: readonly NounSpec[] = [
  SHARED_NOUNS.courses,
  {
    name: "tasks",
    verbs: ["list", "set"],
    defaultByArity: { 1: "list" },
    valueFlags: [],
  },
];

const args = insertDefaultVerb(process.argv.slice(2), nouns);
await program.parseAsync(args, { from: "user" });
```

`insertDefaultVerb` accepts user arguments, not the Node executable and script prefix. It is a
pure transform and does not mutate the provided array.

Prefer `parseWithPrompts` over calling `parseAsync` yourself. It builds the program, parses,
and when a person at a terminal left out a trailing positional or a required option, asks for
it and parses again with the answer appended. `moodle activities list` becomes a unit picker
instead of `missing required argument 'unit'`. Without a terminal the usage error is thrown
unchanged, with the command's usage line and argument descriptions as its hint.

```ts
await parseWithPrompts(() => buildProgram(), args, {
  ui,
  fillers: {
    unit: async ({ ui }) => ui.select("Which unit?", await unitChoices()),
    task: async ({ provided, ui }) => ui.select("Which task?", await taskChoices(provided.unit)),
  },
});
```

A filler is looked up by argument name; without one, an argument with `.choices()` becomes a
picker and anything else a text prompt labelled with its description. Fillers see the
positionals typed so far, including earlier answers, so a task picker can load the chosen
unit. The factory is called once per round because Commander programs do not parse twice.

## Help

`createProgram` installs one help layout for the family: name and version, usage, the
commands, options, and a short "Try" list, coloured on a terminal and plain in a pipe.
`--no-color`, `NO_COLOR` and `FORCE_COLOR` are honoured. Group top-level commands with
`helpSection` the way `gh` does (core commands first, then the rest), add two or three
invocations with `examples` (text after two spaces and `#` renders as a comment), and
give the root a wordmark with `banner`; the art shows only to a person at a terminal.

```ts
helpSection(program.command("submit"), "Core commands");
examples(program, ["example units", "example submit UNIT report.pdf  # asks before uploading"]);
banner(program, EXAMPLE_WORDMARK);
```

## Theme

`createTheme(enabled)` paints the roles every CLI's human output shares, so a person
learns once what each colour means: `key` (cyan) is something they can type back, such
as a unit code or task number; `subject` (bold) is what they gave, such as files or a
message; `target` (bold cyan) is where it goes; `dim` is a secondary fact; `status`
colours a word by its `toneOf`, the vocabulary learning sites share ("overdue" is
danger, "graded" success, "not started" muted, "announcement" accent). Pass the theme
to `render` and a table gets a dim header, a keyed first column and toned status
columns; pass `tones` for words the shared list would misread. `ui.banner(art, tagline)`
opens an onboarding flow with the wordmark.

`isInformationalExit(error)` is true for the help and version exits Commander throws under
`exitOverride`, including a bare noun with no verb, so the run loop can return 0 for them.

List option flags that consume a separate value in `valueFlags`. This lets the arity counter ignore
option values when flags are interleaved with positionals. Boolean flags and `--flag=value` do not
need to be listed.

## Output and errors

`resolveFormat` applies explicit `--json`, `--yaml`, or `--table` flags, then defaults to `table`
for a TTY and `json` for a pipe. `render` serializes a value and can select top-level fields.
`writeOutput` writes to stdout or a file and treats a closed stdout pipe as successful.

Catch errors at the executable boundary and render them once:

```ts
const format = resolveFormat(program.opts(), process.stdout.isTTY === true);

try {
  await program.parseAsync(args, { from: "user" });
} catch (error) {
  const isNormalExit = typeof error === "object" && error && "exitCode" in error && error.exitCode === 0;
  if (!isNormalExit) {
    const reported = reportError(error, format);
    process.stderr.write(reported.text);
    process.exitCode = reported.exitCode;
  }
}
```

Commander error text is suppressed by `createProgram`, so the shared reporter is the only error
renderer. Help and version requests render normally, then throw Commander's zero-exit signal;
preserve that status without reporting it. Usage failures throw for the boundary to report once.

## Mutations

Call `mutating(command)` for `send`, `submit`, `set`, and `mark-read` commands. The marker is
included by `commandsJson`; a CLI that describes its own command tree reads it with
`isMutating(command)` instead of guessing from command names. Command actions call `confirm` before making an upstream request:

```ts
const shouldApply = await confirm(
  { summary: "Set FIT1045 task 1.1 to complete" },
  { yes: options.yes, dryRun: options.dryRun, interactive: process.stdin.isTTY === true },
);

if (!shouldApply) return;
```

The plan and prompt are written to stderr. A non-interactive mutation without `--yes` throws a
`usage` error. A dry run prints its plan and returns `false`.

## Command description

`commandsJson(program)` returns the program metadata and full command tree. Every node includes
aliases, positional arguments, options, enum values, nested commands, and `mutating`. Domain
commands at noun depth must use a verb exported in `VERBS`; unsupported verbs throw. `auth` and
`skills` are action groups rather than domain nouns and are not assigned a `verb` field.

A top-level command named after a shared noun's alias throws, and so does a verb that shared noun
does not offer.

The exit-code table, error vocabulary, verb set, and shared nouns are public versioned API. Changing
one requires a major package release.

The conformance suite is isolated under `conformance/`. Until all three CLIs have published their
normalized releases, missing binaries are reported as skipped tests. Its CI workflow installs the
published packages before running the suite.

## Shared nouns

`SHARED_NOUNS` holds the nouns every CLI names the same way. A CLI that offers one uses its spec
as is, or with fewer verbs and its own `valueFlags`; domain nouns such as `tasks` or `lessons`
stay with each CLI.

| Noun | Aliases | Verbs | Default by arity |
|---|---|---|---|
| `courses` | `units`, `projects` | list, show, get | 0 list, 1 show |
| `grades` | | list | 0 list, 1 list |

`courses` is canonical because Ed and Moodle both call them courses; `units` is an Australian usage.

Each `grades` row carries `grade` and `max` as numbers or `null`, and a `status` from
`GRADE_STATUSES`: `graded`, `ungraded`, `unreleased` (marked but not released to the student),
`not_submitted`, or `unavailable` (the platform refused or failed for that row). Display strings
such as a letter grade or a range are optional extra fields.

## Intents, skills and plugins

An `Intent` maps what a person says to the command and the MCP tool that answer it. One list of
intents is the single source for the skill, the MCP tool descriptions and the agent packaging:

```ts
const INTENTS: readonly Intent[] = [
  {
    when: "my grades / what did I get",
    what: "Graded items per course with grade, max and status.",
    command: "example grades [COURSE]",
    tool: "list_grades",
    refs: "course code, name or id",
    then: "show the item for feedback",
    cost: "small",
  },
];

server.registerTool("list_grades", { description: toolDescription(INTENTS[0]) /* , schema */ }, handler);

const files = agentFiles({
  skill: {
    name: "example-cli",
    description: "Reads Example courses, grades and deadlines",
    useWhen: 'the user names Example or asks "what\'s due", "my grades"',
    title: "Example CLI",
    intents: INTENTS,
    mcpServer: "example",
    workflows: [{ title: "Submit an assignment", steps: ["...", "Check the submission status"] }],
    program: commandsJson(program),
  },
  version,
  repository: "https://github.com/example/example-cli",
  author: { name: "example" },
  mcpServers: { example: { command: "npx", args: ["-y", "example-cli", "mcp"] } },
});
writeAgentFiles(process.cwd(), files); // { check: true } returns stale paths for CI
```

`agentFiles` returns, by path from the repository root:

- `skills/<name>/SKILL.md`, which `npx skills add owner/repo` and Claude Code both find. An agent
  loads it whole, so it stays short: one table of what the user says against the CLI command and
  the `server:tool` MCP tool, the workflows as copyable checklists, the rules and the setup. A CLI
  with a mutating command gets the shared dry-run, confirm, apply, read-back workflow first. Each
  tool's full description stays with the MCP server.
- The frontmatter description is `description` then "Use when `useWhen`". `renderSkill` throws
  when the name or description breaks the Agent Skills limits (lowercase hyphenated name, 1024
  characters, no `<` or `>`) or uses "I" or "you" outside quotes.
- `skills/<name>/references/commands.md`: every command with its arguments, options and whether
  it mutates, plus the exit codes. Pages in `references` are written next to it.
- `skills/<name>/agents/openai.yaml`, when `openai` metadata is given.
- `.claude-plugin/plugin.json` and `.claude-plugin/marketplace.json`: the repository is a Claude
  Code plugin, which loads `skills/` by default, and its own marketplace. Install with
  `claude plugin marketplace add owner/repo`, then `claude plugin install example-cli@example-cli`.
  A repository with a root `CLAUDE.md` gets one validator warning, since that file is not plugin
  context; `claude plugin validate .` passes, `--strict` does not.

`writeAgentFiles` never deletes, so a CLI moving to this layout removes its old root `SKILL.md`,
`references/` and `agents/` itself.

An MCP server that runs on Cloudflare Workers imports `toolDescription` from
`@bunizao/cli-kit/intents`, which pulls in neither commander nor Node builtins.

`checkIntentCommands(program, nouns, intents)` throws when an intent's command no longer parses:
a renamed noun or verb, a removed option, or the wrong binary name. Call it from the CLI's tests
so the skill and the MCP descriptions cannot drift from the command tree.

### Trigger evals

`evals/trigger.mjs` checks whether the descriptions route requests to the right skill. It puts
every sibling skill in one Codex workspace, so they compete as they do for a student who has all
three installed. A skill that steals its sibling's requests looks like the sibling undertriggering
when either is tested alone. For each query it records which `skills/<name>/` Codex opens first.

```bash
node evals/trigger.mjs \
  --skill ../moodle-cli/skills/moodle-cli \
  --skill ../ontrack-cli/skills/ontrack-cli \
  --skill ../edstem-cli/skills/edstem-cli \
  --runs 3
```

- The folder name is the skill name. `--pool` defaults to `evals/trigger-pool.json`: 29
  requests, each with the skill it should reach or `none`. `--model` defaults to Codex's configured
  model. `--out` keeps every run's pick and first command.
- Each Codex run is killed at its first command, and each skill's binary (`moodle`, `ontrack`,
  `edstem`) is a failing stub first on `PATH`, so nothing reaches a real account. `HOME` is a
  temporary folder that hides the user's own skills; `CODEX_HOME` keeps the sign-in.
- A run costs about 16k input tokens, so the default 29 × 3 is about 1.4M. Results move by about
  one run per query between passes, so compare changes across three runs, not one.
- This measures Codex, not Claude. Claude Code reads the same folder layout and frontmatter, but
  its routing can differ.

## Operations

An `Operation` is an Intent with a schema and a handler: everything one source can do, described
once. Each CLI exports its Operations from its `/core`; its own commands, MCP tools and SKILL.md
render from them, and unicorn composes several sources' catalogs into one registry.
`@bunizao/cli-kit/operations` holds the type and the renderers.

```ts
import { z } from "zod";
import { defineCatalog, defineOperation, operationIntents, runOperation, toolDefinition } from "@bunizao/cli-kit/operations";
import { operationCommand } from "@bunizao/cli-kit/operation-command";

const due = defineOperation({
  name: "due",
  when: "deadlines",
  what: "Items due in a date window.",
  command: "example due [UNIT] --days 14",
  input: z.object({ unit: z.string().optional(), days: z.number().int().default(14) }).strict(),
  output: z.object({ due: z.array(z.object({ name: z.string() })) }),
  args: ["unit"],
  mutates: false,
  run: async (client: ExampleClient, input) => ({ due: await client.due(input.unit, input.days) }),
});
export const catalog = defineCatalog("example", [due]);

program.addCommand(operationCommand(due, { action: async (input, op) => print(await runOperation(op, client, input)) }));
toolDefinition(due);              // { name, description, inputSchema, outputSchema, annotations }
operationIntents(catalog.operations); // Intent[] for renderSkill
```

- Schemas are [Standard Schema](https://standardschema.dev) with Standard JSON Schema, which Zod 4
  implements; cli-kit depends on no schema library.
- `mutates` marks a change upstream and `destructive` one that cannot be undone. They set the MCP
  annotations and mark the generated command `mutating`.
- `needsLocalFilesystem` marks an Operation that reads or writes local files, such as submit or
  download. `operationsFor(catalog, { filesystem: false })` drops them for a Worker.
- `runOperation` validates the input, runs the handler and validates the output when there is an
  output schema; a failure is an `OperationInputError` with the schema's issues.
- `operationCommand` turns `args` into positional arguments and every other top-level property into
  an option: booleans become flags (`--no-x` when the default is true), numbers are parsed, arrays
  take several values. The schema still decides what is valid.
- `defineCatalog` throws on a name that is not snake_case, a duplicate, or an `args` entry that is
  not an input property.
- `@bunizao/cli-kit/operations` imports neither commander nor Node builtins, so a Worker can import
  a catalog. `operationCommand` lives in `@bunizao/cli-kit/operation-command` (also exported from
  the package root) because it needs commander.

## Consent page

`@bunizao/cli-kit/consent` renders the page a remote MCP server shows when a client asks for access through OAuth. It uses no Node or DOM APIs, so a Cloudflare Worker can import it without pulling in the rest of cli-kit.

```ts
import { CONSENT_HEADERS, consentPage, messagePage } from "@bunizao/cli-kit/consent";
import { siteIcon } from "@bunizao/cli-kit/site-icon";

const html = consentPage({
  app: "OnTrack",
  appIcon: await siteIcon("https://ontrack.example.edu"), // optional; the tile shows "O" without it
  client: client.clientName ?? clientId,
  redirectUri,
  access: ["See your units, tasks and due dates"],
  limits: ["Submit work or message your tutor"],
  action: "/authorize",
  fields: { handle },
  secret: {
    name: "pairing_code", label: "Pairing code", kind: "code", placeholder: "ABCD 2345",
    hint: "Get one on the computer you deployed from: `ontrack mcp pair`",
  },
});
return new Response(html, { headers: CONSENT_HEADERS });
```

The form posts `decision` (`approve` or `deny`), the hidden `fields`, the secret, and `1` for each ticked toggle. Deny skips validation, so neither the secret nor a required toggle is needed to refuse.

- `secret.required: false` lets the owner approve with the field empty, for example to keep a token given before.
- `toggles` are checkboxes under the secret: an opt-in such as extra scopes, or `required: true` for an agreement.

In `access`, `limits`, the secret's `hint`, toggles, `error` and `messagePage`'s message, `[text](https://…)` becomes a link and `backticks` become a command chip that copies on click; in a hint or message it is a full-width `$` line, so end the sentence with it. The copy script is the page's only script, and `CONSENT_HEADERS` allows it by hash. Every page ends with a footer linking to unicorn.

The page shows the logo of a known client: Claude, Claude Code, ChatGPT, Codex, Cursor, Windsurf, VS Code, Gemini, Goose, Cline, Kiro, Trae, LM Studio, Perplexity or Le Chat. Any client can register under any name, so the logo follows the redirect:

- An https redirect is matched by its host alone.
- A loopback or app-scheme redirect, which stays on the machine, is matched by its scheme or declared name.
- Any other redirect proves nothing, so a client that claims a known name there gets a warning on the page.

The logos come from [lobe-icons](https://github.com/lobehub/lobe-icons) (MIT). The marks belong to their owners.

`@bunizao/cli-kit/site-icon` finds the icon the service's own website uses, so the tile shows the real OnTrack, Moodle or Ed logo instead of a letter. `siteIcon(origin)` reads the site's home page and takes its SVG icon, else its largest declared icon, else `/favicon.ico`. It returns a `data:` URI the CSP already allows, or `undefined` when none of those loads as an image. Results are cached per isolate; a failure is retried after five minutes.

## Claude auto-connect

A Claude Team or Enterprise organization can connect its member to a remote MCP server with no sign-in ([Enterprise Managed Auth](https://claude.com/docs/connectors/building/enterprise-managed-auth)). Claude presents a signed identity assertion at the token endpoint with the JWT bearer grant. `@bunizao/cli-kit/auto-connect` checks it for a server with one owner. It uses only fetch and WebCrypto.

The owner sets two values on the server: `AUTO_CONNECT_ISSUER`, the Issuer URL that Claude's Auto-connect setup shows (`https://identity.anthropic.com/issuers/<id>`), and `AUTO_CONNECT_EMAIL`, the address of their Claude account. `autoConnectPolicy(env)` returns null until both are set and well formed; leave the grant out of the metadata until then.

```ts
import { autoConnectPolicy, verifyClaudeAssertion, JWT_BEARER_GRANT } from "@bunizao/cli-kit/auto-connect";

const policy = autoConnectPolicy(env);
if (policy && form.get("grant_type") === JWT_BEARER_GRANT) {
  const result = await verifyClaudeAssertion(String(form.get("assertion")), {
    policy,
    audience: issuer,                 // the authorization server metadata's issuer
    clientId: String(form.get("client_id")),
    resources: [`${issuer}/mcp`],     // what protected resource metadata publishes
    requestedResource: form.get("resource") as string | null,
    replay,                           // claim(iss, jti, expiresAtMs) => true once per jti
  });
  if (!result.ok) return Response.json({ error: result.error, error_description: result.description }, { status: 400 });
  // Issue an access token for result.resource, with no refresh token.
}
```

The check runs in the order the Claude docs give: the issuer as an exact string before any key is fetched, keys from the issuer's discovery document only, ES256 or RS256, `typ` `oauth-id-jag+jwt`, a single audience, the client, subject, lifetime, replay, resource, then the owner's email (whole address, case ignored).

## Files in MCP results

Hosted MCP clients show image blocks to the model but silently drop every other binary resource, so a PDF returned as a `resource` never reaches it. `@bunizao/cli-kit/file-content` turns a downloaded file into content the model can read. Like the consent page, it uses no Node or DOM APIs.

```ts
import { fileContent } from "@bunizao/cli-kit/file-content";

const file = await fileContent({ name: "3.1P.pdf", mimeType: "application/pdf", bytes, uri }, { ai: env.AI });
return { content: [{ type: "text", text: JSON.stringify(meta) }, ...file.content] };
```

- PNG, JPEG, GIF and WebP up to 5 MiB become an image block (`kind: "image"`).
- PDF, Word, Excel, OpenDocument, Numbers, CSV, HTML and XML go through Workers AI [`toMarkdown`](https://developers.cloudflare.com/workers-ai/features/markdown-conversion/) when `ai` is given (`kind: "markdown"`). The conversion runs outside the Worker, so it fits the Free plan's 10 ms CPU limit; PDF metadata is turned off. Add `"ai": { "binding": "AI" }` to the Worker's config.
- Other UTF-8 text and source files come back as their own text (`kind: "text"`).
- Anything else, PowerPoint included, or a failed conversion becomes a note plus a `resource_link` to `uri` (`kind: "link"`).

When the content type is empty or `application/octet-stream`, the file name's extension decides. Images are never sent to `toMarkdown`, which would run two AI models on them.

## Prompts and progress

`createUi` gives every CLI the same interactive surface, drawn with `@clack/prompts` on
stderr so `--json` output on stdout stays clean. It only prompts when both stdin and the
output are terminals; in a pipe, log calls print plain completed lines, spinners print
their outcome, and every prompt throws a `usage` error that says what to pass instead.

```ts
const ui = createUi();
ui.intro("moodle submit");
const unit = await ui.select("Which unit?", candidates.map((c) => ({ value: c.id, label: c.name, hint: c.code })));
const spin = ui.spinner();
spin.start("Uploading 2 files");
spin.stop("Uploaded 2 files");
ui.outro("Done");
```

`select` switches to type-to-filter above `AUTOCOMPLETE_FROM` choices, or always with
`{ search: true }`; every typed word must appear in the label or hint, in any order.
`{ initial }` highlights a row. A multi-step picker passes `{ back: true }` and gets `BACK`
when the person presses Escape. Ctrl+C inside a prompt throws a `cancelled` error (exit 130). `confirm(plan, options)` is built on the same
layer and keeps its contract: `--dry-run` prints the plan, `--yes` skips the question, a pipe
without `--yes` is a usage error.

## Human or agent

`detectAudience({ stdin, stdout, env, format })` returns `"human"` only for a person at a
terminal reading a table: both streams are TTYs, the format is not JSON or YAML, and none
of `AGENT_ENV_VARS` (`CLI_AGENT`, `CLAUDECODE`, `CI`) is set. Everyone else is an agent and
gets machine output, no prompts, and errors that name the flag to pass. `createUi` applies
the same environment rule on its own, so an agent that allocates a pty still never sees a
prompt. Agents that run commands in a terminal should export `CLI_AGENT=1`.

`ui.password` masks a secret; without a terminal it throws so the caller can point at a
`--token-stdin` style flag instead. `ui.editor` collects several lines in `$VISUAL` or
`$EDITOR` the way git collects a commit message, and throws without a terminal so the
caller can point at a `--body-file` style flag.
