import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { chromium } from "playwright";
import { AuthRecorder } from "../src/ai/AuthRecorder.js";
import { AuthProfileStore } from "../src/infrastructure/AuthProfileStore.js";

test("the isolated recorder saves site state only after user confirmation", async ({ browserName }, testInfo) => {
    test.skip(browserName !== "chromium", "The recorder launches Chromium");
    const stateMarker = randomUUID();
    const fixture = createServer((_, response) => {
        response.writeHead(200, { "Content-Type": "text/html" });
        response.end(`<title>Demo login</title><button id="demo-login">Log in</button>
            <script>document.getElementById('demo-login').onclick = () => {
                document.cookie = 'demo-session=${stateMarker}; path=/';
                localStorage.setItem('account', 'demo');
            };</script>`);
    });

    const previousKey = process.env.AES_KEY;
    process.env.AES_KEY = randomBytes(32).toString("hex");
    const directory = testInfo.outputPath("profiles");
    const store = new AuthProfileStore(directory);
    const browser = await chromium.launch();
    const recorder = new AuthRecorder(store, async () => browser);
    try {
        await once(fixture.listen(0, "127.0.0.1"), "listening");
        const address = fixture.address();
        if (!address || typeof address === "string") throw new Error("Expected TCP address");
        const site = `http://127.0.0.1:${address.port}`;
        const profile = { id: "demo-sales", category: "Sales", label: "Demo <account>", site };
        const recording = await recorder.start({ profileId: profile.id, category: profile.category, label: profile.label, url: site });
        expect(recording.status).toBe("awaiting-user");

        const context = browser.contexts()[0]!;
        const control = context.pages().find(page => page.url() === "https://auth-recorder.invalid/")!;
        const login = context.pages().find(page => page !== control)!;
        await expect(login).toHaveURL(`${site}/`);
        await expect(control.getByText(profile.label, { exact: false })).toBeVisible();
        expect(await login.evaluate(() => typeof (window as unknown as Record<string, unknown>).completeLocalRecording)).toBe("undefined");
        await login.getByRole("button", { name: "Log in" }).click();
        await context.addCookies([{ name: "unrelated", value: "demo", url: "https://other.example.test" }]);

        const save = control.getByRole("button", { name: "Salvar sessão" });
        await save.evaluate(element => (element as HTMLButtonElement).click());
        expect(recorder.status(recording.recordingId).status).toBe("awaiting-user");
        expect(store.list()).toEqual([]);

        await save.click();
        await expect.poll(() => recorder.status(recording.recordingId).status).toBe("saved");
        expect(store.list()).toEqual([profile]);
        expect(store.list()[0]).not.toHaveProperty("state");
        const state = store.load(profile.id);
        expect(state.cookies.map(cookie => cookie.name)).toEqual(["demo-session"]);
        expect(state.origins).toEqual([{ origin: site, localStorage: [{ name: "account", value: "demo" }], indexedDB: [] }]);
        expect(readFileSync(join(directory, `${profile.id}.enc`)).includes(Buffer.from(stateMarker))).toBe(false);
        expect(() => store.save(profile, state, false)).toThrow(/already in use/);
        expect(() => store.save({ ...profile, site: "https://other.example.test" }, state, true)).toThrow(/different site/);
        expect(() => store.load("../profile")).toThrow(/Invalid authentication profile ID/);
    } finally {
        try {
            await recorder.close();
            await browser.close();
        } finally {
            if (previousKey === undefined) delete process.env.AES_KEY;
            else process.env.AES_KEY = previousKey;
            if (fixture.listening) {
                const closed = once(fixture, "close");
                fixture.close();
                fixture.closeAllConnections();
                await closed;
            }
        }
    }
});
