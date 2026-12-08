import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { describe, expect, it, vi } from "vitest";

import { attachNotFound } from "./attach-file-hint.ts";
import { createInternalAttachmentRoute } from "./routes/internal-attachment.ts";

describe("attach_file's hint when no file is at the path", () => {
  it("names this turn's own working folder, never the Local VM's on a Mac", () => {
    expect(attachNotFound("/tmp/report.pdf", "/Users/sam/.openmausbot/task-workspaces/bot/thread")).toBe("No file was found at /tmp/report.pdf. Save it under /Users/sam/.openmausbot/task-workspaces/bot/thread (your working folder) and pass its exact path.");
    expect(attachNotFound("C:\\tmp\\a.pdf", "D:\\omb\\task-workspaces\\bot")).toContain("D:\\omb\\task-workspaces\\bot");
    expect(attachNotFound("/x", undefined)).toBe("No file was found at /x. Save it under your working folder and pass its exact path.");
    expect(attachNotFound("/x", "/Users/sam/w")).not.toContain("/home/cua");
  });

  it.each([
    { inVm: false, expectedRoot: "/bot/workspace" },
    { inVm: true, expectedRoot: "/home/cua/workspace" },
  ])("returns the scoped working-folder hint for a missing file (Local VM: $inVm)", async ({ inVm, expectedRoot }) => {
    const path = "/tmp/report.pdf";
    const attachmentsDir = "/private/attachments";
    const json = vi.fn();
    const append = vi.fn();
    const handler = createInternalAttachmentRoute({
      turn: {}, conversation: () => ({}), spokenRequest: () => undefined,
      readBody: async () => ({ path }),
      prepare: async () => ({
        save: async () => { throw Object.assign(new Error("missing file"), { status: 404 }); },
        stillLive: () => true,
      }),
      alreadyShown: () => false, append, sentInTurn: () => undefined,
      attached: vi.fn(), remove: vi.fn(), discard: vi.fn(), recordEffect: vi.fn(),
      workspace: { inLocalVm: () => inVm, vmRoot: "/home/cua/workspace", roots: () => [attachmentsDir, "/bot/workspace"], attachmentsDir },
    });
    const url = new URL("http://localhost/api/internal/attach-file");
    const req = new IncomingMessage(new Socket());
    const res = new ServerResponse(req);
    await handler({ req, res, url, path: url.pathname, method: "POST", auth: { kind: "loopback", scopes: [] }, json, readBody: async () => ({}) });
    expect(json).toHaveBeenCalledExactlyOnceWith(res, 404, { error: attachNotFound(path, expectedRoot) });
    expect(append).not.toHaveBeenCalled();
  });
});
