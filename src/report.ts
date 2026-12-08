import { createRequire } from "node:module";

import { exitCodeFor, normalizeError } from "./errors.js";
import type { OutputFormat } from "./output.js";

let yamlStringify: ((value: unknown) => string) | undefined;
function stringifyYaml(value: unknown): string {
  yamlStringify ??= (createRequire(import.meta.url)("yaml") as typeof import("yaml")).stringify;
  return yamlStringify(value);
}

export function reportError(
  error: unknown,
  format: OutputFormat,
): { readonly text: string; readonly exitCode: number } {
  const normalized = normalizeError(error);
  const exitCode = exitCodeFor(normalized.code);
  if (format === "table") {
    const hint = normalized.hint ? `\nhint: ${normalized.hint}` : "";
    return { text: `error: ${normalized.message}${hint}\n`, exitCode };
  }

  const envelope = {
    ok: false,
    error: {
      code: normalized.code,
      message: normalized.message,
      ...(normalized.hint ? { hint: normalized.hint } : {}),
    },
    exit_code: exitCode,
  };
  return {
    text: format === "json" ? `${JSON.stringify(envelope, null, 2)}\n` : stringifyYaml(envelope),
    exitCode,
  };
}
