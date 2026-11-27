import { expect, test } from "@playwright/test";
import { SessionManager } from "../src/ai/SessionManager.js";

test("a browser disconnect closes the session and releases its timer", async ({ browserName }) => {
    test.skip(browserName !== "chromium", "BrowserManager launches Chromium");
    const session = await SessionManager.create(true);
    try {
        expect(session.isClosed()).toBe(false);
        // Close the underlying browser to reproduce a disconnect outside the session API.
        await session["browser"].getBrowser().close();
        expect(session.isClosed()).toBe(true);
        expect(session.remaining).toBe(0);
    } finally {
        await session.closeBrowserSession();
    }
});
