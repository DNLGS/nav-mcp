import { lstat, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

const invalidFileNameCharacters = /[<>:"/\\|?*\u0000-\u001f\u007f]/u;
const windowsDeviceName = /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/iu;

function isFileName(name: string): boolean {
    return name.length > 0 && name === name.trim() && !name.endsWith(".")
        && !invalidFileNameCharacters.test(name) && !windowsDeviceName.test(name);
}

export async function resolveUploadFiles(fileNames: readonly string[]): Promise<string[]> {
    if (fileNames.length === 0 || fileNames.some(name => !isFileName(name))) {
        throw new Error("Provide plain file names from the upload directory.");
    }

    let directory: string;
    try {
        const configuredDirectory = resolve(process.env.NAV_MCP_UPLOAD_DIR || "uploads");
        if (!(await lstat(configuredDirectory)).isDirectory()) throw new Error();
        directory = await realpath(configuredDirectory);
    } catch {
        throw new Error("The upload directory is unavailable. Check NAV_MCP_UPLOAD_DIR or the local uploads directory.");
    }

    return Promise.all(fileNames.map(async name => {
        const path = join(directory, name);
        try {
            if (!(await lstat(path)).isFile()) throw new Error();
            const canonicalPath = await realpath(path);
            if (dirname(canonicalPath) !== directory) throw new Error();
            return canonicalPath;
        } catch {
            throw new Error("All upload files must be existing regular files in the upload directory.");
        }
    }));
}
