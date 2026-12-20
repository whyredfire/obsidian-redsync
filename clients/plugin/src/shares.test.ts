import { plainCodec } from "@redsync/shared/codec";
import { encryptedCodec, newVaultKeys } from "@redsync/shared/crypto";
import { describe, expect, it } from "vitest";

import {
  cannotShare,
  movedTo,
  openSeal,
  ownedByVault,
  scopedCodec,
  sealOf,
} from "./shares";

describe("which engine owns a path", () => {
  const folders = ["Agents/Project"];

  it("leaves the shared folder and everything in it to the share", () => {
    expect(ownedByVault("Agents/Project/", folders)).toBe(false);
    expect(ownedByVault("Agents/Project/Plan.md", folders)).toBe(false);
    expect(ownedByVault("Agents/Project/Deep/", folders)).toBe(false);
  });

  it("keeps folders next to it, and the folders around it, for the vault", () => {
    expect(ownedByVault("Agents/ProjectA/Plan.md", folders)).toBe(true);
    expect(ownedByVault("Agents/Project.md", folders)).toBe(true);
    expect(ownedByVault("Agents/", folders)).toBe(true);
    expect(ownedByVault("Journal.md", folders)).toBe(true);
  });
});

describe("folders that can be shared", () => {
  it("refuses the vault, a shared folder, and folders inside or around one", () => {
    const folders = ["Agents/Project"];
    expect(cannotShare("", folders)).not.toBeNull();
    expect(cannotShare("Agents/Project", folders)).not.toBeNull();
    expect(cannotShare("Agents/Project/Deep", folders)).not.toBeNull();
    expect(cannotShare("Agents", folders)).not.toBeNull();
    expect(cannotShare("Agents/ProjectA", folders)).toBeNull();
  });
});

describe("renames", () => {
  it("follow the folder itself and the folders around it", () => {
    expect(movedTo("Agents/Project", "Agents/Project", "Agents/Renamed")).toBe(
      "Agents/Renamed"
    );
    expect(movedTo("Agents/Project", "Agents", "AI")).toBe("AI/Project");
    expect(movedTo("Agents/Project", "Agents/Pro", "X")).toBeNull();
    expect(movedTo("Agents/Project", "Journal", "Diary")).toBeNull();
  });
});

describe("scoped codec", () => {
  let folder = "Agents/Project";
  const codec = scopedCodec(plainCodec, () => folder);

  it("sends paths relative to the shared folder and brings them back inside it", async () => {
    expect(await codec.pathId("Agents/Project/Plan.md")).toBe("Plan.md");
    expect(await codec.pathId("Agents/Project/Deep/")).toBe("Deep/");

    const encoded = await codec.encodeMeta({
      path: "Agents/Project/Plan.md",
      mtime: 1,
      size: 2,
    });

    expect(JSON.parse(encoded).path).toBe("Plan.md");
    const decoded = await codec.decodeMeta(encoded);
    expect(decoded.path).toBe("Agents/Project/Plan.md");
  });

  it("follows the folder when it is renamed", async () => {
    const encoded = await codec.encodeMeta({
      path: "Agents/Project/Plan.md",
      mtime: 1,
      size: 2,
    });

    folder = "AI/Project";
    const decoded = await codec.decodeMeta(encoded);
    expect(decoded.path).toBe("AI/Project/Plan.md");
    folder = "Agents/Project";
  });

  it("refuses paths outside the folder rather than sending them", async () => {
    await expect(codec.pathId("Journal.md")).rejects.toThrow();
    await expect(codec.pathId("Agents/Project/")).rejects.toThrow();
  });
});

describe("seals", () => {
  it("hold the folder and passphrase, readable only with the vault's key", async () => {
    const { kdfSalt, keyCheck } = await newVaultKeys(
      "correct horse battery staple"
    );

    const vault = await encryptedCodec(
      "correct horse battery staple",
      kdfSalt,
      keyCheck
    );

    const seal = await sealOf(vault, {
      path: "Agents/Project",
      passphrase: "secret",
    });

    expect(seal).not.toContain("Agents");
    expect(await openSeal(vault, seal)).toEqual({
      path: "Agents/Project",
      passphrase: "secret",
    });
    const other = await newVaultKeys("another passphrase");
    await expect(
      openSeal(
        await encryptedCodec(
          "another passphrase",
          other.kdfSalt,
          other.keyCheck
        ),
        seal
      )
    ).rejects.toThrow();
    await expect(
      openSeal(
        plainCodec,
        JSON.stringify({ path: "../escape/", passphrase: null })
      )
    ).rejects.toThrow();
  });
});
