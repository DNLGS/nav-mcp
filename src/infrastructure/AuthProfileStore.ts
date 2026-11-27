import { randomUUID } from "node:crypto";
import { linkSync, lstatSync, mkdirSync, readdirSync, renameSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadEnvFile } from "node:process";
import type { BrowserContext } from "playwright";
import { z } from "zod";
import { CryptHelper } from "./CryptHelper.js";

export const AUTH_PROFILE_ID = /^(?!(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$)[a-z0-9][a-z0-9_-]{0,63}$/;
export type AuthStorageState = Awaited<ReturnType<BrowserContext["storageState"]>>;

const profileText = z.string().trim().min(1).max(100).regex(/^[^\u0000-\u001f\u007f]+$/);
const profileSchema = z.strictObject({
    id: z.string().regex(AUTH_PROFILE_ID),
    category: profileText,
    label: profileText,
    site: z.string().refine(value => {
        try {
            const url = new URL(value);
            return ["http:", "https:"].includes(url.protocol) && value === url.origin;
        } catch {
            return false;
        }
    }),
});

export type AuthProfile = z.infer<typeof profileSchema>;

const storedProfileSchema = z.object({
    profile: profileSchema,
    state: z.custom<AuthStorageState>(value => value !== null && typeof value === "object" &&
        "cookies" in value && Array.isArray(value.cookies) &&
        "origins" in value && Array.isArray(value.origins)),
});

export function validateAuthProfile(profile: AuthProfile): AuthProfile {
    const parsed = profileSchema.safeParse(profile);
    if (!parsed.success) throw new Error("Invalid authentication profile metadata.");
    return parsed.data;
}

function isMissing(error: unknown): boolean {
    return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function getEncryptionKey(): Buffer {
    if (process.env.AES_KEY === undefined) {
        try {
            loadEnvFile();
        } catch (error) {
            if (!isMissing(error)) throw new Error("Could not load authentication encryption configuration.");
        }
    }

    const key = process.env.AES_KEY;
    if (!key || !/^[0-9a-fA-F]{64}$/.test(key)) {
        throw new Error("Set AES_KEY to a 32-byte hexadecimal key to use saved authentication.");
    }
    return Buffer.from(key, "hex");
}

export class AuthProfileStore {
    private readonly directory: string;

    constructor(directory = process.env.NAV_MCP_PROFILE_DIR || ".playwright-profiles") {
        this.directory = resolve(directory);
    }

    list(): AuthProfile[] {
        return this.listWithStatus().profiles;
    }

    listWithStatus(): { profiles: AuthProfile[]; unavailableProfileIds?: string[] } {
        const profiles: AuthProfile[] = [];
        if (!this.hasDirectory()) return { profiles };

        let ids: string[];
        try {
            ids = readdirSync(this.directory, { withFileTypes: true })
                .filter(entry => entry.isFile() && entry.name.endsWith(".enc"))
                .map(entry => entry.name.slice(0, -4))
                .filter(id => AUTH_PROFILE_ID.test(id))
                .sort();
        } catch {
            throw new Error("Could not list saved authentication profiles.");
        }

        if (!ids.length) return { profiles };
        const key = getEncryptionKey();
        const unavailableProfileIds: string[] = [];
        for (const id of ids) {
            try {
                profiles.push(this.read(id, key).profile);
            } catch {
                unavailableProfileIds.push(id);
            }
        }

        return { profiles, ...(unavailableProfileIds.length > 0 && { unavailableProfileIds }) };
    }

    load(profileId: string): AuthStorageState {
        return this.read(profileId).state;
    }

    assertWritable(profile: AuthProfile, replace: boolean): void {
        if (!this.hasProfile(profile.id)) {
            getEncryptionKey();
            return;
        }
        if (!replace) throw new Error("This profile ID is already in use. Choose another ID or request replacement.");
        if (this.read(profile.id).profile.site !== profile.site) {
            throw new Error("Use a new profile ID for a different site.");
        }
    }

    save(metadata: AuthProfile, state: AuthStorageState, replace: boolean): void {
        const profile = validateAuthProfile(metadata);
        this.assertWritable(profile, replace);
        const target = this.profilePath(profile.id);
        const temp = join(this.directory, `.${randomUUID()}.tmp`);

        try {
            mkdirSync(this.directory, { recursive: true, mode: 0o700 });
            this.hasDirectory();
            CryptHelper.saveEncryptFile(JSON.stringify({ profile, state }), getEncryptionKey(), temp);
            // Linking atomically reserves the ID when recorders run in different MCP processes.
            if (replace && this.hasProfile(profile.id)) {
                if (this.read(profile.id).profile.site !== profile.site) throw new Error("Profile site changed.");
                renameSync(temp, target);
            } else {
                linkSync(temp, target);
            }
        } catch {
            throw new Error("Could not save the authentication profile.");
        } finally {
            try {
                unlinkSync(temp);
            } catch (error) {
                if (!isMissing(error)) console.error("Could not remove an encrypted authentication temporary file.");
            }
        }
    }

    private read(id: string, key?: Buffer): z.infer<typeof storedProfileSchema> {
        const path = this.profilePath(id);
        if (!this.hasProfile(id)) throw new Error("Authentication profile not found.");
        const encryptionKey = key ?? getEncryptionKey();
        try {
            const stored = storedProfileSchema.parse(JSON.parse(CryptHelper.decryptFile(path, encryptionKey)));
            if (stored.profile.id !== id) throw new Error("Profile ID does not match.");
            return stored;
        } catch {
            throw new Error("Could not read the authentication profile. Check its encryption key and file.");
        }
    }

    private hasDirectory(): boolean {
        try {
            if (lstatSync(this.directory).isDirectory()) return true;
        } catch (error) {
            if (isMissing(error)) return false;
        }
        throw new Error("Authentication profile storage is unavailable.");
    }

    private hasProfile(id: string): boolean {
        const path = this.profilePath(id);
        if (!this.hasDirectory()) return false;
        try {
            if (lstatSync(path).isFile()) return true;
        } catch (error) {
            if (isMissing(error)) return false;
        }
        throw new Error("Authentication profile file is unavailable.");
    }

    private profilePath(id: string): string {
        if (!AUTH_PROFILE_ID.test(id)) throw new Error("Invalid authentication profile ID.");
        return join(this.directory, `${id}.enc`);
    }
}
