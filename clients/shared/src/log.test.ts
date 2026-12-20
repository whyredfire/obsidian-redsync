import { describe, expect, it } from "vitest";

import { named, plain, redactor } from "./log";

describe("redactor", () => {
  const paths = ["Journal/Plan.md", "Journal/", "Photos/cat.png", "Ideas.md"];

  const redact = redactor(paths, "vault-1", [
    "/Users/me/Vault",
    "sync.example.com",
  ]);

  it("replaces paths and file names with codes that keep the extension", () => {
    const line = redact("Commit Journal/Plan.md (1a2b on 3c4d): ok.");
    expect(line).toMatch(
      /^Commit \[[0-9a-f]{12}\.md\] \(1a2b on 3c4d\): ok\.$/u
    );
    expect(redact("Folder Journal/ made")).toMatch(
      /^Folder \[[0-9a-f]{12}\/\] made$/u
    );
    expect(redact("copy of cat.png")).toMatch(
      /^copy of \[[0-9a-f]{12}\.png\]$/u
    );
  });

  it("replaces marked paths even when they are not known", () => {
    const message = `Change 5: ${named("Inbox/New idea.md")} version 1.`;
    expect(plain(message)).toBe("Change 5: Inbox/New idea.md version 1.");
    expect(redact(message)).toMatch(
      /^Change 5: \[[0-9a-f]{12}\.md\] version 1\.$/u
    );
  });

  it("gives a path the same code on every device of the vault, and another elsewhere", () => {
    const other = redactor(paths, "vault-1", []);
    expect(other("Ideas.md")).toBe(redact("Ideas.md"));
    expect(redactor(paths, "vault-2", [])("Ideas.md")).not.toBe(
      redact("Ideas.md")
    );
  });

  it("hides the vault's folder and the server in error messages", () => {
    const line = redact(
      "ENOENT: no such file or directory, open '/Users/me/Vault/Journal/Plan.md'; GET https://sync.example.com/v1 failed"
    );

    expect(line).not.toMatch(/Users|me\/Vault|Journal|Plan|sync\.example/u);
    expect(line).toContain("open '<hidden>/[");
    expect(line).toContain("https://<hidden>/v1");
  });
});
