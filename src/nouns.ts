export interface NounSpec {
  readonly name: string;
  readonly aliases?: readonly string[];
  readonly verbs: readonly string[];
  readonly defaultByArity: Readonly<Record<number, string>>;
  /** Option flags whose following token is a value, not a positional argument. */
  readonly valueFlags?: readonly string[];
}

/**
 * Nouns every CLI names the same way. A CLI that offers one uses its spec as is, or with fewer
 * verbs and its own valueFlags, so `moodle grades` and `edstem grades` read alike.
 */
export const SHARED_NOUNS = {
  courses: {
    name: "courses",
    aliases: ["units", "projects"],
    verbs: ["list", "show", "get"],
    defaultByArity: { 0: "list", 1: "show" },
  },
  grades: {
    name: "grades",
    verbs: ["list"],
    defaultByArity: { 0: "list", 1: "list" },
  },
} as const satisfies Readonly<Record<string, NounSpec>>;

/** The `status` of one row in `grades` output. */
export const GRADE_STATUSES = ["graded", "ungraded", "unreleased", "not_submitted", "unavailable"] as const;
export type GradeStatus = (typeof GRADE_STATUSES)[number];

const GLOBAL_VALUE_FLAGS = new Set(["--fields", "-o", "--output"]);

export function insertDefaultVerb(argv: readonly string[], nouns: readonly NounSpec[]): string[] {
  const result = [...argv];
  let nounIndex = -1;
  let spec: NounSpec | undefined;
  for (let index = 0; index < result.length; index += 1) {
    const token = result[index];
    if (!token) continue;
    if (GLOBAL_VALUE_FLAGS.has(token)) {
      index += 1;
      continue;
    }
    if (token.startsWith("-")) continue;
    spec = nouns.find((item) => item.name === token || item.aliases?.includes(token));
    if (spec) nounIndex = index;
    break;
  }
  if (nounIndex === -1 || !spec) return result;

  result[nounIndex] = spec.name;

  const next = result[nounIndex + 1];
  if (next && spec.verbs.includes(next)) return result;
  for (let i = 0; i < result.length; i += 1) {
    if (result[i] === "--help" || result[i] === "-h") return result;
  }

  const valueFlags = spec.valueFlags?.length ? new Set([...GLOBAL_VALUE_FLAGS, ...spec.valueFlags]) : GLOBAL_VALUE_FLAGS;
  let arity = 0;
  let terminated = false;
  for (let index = nounIndex + 1; index < result.length; index += 1) {
    const token = result[index];
    if (token === "--") {
      terminated = true;
      continue;
    }
    if (!terminated && token && valueFlags.has(token)) {
      index += 1;
      continue;
    }
    if (terminated || (token && !token.startsWith("-"))) arity += 1;
  }
  const verb = spec.defaultByArity[arity];
  if (!verb) return result;
  result.splice(nounIndex + 1, 0, verb);
  return result;
}
