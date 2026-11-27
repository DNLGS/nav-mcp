import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { AuthProfileStore } from "../src/infrastructure/AuthProfileStore.js";

test("an unreadable profile does not hide readable profiles", ({}, testInfo) => {
    const previousKey = process.env.AES_KEY;
    process.env.AES_KEY = randomBytes(32).toString("hex");
    const directory = testInfo.outputPath("profiles");
    const store = new AuthProfileStore(directory);
    const profile = { id: "demo", label: "Demo", category: "Test", site: "https://demo.example" };
    const state = { cookies: [], origins: [] };

    try {
        store.save(profile, state, false);
        expect(store.listWithStatus()).toEqual({ profiles: [profile] });

        writeFileSync(join(directory, "damaged.enc"), "synthetic invalid data");
        expect(store.listWithStatus()).toEqual({ profiles: [profile], unavailableProfileIds: ["damaged"] });
        expect(store.list()).toEqual([profile]);
        expect(store.load(profile.id)).toEqual(state);
        expect(() => store.load("damaged")).toThrow(/Could not read/);

        process.env.AES_KEY = "";
        expect(() => store.listWithStatus()).toThrow(/Set AES_KEY/);
    } finally {
        if (previousKey === undefined) delete process.env.AES_KEY;
        else process.env.AES_KEY = previousKey;
    }
});
