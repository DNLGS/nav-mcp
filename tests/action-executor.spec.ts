import { once } from "node:events";
import { createServer } from "node:http";
import { expect, test } from "@playwright/test";
import { ActionExecutor, ClickButton, ClickModifier, ClickScroll } from "../src/core/ActionExecutor.js";
import { BrowserManager } from "../src/core/BrowserManager.js";
import { ContextManager } from "../src/core/ContextManager.js";
import { PageManager } from "../src/core/PageManager.js";

test("goTo reports navigation results and failures", async ({ browserName }) => {
    test.skip(browserName !== "chromium", "BrowserManager launches Chromium");

    const browser = new BrowserManager();
    const context = new ContextManager(browser);
    const pages = new PageManager(context);
    const executor = new ActionExecutor(pages);
    const server = createServer((request, response) => {
        if (request.url === "/redirect") {
            response.writeHead(302, { Location: "/" }).end();
        } else if (request.url === "/missing") {
            response.writeHead(404).end();
        } else {
            response.writeHead(200, { "Content-Type": "text/html" })
                .end("<title>Test page</title><h1 id='section'>Test page</h1>");
        }
    });

    try {
        await once(server.listen(0, "127.0.0.1"), "listening");
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("Expected a TCP address");
        const url = `http://127.0.0.1:${address.port}/`;

        await browser.launchBrowser(true);
        await context.createContext();
        const pageId = await pages.addPage();
        const page = pages.getPage(pageId);
        await page.route(`${url}offline`, route => route.abort("failed"));

        const redirected = await executor.goTo(`${url}redirect`, pageId);
        expect(redirected).toMatchObject({
            success: true,
            data: { status: 200, requestedUrl: `${url}redirect`, url, title: "Test page", redirected: true },
        });
        expect(redirected).not.toHaveProperty("error");

        expect(await executor.goTo(`${url}#section`, pageId)).toMatchObject({
            success: true,
            data: { status: null, url: `${url}#section`, redirected: false },
        });
        expect(await executor.goTo(`${url}missing`, pageId)).toMatchObject({
            success: false, error: "HTTP 404", data: { status: 404 },
        });
        expect(await executor.goTo(`${url}offline`, pageId)).toMatchObject({
            success: false, error: expect.stringMatching(/net::ERR_FAILED/), data: { status: null },
        });

        const missingPage = await executor.goTo(url, "missing-page");
        expect(missingPage).toMatchObject({ success: false, error: "Page not found" });
        expect(missingPage).not.toHaveProperty("data");
    } finally {
        try {
            await browser.closeBrowser();
        } finally {
            server.close();
            await once(server, "close");
        }
    }
});

test("click forwards options and reports errors", async ({ page }) => {
    const executor = new ActionExecutor(new PageManager(new ContextManager(new BrowserManager())));
    await page.setContent(`
        <button onmousedown="this.dataset.click = event.button + ':' + event.shiftKey">Target</button>
    `);
    const target = page.getByRole("button", { name: "Target" });

    expect(await executor.click(target, { trial: true })).toMatchObject({ success: true, action: "click" });
    expect(await target.getAttribute("data-click")).toBeNull();

    expect(await executor.click(target, {
        button: ClickButton.Middle,
        modifiers: [ClickModifier.Shift],
        scroll: ClickScroll.None,
    })).toMatchObject({ success: true, action: "click", duration: expect.any(Number) });
    await expect(target).toHaveAttribute("data-click", "1:true");

    expect(await executor.click(page.getByRole("button", { name: "Missing" }), { timeout: 200 })).toMatchObject({
        success: false,
        action: "click",
        error: expect.stringContaining("Timeout 200ms exceeded"),
    });
});
