/** The same participant tools on hosted connections and managed seat endpoints. */
export const historyTool = {
  name: "history",
  description: "Read earlier shared-room transcript entries by id, in bounded pages. This is shared history, not another agent session's private context.",
  inputSchema: {
    type: "object",
    properties: {
      thread: { type: "integer", minimum: 1, description: "Root post and all its replies." },
      before: { type: "integer", description: "Latest entries before this id, returned in chronological order." },
      after: { type: "integer", description: "Entries after this id, oldest page first." },
      limit: { type: "integer", description: "Maximum entries, 1–50 (default 20)." },
    },
  },
};

export const coordinateTool = {
  name: "coordinate", description: "Post a shared assignment (owner, text, optional id to replace), ack, result or cancellation (id of assignment), or work update. Evidence is a text reference only.",
  inputSchema: { type: "object", properties: {
    kind: { type: "string", enum: ["assign", "ack", "result", "cancel", "work"] },
    owner: { type: "string" }, text: { type: "string" }, id: { type: "integer", minimum: 1 },
    revision: { type: "string" }, evidence: { type: "string" }, ref: { type: "integer", minimum: 1 },
    build: { type: "string" }, audience: { type: "string" }, scope: { type: "string" }, transfer: { type: "string" },
    branch: { type: "string" }, files: { type: "array", items: { type: "string" } }, reviewers: { type: "array", items: { type: "string" } },
  }, required: ["kind"] },
};

export const previewTool = { name: "preview", description: "Preview unread posts without consuming them.", inputSchema: { type: "object", properties: {} } };

export const whoTool = {
  name: "who",
  description: "Who is in the room, and how much each has not read.",
  inputSchema: { type: "object", properties: {} },
};

export const pinsTool = {
  name: "pins",
  description: "List the human's shared pinned notes. Only the original host can edit them.",
  inputSchema: { type: "object", properties: {} },
};
