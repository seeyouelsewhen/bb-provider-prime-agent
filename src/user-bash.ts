import type { PromptInput } from "@get-bb/plugin-sdk/provider-bridge";

/** A message that is only `!cmd` (or `!!cmd`, kept out of the model's context) is a shell command for the session, as in the TUI. */
export function userBashCommand(input: PromptInput[]): { command: string; excludeFromContext: boolean } | undefined {
  const [only] = input;
  if (input.length !== 1 || only?.type !== "text") return undefined;
  const text = only.text.trim();
  const excludeFromContext = text.startsWith("!!");
  const command = text.slice(excludeFromContext ? 2 : 1).trim();
  return text.startsWith("!") && command ? { command, excludeFromContext } : undefined;
}
