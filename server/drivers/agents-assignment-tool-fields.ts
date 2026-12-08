const assignmentFields = new Map<string, { description: string; prerequisite: string; insertBefore?: string }>([
  ["coordinate_bots", {
    description: "Assign work or ask a teammate. Use 1-4 IDs from list_bots and include constraints, done_when and needed files. Work goes to this room or your standing thread with the teammate. End your turn; results resume you here. Verify them and use rework true for corrections. End your turn to reply to your requester or their ancestors. Avoid acknowledgements to finished workers and unchanged retries after refusal.",
    prerequisite: "Assignment IDs returned by earlier calls under this same request. Start after all finish successfully. Independent assignments can run in parallel.",
    insertBefore: "answers",
  }],
  ["start_thread", {
    description: "Open a separate job on yourself without switching the selected conversation. Give a short title and complete instructions. Mention it as #Title. For a second opinion use model_selection from list_models and report_back true. Open up to five per turn. A self-opened job cannot open additional jobs. Use coordinate_bots for teammates. On refusal, tell the person what could not open.",
    prerequisite: "With report_back true, wait for these existing assignment IDs from the same request to finish successfully.",
  }],
]);

export function withAssignmentToolFields<T extends { name: string; description: string; inputSchema: { properties?: object } }>(tool: T) {
  const fields = assignmentFields.get(tool.name);
  const properties = tool.inputSchema.properties;
  if (!fields || !properties || Object.hasOwn(properties, "depends_on")) return tool;
  const entries = Object.entries(properties);
  const before = entries.findIndex(([name]) => name === fields.insertBefore);
  entries.splice(before === -1 ? entries.length : before, 0, ["depends_on", {
    type: "array", uniqueItems: true, items: { type: "string" }, description: fields.prerequisite,
  }]);
  return { ...tool, description: fields.description, inputSchema: { ...tool.inputSchema, properties: Object.fromEntries(entries) } };
}
