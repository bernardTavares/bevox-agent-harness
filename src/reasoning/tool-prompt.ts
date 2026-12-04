import type { ToolDefinition } from "../tools/types.js";

/**
 * The tool list an engine shows to the model: name, description and the JSON
 * Schema of the parameters. Without the schema the model cannot know a
 * tool's parameter names or which ones are required, and calls it with
 * guesses.
 */
export function describeTools(tools: ToolDefinition[]): string {
  return tools
    .map(
      (tool) =>
        `- ${tool.name}: ${tool.description.trim()}\n  toolParams (JSON Schema): ${JSON.stringify(tool.parameters)}`,
    )
    .join("\n");
}
