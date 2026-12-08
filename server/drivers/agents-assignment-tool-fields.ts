const assignmentFields = new Map<string, { prerequisite: string; insertBefore?: string }>([
  ["coordinate_bots", {
    prerequisite: "Wait for these assignment IDs from this request.",
    insertBefore: "answers",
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
  return { ...tool, inputSchema: { ...tool.inputSchema, properties: Object.fromEntries(entries) } };
}
