const assignmentFields = new Map<string, { description: string; prerequisite: string; insertBefore?: string }>([
  ["coordinate_bots", {
    description: "Use for work a teammate owns. The one way to hand work on. Give 1-4 IDs from list_bots, constraints, done_when and files. Results return here and resume you, so end your turn after sending. Never target whoever assigned you this work or anyone above it. End your turn to reply to them. Verify results and use rework true for corrections. Avoid acknowledgements to finished teammates and unchanged retries after refusal.",
    prerequisite: "Assignment IDs returned by earlier calls under this same request. Start after all finish successfully. Independent assignments can run in parallel.",
    insertBefore: "answers",
  }],
  ["start_thread", {
    description: "Use for separate jobs asked for, or a second model's opinion. Opens a job on yourself. Give a short title and complete instructions; mention it as #Title. For a second opinion use model_selection from list_models and report_back true. Open up to five per turn; a self-opened job cannot open more. To hand off work, use coordinate_bots for teammates (thread \"new\" opens a fresh thread on them). On refusal, do not retry it.",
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
