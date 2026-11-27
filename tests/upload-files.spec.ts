import { test, expect } from "@playwright/test";
import { mkdir, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { resolveUploadFiles } from "../src/infrastructure/UploadFiles.js";

test("upload path resolution accepts only regular files staged in the configured directory", async ({}, testInfo) => {
    const directory = testInfo.outputPath("uploads");
    const file = join(directory, "currículo.pdf");
    const previousDirectory = process.env.NAV_MCP_UPLOAD_DIR;
    process.env.NAV_MCP_UPLOAD_DIR = directory;
    try {
        await mkdir(join(directory, "folder"), { recursive: true });
        await writeFile(file, "synthetic resume");
        expect(await resolveUploadFiles(["currículo.pdf"])).toEqual([await realpath(file)]);
        for (const name of ["../outside.txt", "folder\\other.pdf", file, "file.txt:stream", "NUL.txt", "COM¹.txt", "a.pdf.", "a.pdf "]) {
            await expect(resolveUploadFiles([name])).rejects.toThrow("Provide plain file names from the upload directory.");
        }
        await expect(resolveUploadFiles(["currículo.pdf", "missing.pdf"])).rejects.toThrow(
            "All upload files must be existing regular files in the upload directory.",
        );
        await expect(resolveUploadFiles(["folder"])).rejects.toThrow(
            "All upload files must be existing regular files in the upload directory.",
        );
    } finally {
        if (previousDirectory === undefined) delete process.env.NAV_MCP_UPLOAD_DIR;
        else process.env.NAV_MCP_UPLOAD_DIR = previousDirectory;
    }
});

test("upload path resolution rejects a linked staging directory", async ({}, testInfo) => {
    const target = testInfo.outputPath("outside");
    const link = testInfo.outputPath("uploads");
    await mkdir(target, { recursive: true });
    await writeFile(join(target, "other.pdf"), "synthetic file");
    await symlink(target, link, process.platform === "win32" ? "junction" : "dir");

    const previousDirectory = process.env.NAV_MCP_UPLOAD_DIR;
    process.env.NAV_MCP_UPLOAD_DIR = link;
    try {
        await expect(resolveUploadFiles(["other.pdf"])).rejects.toThrow("The upload directory is unavailable.");
    } finally {
        if (previousDirectory === undefined) delete process.env.NAV_MCP_UPLOAD_DIR;
        else process.env.NAV_MCP_UPLOAD_DIR = previousDirectory;
    }
});
