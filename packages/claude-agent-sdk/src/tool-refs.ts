/** Which catalog tool a Claude Code tool name stands for. */

/**
 * What the caller may give `governedOptions` as `toolRefs`: a map from tool name to `tool_ref` (a name the map
 * lacks takes the default scheme), or a function that decides for every name and returns `undefined` for a
 * tool it does not map. A function replaces the default scheme; call `defaultToolRef` from it to keep it.
 */
export type ToolRefs =
  Readonly<Record<string, string>> | ((toolName: string) => string | undefined);

/**
 * The default scheme, the one the noblecloak Claude Code plugin uses: `tool:claude-code:<lowercased name>` for
 * a built-in tool, and an `mcp__<server>__<tool>` name verbatim. An empty name maps to nothing.
 */
export function defaultToolRef(toolName: string): string | undefined {
  if (toolName === '') return undefined;
  if (toolName.startsWith('mcp__')) return toolName;
  return `tool:claude-code:${toolName.toLowerCase()}`;
}

/** The `tool_ref` for a tool name, or `undefined` when nothing maps it. */
export function resolveToolRef(
  toolRefs: ToolRefs | undefined,
  toolName: string
): string | undefined {
  if (typeof toolName !== 'string') return undefined;
  const mapped =
    typeof toolRefs === 'function'
      ? toolRefs(toolName)
      : Object.hasOwn(toolRefs ?? {}, toolName)
        ? toolRefs?.[toolName]
        : defaultToolRef(toolName);
  return typeof mapped === 'string' && mapped !== '' ? mapped : undefined;
}
