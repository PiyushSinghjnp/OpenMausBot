const assignmentFields = new Map<string, { prerequisite: string; insertBefore?: string; description?: string }>([
  ["coordinate_bots", {
    prerequisite: "Wait for these assignment IDs from this request.",
    insertBefore: "answers",
    description: "Assign concrete work or ask 1–4 existing OpenMausBot teammates from list_bots. Include constraints, done_when and needed files. Route to this room or the standing work thread. End your turn after sending. Results resume you here; verify and use rework for fixes. Never target your assigner or anyone above them; end your turn to reply instead. Do not thank finished teammates or repeat refusals unchanged.",
  }],
  ["start_thread", {
    prerequisite: "With report_back, wait for assignment IDs from this request.",
  }],
]);

export function withAssignmentToolFields<T extends { name: string; description: string; inputSchema: { properties?: object } }>(tool: T) {
  const fields = assignmentFields.get(tool.name);
  const properties = tool.inputSchema.properties;
  if (!fields || !properties || Object.hasOwn(properties, "depends_on")) return tool;
  const entries = Object.entries(properties);
  const before = entries.findIndex(([name]) => name === fields.insertBefore);
  entries.splice(before === -1 ? entries.length : before, 0, ["depends_on", {
    type: "array", uniqueItems: true, items: { type: "string" },
    description: `${fields.prerequisite} verified:ID also requires a recorded effect for voice-owned work.`,
  }]);
  return { ...tool, description: fields.description ?? tool.description, inputSchema: { ...tool.inputSchema, properties: Object.fromEntries(entries) } };
}
