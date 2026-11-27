import { EventEmitter, once } from "node:events";
import { createServer as createHttpServer } from "node:http";
import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { InMemoryTransport, type CallToolResult, type JSONRPCErrorResponse, type JSONRPCResultResponse } from "@modelcontextprotocol/server";
import { expect, test } from "@playwright/test";
import { AuthProfileStore } from "../src/infrastructure/AuthProfileStore.js";
import { createMCPServer } from "../src/mcp/server.js";

function createTestClient(server: ReturnType<typeof createMCPServer>) {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const replies = new EventEmitter();
    clientTransport.onmessage = message => {
        if ("id" in message) replies.emit(String(message.id), message);
    };
    let nextId = 0;

    async function request(method: string, params?: Record<string, unknown>) {
        const id = ++nextId;
        const [[reply]] = await Promise.all([
            once(replies, String(id), { signal: AbortSignal.timeout(10_000) }),
            clientTransport.send({ jsonrpc: "2.0", id, method, ...(params && { params }) }),
        ]);
        return reply as JSONRPCResultResponse | JSONRPCErrorResponse;
    }

    async function connect() {
        await server.connect(serverTransport);
        await clientTransport.start();
        const initialized = await request("initialize", {
            protocolVersion: "2025-11-25",
            capabilities: {},
            clientInfo: { name: "integration-test", version: "1" },
        });
        expect(initialized).toHaveProperty("result.protocolVersion", "2025-11-25");
        await clientTransport.send({ jsonrpc: "2.0", method: "notifications/initialized" });
        return initialized;
    }

    function call(name: string, args: object = {}) {
        return request("tools/call", { name, arguments: args });
    }

    async function toolResult(name: string, args?: object): Promise<CallToolResult> {
        const reply = await call(name, args);
        if ("error" in reply) throw new Error(`${name}: ${reply.error.message}`);
        const result = reply.result as CallToolResult;
        expect(result.isError, name).not.toBe(true);
        return result;
    }

    async function jsonResult<T = unknown>(name: string, args?: object): Promise<T> {
        const content = (await toolResult(name, args)).content?.[0];
        if (content?.type !== "text") throw new Error(`Expected text from ${name}`);
        return JSON.parse(content.text) as T;
    }

    return { connect, request, call, toolResult, jsonResult };
}

