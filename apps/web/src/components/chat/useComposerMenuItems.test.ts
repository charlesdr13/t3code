import { describe, expect, it } from "vite-plus/test";

import { buildBuiltInSlashCommandItems } from "./useComposerMenuItems";

const gt = ((strings: TemplateStringsArray) => strings.join("")) as unknown as Parameters<
  typeof buildBuiltInSlashCommandItems
>[1];
const available = {
  sideChatAvailable: false,
  sideChatDisabledReason: null,
  freshSessionAvailable: false,
};

describe("built-in slash commands", () => {
  it("offers /resume only when the thread has a project", () => {
    const names = (resumeAvailable: boolean) =>
      buildBuiltInSlashCommandItems({ ...available, resumeAvailable }, gt).map((i) => i.command);
    expect(names(true)).toContain("resume");
    expect(names(false)).not.toContain("resume");
  });
});
