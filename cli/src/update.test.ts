import { afterAll, describe, expect, it } from "bun:test";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isNewer, update } from "./update";

describe("which release replaces this one", () => {
    it("takes newer releases, and the release a debug build came before", () => {
        expect(isNewer("0.2.3", "0.2.2")).toBe(true);
        expect(isNewer("0.10.0", "0.9.9")).toBe(true);
        expect(isNewer("0.2.3", "0.2.3-debug.0eabf3d")).toBe(true);
        expect(isNewer("0.2.2", "0.2.2")).toBe(false);
        expect(isNewer("0.2.2", "0.2.3-debug.0eabf3d")).toBe(false);
        expect(isNewer("0.2.1", "0.2.2")).toBe(false);
    });
});

describe("update", () => {
    // A release on a local server: its program is a script that reports the version it was asked to.
    let reports = "0.3.0";
    const server = Bun.serve({
        port: 0,
        fetch(request) {
            const url = new URL(request.url);
            if (url.pathname === "/latest") {
                const assets = ["x64", "arm64"].map((arch) => ({ name: `redsync-linux-${arch}`, browser_download_url: `${url.origin}/asset` }));
                return Response.json({ tag_name: "0.3.0", assets });
            }
            return new Response(`#!/bin/sh\necho ${reports}\n`);
        },
    });
    afterAll(() => server.stop());
    const releases = `${server.url}latest`;
    const program = () => {
        const folder = mkdtempSync(join(tmpdir(), "redsync-update-"));
        writeFileSync(join(folder, "redsync"), "old");
        return { folder, target: join(folder, "redsync") };
    };

    it("replaces the program with a newer release", async () => {
        const { folder, target } = program();
        expect(await update(releases, target, "0.2.2", "arm64")).toContain("Updated redsync 0.2.2 to 0.3.0");
        expect(readFileSync(target, "utf8")).toContain("echo 0.3.0");
        expect(readdirSync(folder)).toEqual(["redsync"]);
    });

    it("leaves an up-to-date program alone", async () => {
        const { target } = program();
        expect(await update(releases, target, "0.3.0", "arm64")).toContain("up to date");
        expect(readFileSync(target, "utf8")).toBe("old");
    });

    it("keeps the old program when the download is not the release it claims to be", async () => {
        reports = "0.1.0";
        const { folder, target } = program();
        await expect(update(releases, target, "0.2.2", "x64")).rejects.toThrow("reports 0.1.0, not 0.3.0");
        expect(readFileSync(target, "utf8")).toBe("old");
        expect(readdirSync(folder)).toEqual(["redsync"]);
        reports = "0.3.0";
    });

    it("asks for sudo when it cannot write next to the program", async () => {
        const { folder, target } = program();
        chmodSync(folder, 0o555);
        await expect(update(releases, target, "0.2.2", "arm64")).rejects.toThrow("sudo redsync update");
        chmodSync(folder, 0o755);
        expect(readFileSync(target, "utf8")).toBe("old");
    });

    it("refuses processors without a release", async () => {
        await expect(update(releases, program().target, "0.2.2", "ia32")).rejects.toThrow("no release for this processor");
    });
});