test("MCP session opens, navigates and inspects two browser tabs", async ({ browserName }) => {
    test.skip(browserName !== "chromium", "BrowserManager launches Chromium");

    const pendingResponses = new Map<string, () => void>();
    let slowPageReferer: string | undefined;
    const fixture = createHttpServer((request, response) => {
        const path = request.url;
        // A pending image keeps the load event from firing after DOMContentLoaded.
        if (path === "/pending-image") return;
        if (path === "/slow-page") {
            slowPageReferer = request.headers.referer;
            response.writeHead(200, { "Content-Type": "text/html", "Cache-Control": "no-store" }).end(
                '<title>Slow page</title><img src="/pending-image" alt="">',
            );
            return;
        }
        if (path === "/controls") {
            response.writeHead(200, { "Content-Type": "text/html" }).end(`
                <title>Controls</title>
                <section aria-label="Customer">
                    <label>Plan <select id="plan"><option value="basic">Basic</option><option value="pro">Pro</option></select></label>
                    <label>Agree <input type="checkbox" id="agree"></label>
                    <button onclick="if (plan.value === 'pro' && agree.checked) window.open('/confirmation', '_blank')">Save</button>
                </section>
                <section aria-label="Supplier"><button>Save</button></section>
            `);
            return;
        }
        if (path === "/confirmation") {
            response.writeHead(200, { "Content-Type": "text/html" }).end("<title>Confirmation</title><h1>Customer saved</h1>");
            return;
        }
        if (path !== "/clients" && path !== "/orders") {
            response.writeHead(404).end();
            return;
        }

        const title = path === "/clients" ? "Clients" : "Orders";
        const extraHtml = path === "/orders" ? `<p>&#x1F680;${"x".repeat(20_000)}End of orders</p>` : "";
        pendingResponses.set(path, () => {
            response.writeHead(200, { "Content-Type": "text/html" }).end(
                `<title>${title}</title><h1>${title}</h1>
                <label>Reference <input id="reference"></label><label>Reference draft <input></label>
                <button onclick="document.querySelector('#saved-reference').textContent = document.querySelector('#reference').value + (event.shiftKey ? ' with Shift' : '')">Save</button>
                <button>Save draft</button><output id="saved-reference"></output>${extraHtml}`,
            );
        });
        // Releasing both documents together requires the two tabs to navigate concurrently.
        if (pendingResponses.size === 2) {
            for (const respond of pendingResponses.values()) respond();
            pendingResponses.clear();
        }
    });

    const server = createMCPServer();
    const { connect, request, call, toolResult, jsonResult } = createTestClient(server);
    let closeSession = false;

    try {
        await once(fixture.listen(0, "127.0.0.1"), "listening");
        const address = fixture.address();
        if (!address || typeof address === "string") throw new Error("Expected a TCP address");
        const clientsUrl = `http://127.0.0.1:${address.port}/clients`;
        const ordersUrl = `http://127.0.0.1:${address.port}/orders`;
        const slowPageUrl = `http://127.0.0.1:${address.port}/slow-page`;

        expect(await connect()).toHaveProperty("result.instructions", expect.stringContaining("verify the result"));

        const discovered = await request("tools/list");
        if ("error" in discovered) throw new Error(discovered.error.message);
        const tools = discovered.result.tools as { name: string }[];
        expect(tools.map(tool => tool.name).sort()).toEqual([
            "add-page-context", "click", "close-session", "create-session", "fill", "get-auth-recording", "get-element-info",
            "get-element-snapshot", "get-page-html", "get-page-info", "get-page-screenshot",
            "get-page-snapshot", "go-to", "list-auth-profiles", "list-pages", "list-sessions", "new-page",
            "select-option", "set-checked", "start-auth-recording", "upload-files",
        ]);
        expect(tools.find(tool => tool.name === "create-session")).toHaveProperty(
            "inputSchema.required", ["headless"],
        );
        expect(tools.find(tool => tool.name === "go-to")).toHaveProperty(
            "inputSchema.properties.requests.items.properties.options.properties",
            expect.objectContaining({
                waitUntil: expect.objectContaining({
                    description: expect.any(String),
                    enum: expect.arrayContaining(["load", "domcontentloaded", "networkidle", "commit"]),
                }),
                timeout: expect.objectContaining({ description: expect.any(String) }),
                referer: expect.objectContaining({ description: expect.any(String) }),
            }),
        );

        const noSession = await call("new-page");
        expect("error" in noSession || noSession.result.isError).toBe(true);
        closeSession = true;
        expect(await jsonResult("create-session", { headless: true })).toEqual({ status: "ready" });
        const { pageId: clients } = await jsonResult<{ pageId: string }>("new-page");
        const { pageId: orders } = await jsonResult<{ pageId: string }>("new-page");
        expect(clients).not.toBe(orders);

        const requests = [{ pageId: clients, url: clientsUrl }, { pageId: orders, url: ordersUrl }];
        const duplicate = await call("go-to", { requests: [requests[0], requests[0]] });
        expect("error" in duplicate || duplicate.result.isError).toBe(true);
        expect(await jsonResult("go-to", { requests })).toMatchObject({ results: [
            { pageId: clients, success: true, data: { url: clientsUrl, title: "Clients" } },
            { pageId: orders, success: true, data: { url: ordersUrl, title: "Orders" } },
        ] });

        await jsonResult("add-page-context", { pageId: clients, context: "Customer records" });
        expect(await jsonResult("list-pages")).toMatchObject({ pages: [
            { id: clients, url: clientsUrl, context: "Customer records" },
            { id: orders, url: ordersUrl },
        ] });
        expect(await jsonResult("get-page-info", { pageId: clients })).toMatchObject({ url: clientsUrl, title: "Clients" });
        expect(await jsonResult("get-page-snapshot", { pageId: clients })).toMatchObject({ snapshot: expect.stringMatching(/heading "Clients"/) });
        const firstChunk = await jsonResult<{ html: string; totalChars: number; truncated: boolean; nextOffset: number }>(
            "get-page-html", { pageId: orders },
        );
        expect(firstChunk).toMatchObject({ html: expect.stringContaining("<h1>Orders</h1>"), truncated: true, nextOffset: 20_000 });
        const firstChars = [...firstChunk.html];
        expect(firstChars).toHaveLength(20_000);
        const remainingHtml = await jsonResult<{ html: string }>("get-page-html", { pageId: orders, offset: firstChunk.nextOffset });
        expect(remainingHtml).toMatchObject({ html: expect.stringContaining("End of orders"), truncated: false, totalChars: firstChunk.totalChars });
        expect(remainingHtml).not.toHaveProperty("nextOffset");
        expect([...(firstChunk.html + remainingHtml.html)]).toHaveLength(firstChunk.totalChars);
        const emoji = "\u{1F680}";
        const emojiOffset = firstChars.indexOf(emoji);
        expect(emojiOffset).toBeGreaterThanOrEqual(0);
        expect(await jsonResult("get-page-html", { pageId: orders, offset: emojiOffset, maxChars: 1 })).toMatchObject({
            html: emoji, nextOffset: emojiOffset + 1,
        });

        const screenshot = await toolResult("get-page-screenshot", { pageId: clients });
        const image = screenshot.content?.find(item => item.type === "image");
        expect(image?.mimeType).toBe("image/png");
        expect(Buffer.from(image?.data ?? "", "base64").subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");

        expect(await jsonResult("get-element-info", {
            pageId: clients, selector: { by: "role", role: "button", name: "Save" },
        })).toMatchObject({ elements: [{ text: "Save" }, { text: "Save draft" }] });
        expect(await jsonResult("get-element-info", {
            pageId: clients, selector: { by: "role", role: "button", name: "Save", exact: true },
        })).toMatchObject({ elements: [{ text: "Save", visible: true, enabled: true }] });
        expect(await jsonResult("get-element-snapshot", {
            pageId: clients, selector: { by: "label", label: "Reference", exact: true },
        })).toMatchObject({ snapshot: expect.stringMatching(/textbox "Reference"/) });

        const referenceInput = { pageId: clients, selector: { by: "label", label: "Reference", exact: true } };
        const saveButton = { pageId: clients, selector: { by: "role", role: "button", name: "Save", exact: true } };
        const value = "Customer 42";
        const fillResult = await jsonResult("fill", { ...referenceInput, value, options: { timeout: 1000 } });
        expect(fillResult).toMatchObject({ success: true, action: "fill", duration: expect.any(Number) });
        expect(JSON.stringify(fillResult)).not.toContain(value);

        expect(await jsonResult("click", { ...saveButton, options: { trial: true, timeout: 1000 } })).toMatchObject({
            success: true, action: "click",
        });
        expect(await jsonResult("get-page-html", { pageId: clients })).toMatchObject({
            html: expect.stringContaining('<output id="saved-reference"></output>'),
        });

        expect(await jsonResult("click", {
            ...saveButton, options: { button: "left", modifiers: ["Shift"], scroll: "none", timeout: 1000 },
        })).toMatchObject({ success: true, action: "click", duration: expect.any(Number) });
        expect(await jsonResult("get-page-html", { pageId: clients })).toMatchObject({
            html: expect.stringContaining('<output id="saved-reference">Customer 42 with Shift</output>'),
        });

        expect(await jsonResult("fill", { ...referenceInput, value: "", options: { timeout: 1000 } })).toMatchObject({
            success: true, action: "fill",
        });
        await jsonResult("click", { ...saveButton, options: { timeout: 1000 } });
        expect(await jsonResult("get-page-html", { pageId: clients })).toMatchObject({
            html: expect.stringContaining('<output id="saved-reference"></output>'),
        });

        const rejectedValue = "Rejected test value";
        const failedFill = await call("fill", { ...saveButton, value: rejectedValue, options: { timeout: 500 } });
        if ("error" in failedFill) throw new Error("Expected a fill action result");
        const failedFillResult = failedFill.result as CallToolResult;
        expect(failedFillResult.isError).toBe(true);
        expect(JSON.stringify(failedFillResult)).not.toContain(rejectedValue);
        const failedFillContent = failedFillResult.content?.[0];
        if (failedFillContent?.type !== "text") throw new Error("Expected text from fill");
        expect(JSON.parse(failedFillContent.text)).toMatchObject({ success: false, action: "fill", error: expect.any(String) });

        expect(await jsonResult("go-to", { requests: [
            { pageId: clients, url: slowPageUrl, options: { waitUntil: "domcontentloaded", timeout: 3000, referer: clientsUrl } },
            { pageId: "unknown-page", url: slowPageUrl },
        ] })).toMatchObject({ results: [
            { pageId: clients, success: true, data: { url: slowPageUrl, title: "Slow page" } },
            { pageId: "unknown-page", success: false, error: "Page not found" },
        ] });
        expect(slowPageReferer).toBe(clientsUrl);
        const failedNavigation = await call("go-to", { requests: [{
            pageId: orders, url: slowPageUrl, options: { waitUntil: "load", timeout: 500 },
        }] });
        if ("error" in failedNavigation) throw new Error(failedNavigation.error.message);
        const failedResult = failedNavigation.result as CallToolResult;
        expect(failedResult.isError).toBe(true);
        const failedContent = failedResult.content?.[0];
        if (failedContent?.type !== "text") throw new Error("Expected navigation results");
        expect(JSON.parse(failedContent.text)).toMatchObject({ results: [
            { pageId: orders, success: false, error: expect.stringMatching(/Timeout 500ms exceeded/) },
        ] });

        const origin = new URL(clientsUrl).origin;
        const controlsUrl = `${origin}/controls`;
        expect(await jsonResult("go-to", { requests: [
            { sessionId: "inactive", pageId: "other-page", url: controlsUrl },
            { pageId: clients, url: controlsUrl },
        ] })).toMatchObject({ results: [
            { pageId: "other-page", success: false, error: expect.stringContaining("No active browser session") },
            { pageId: clients, success: true, data: { url: controlsUrl, title: "Controls" } },
        ] });
        const { snapshot, snapshotId } = await jsonResult<{ snapshot: string; snapshotId: string }>(
            "get-page-snapshot", { pageId: clients },
        );
        const references = Array.from(snapshot.matchAll(/button "Save" \[ref=((?:f\d+)?e\d+)\]/g), match => match[1]);
        expect(references, snapshot).toHaveLength(2);
        const customerRef = snapshot.match(/region "Customer"[^]+?button "Save" \[ref=((?:f\d+)?e\d+)\]/)?.[1];
        expect(customerRef).toBeDefined();
        const saveCustomer = {
            pageId: clients,
            selector: { by: "ref", snapshotId, ref: customerRef },
            options: { timeout: 2_000 },
        };
        await jsonResult("select-option", {
            pageId: clients, selector: { by: "label", label: "Plan" }, option: { label: "Pro" },
        });
        await jsonResult("set-checked", {
            pageId: clients, selector: { by: "label", label: "Agree" }, checked: true,
        });
        await jsonResult("click", saveCustomer);
        const list = () => jsonResult<{ pages: { id: string; url: string }[] }>("list-pages");
        await expect.poll(async () => (await list()).pages.map(page => page.url)).toContain(`${origin}/confirmation`);
        const popup = (await list()).pages.find(page => page.url === `${origin}/confirmation`);
        if (!popup) throw new Error("Expected the confirmation tab");
        expect(await jsonResult("get-page-snapshot", { pageId: popup.id })).toMatchObject({
            snapshot: expect.stringContaining('heading "Customer saved"'),
        });
        await jsonResult("go-to", { requests: [{ pageId: clients, url: `${origin}/controls` }] });
        const stale = await call("click", saveCustomer);
        expect("error" in stale || stale.result.isError).toBe(true);

        expect(await jsonResult("close-session")).toEqual({ status: "closed" });
        closeSession = false;
        const closed = await call("list-pages");
        expect("error" in closed || closed.result.isError).toBe(true);
    } finally {
        try {
            if (closeSession) await toolResult("close-session");
        } finally {
            try {
                await server.close();
            } finally {
                const closed = once(fixture, "close");
                fixture.close();
                fixture.closeAllConnections();
                await closed;
            }
        }
    }
});

test("MCP keeps two saved accounts on the same site isolated", async ({ browserName }, testInfo) => {
    test.skip(browserName !== "chromium", "BrowserManager launches Chromium");

    const fixture = createHttpServer((request, response) => {
        const session = request.headers.cookie;
        const account = session === "demo=a" ? "Alice" : session === "demo=b" ? "Bruno" : "Signed out";
        response.writeHead(200, { "Content-Type": "text/html" }).end(`<title>${account}</title>`);
    });
    const previousKey = process.env.AES_KEY;
    process.env.AES_KEY = randomBytes(32).toString("hex");
    const store = new AuthProfileStore(testInfo.outputPath("auth-profiles"));
    const server = createMCPServer(store);
    const { connect, call, jsonResult } = createTestClient(server);

    try {
        await once(fixture.listen(0, "127.0.0.1"), "listening");
        const address = fixture.address();
        if (!address || typeof address === "string") throw new Error("Expected a TCP address");
        const site = `http://127.0.0.1:${address.port}`;
        const accounts = [
            { id: "crm-alice", category: "CRM", label: "Alice", site },
            { id: "crm-bruno", category: "CRM", label: "Bruno", site },
        ];
        for (const [index, account] of accounts.entries()) {
            store.save(account, {
                cookies: [{
                    name: "demo", value: index === 0 ? "a" : "b", domain: "127.0.0.1", path: "/",
                    expires: -1, httpOnly: true, secure: false, sameSite: "Lax",
                }],
                origins: [],
            }, false);
        }

        await connect();
        expect(await jsonResult("list-auth-profiles")).toEqual({ profiles: expect.arrayContaining(accounts) });
        const sessions = await Promise.all(accounts.map(async ({ id, label }) => {
            expect(await jsonResult("create-session", { headless: true, profile: id, sessionId: id }))
                .toEqual({ sessionId: id, status: "ready" });
            const { pageId } = await jsonResult<{ pageId: string }>("new-page", { sessionId: id });
            return { sessionId: id, pageId, url: site, label };
        }));
        expect(await jsonResult("list-sessions")).toEqual({ sessions: expect.arrayContaining(
            accounts.map(({ id }) => ({ sessionId: id, profileId: id })),
        ) });
        const requests = sessions.map(({ sessionId, pageId, url }) => ({ sessionId, pageId, url }));
        expect(await jsonResult("go-to", { requests })).toMatchObject({
            results: sessions.map(({ pageId, label }) => ({ pageId, success: true, data: { title: label } })),
        });

        const switched = await call("create-session", { headless: true, sessionId: "crm-alice", profile: "crm-bruno" });
        expect("error" in switched || switched.result.isError).toBe(true);
        const wrongSession = await call("get-page-info", { sessionId: "crm-alice", pageId: sessions[1]?.pageId });
        expect("error" in wrongSession || wrongSession.result.isError).toBe(true);
        await jsonResult("close-session", { sessionId: "crm-alice" });
        expect(await jsonResult("get-page-info", { sessionId: "crm-bruno", pageId: sessions[1]?.pageId }))
            .toMatchObject({ title: "Bruno" });
    } finally {
        try {
            await Promise.allSettled(["crm-alice", "crm-bruno"].map(sessionId => jsonResult("close-session", { sessionId })));
            await server.close();
        } finally {
            const closed = once(fixture, "close");
            fixture.close();
            fixture.closeAllConnections();
            await closed;
            if (previousKey === undefined) delete process.env.AES_KEY;
            else process.env.AES_KEY = previousKey;
        }
    }
});

test("MCP attaches staged files to an input and through a chooser button", async ({ browserName }, testInfo) => {
    test.skip(browserName !== "chromium", "BrowserManager launches Chromium");

    const fixture = createHttpServer((_, response) => {
        response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(`
            <label>Documents <input type="file" multiple></label>
            <input type="file" id="hidden-upload" hidden>
            <button onclick="document.getElementById('hidden-upload').click()">Choose a file</button>
            <output></output>
            <script>
                document.addEventListener('change', async event => {
                    const files = Array.from(event.target.files);
                    const details = await Promise.all(files.map(async file => file.name + ': ' + await file.text()));
                    document.querySelector('output').textContent = details.join('; ');
                });
            </script>
        `);
    });
    const previousDirectory = process.env.NAV_MCP_UPLOAD_DIR;
    process.env.NAV_MCP_UPLOAD_DIR = testInfo.outputPath("uploads");
    const server = createMCPServer();
    const { connect, call, jsonResult } = createTestClient(server);

    try {
        await mkdir(testInfo.outputPath("uploads"), { recursive: true });
        await writeFile(testInfo.outputPath("uploads", "currículo.txt"), "fake resume");
        await writeFile(testInfo.outputPath("uploads", "cover letter.txt"), "fake cover letter");
        await once(fixture.listen(0, "127.0.0.1"), "listening");
        const address = fixture.address();
        if (!address || typeof address === "string") throw new Error("Expected a TCP address");

        await connect();
        await jsonResult("create-session", { headless: true });
        const { pageId } = await jsonResult<{ pageId: string }>("new-page");
        await jsonResult("go-to", { requests: [{ pageId, url: `http://127.0.0.1:${address.port}` }] });
        const text = async () => (await jsonResult<{ html: string }>("get-page-html", { pageId })).html;
        const input = { pageId, selector: { by: "label", label: "Documents", exact: true } };

        const rejected = await call("upload-files", { ...input, fileNames: ["currículo.txt", "../outside.txt"] });
        expect("error" in rejected || rejected.result.isError).toBe(true);
        expect(await text()).toContain("<output></output>");

        const fileNames = ["currículo.txt", "cover letter.txt"];
        expect(await jsonResult("upload-files", { ...input, fileNames })).toEqual({ status: "attached", fileNames });
        await expect.poll(text).toContain("<output>currículo.txt: fake resume; cover letter.txt: fake cover letter</output>");

        expect(await jsonResult("upload-files", {
            pageId,
            via: "chooser",
            selector: { by: "role", role: "button", name: "Choose a file", exact: true },
            fileNames: ["cover letter.txt"],
        })).toEqual({ status: "attached", fileNames: ["cover letter.txt"] });
        await expect.poll(text).toContain("<output>cover letter.txt: fake cover letter</output>");
    } finally {
        try {
            await jsonResult("close-session");
        } finally {
            await server.close();
            if (previousDirectory === undefined) delete process.env.NAV_MCP_UPLOAD_DIR;
            else process.env.NAV_MCP_UPLOAD_DIR = previousDirectory;
            if (fixture.listening) {
                const closed = once(fixture, "close");
                fixture.close();
                fixture.closeAllConnections();
                await closed;
            }
        }
    }
});
