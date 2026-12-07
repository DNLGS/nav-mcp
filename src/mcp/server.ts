import { McpServer } from "@modelcontextprotocol/server";
import type { Locator, Page } from "playwright";
import { z } from "zod";
import { AuthRecorder } from "../ai/AuthRecorder.js";
import { SessionManager } from "../ai/SessionManager.js";
import { ClickButton, ClickModifier, ClickScroll } from "../core/ActionExecutor.js";
import { PageInspector } from "../core/PageInspector.js";
import { PageReferences } from "../core/PageReferences.js";
import { AUTH_PROFILE_ID, AuthProfileStore } from "../infrastructure/AuthProfileStore.js";
import { resolveUploadFiles } from "../infrastructure/UploadFiles.js";

const sessionInput = z.object({
    sessionId: z.string().regex(AUTH_PROFILE_ID).optional().describe("Browser session ID. Defaults to 'default'."),
});
const pageInput = sessionInput.extend({ pageId: z.string().min(1) });
const webUrl = z.url({ protocol: /^https?$/ });
const maxPageHtmlChars = 20_000;
const exactMatch = z.boolean().optional().describe(
    "Use true to match the full label or accessible name, case-sensitive. Defaults to a partial match.",
);
const navigationInput = pageInput.extend({
    url: webUrl,
    options: z.strictObject({
        waitUntil: z.enum(["load", "domcontentloaded", "networkidle", "commit"]).optional().describe(
            "When to finish navigation. load (default): wait for the load event. domcontentloaded: wait for the DOM to be parsed. networkidle: wait for 500 ms without active network connections. commit: return once the response arrives and the document starts loading.",
        ),
        timeout: z.number().nonnegative().optional().describe(
            "Maximum navigation time in milliseconds. Use 0 to disable the navigation timeout, or omit it to use the Playwright default.",
        ),
        referer: z.string().optional().describe("Value to send in the Referer HTTP header."),
    }).optional().describe("Playwright navigation options for this tab."),
});
const elementInput = pageInput.extend({
    selector: z.discriminatedUnion("by", [
        z.object({ by: z.literal("label"), label: z.string().min(1), exact: exactMatch }),
        z.object({ by: z.literal("role"), role: z.string().regex(/^[a-z]+$/), name: z.string(), exact: exactMatch }),
        z.object({
            by: z.literal("ref"),
            snapshotId: z.string().min(1),
            ref: z.string().min(1).describe("Element reference from the latest get-page-snapshot of this tab."),
        }),
    ]),
});
const forceAction = z.boolean().optional().describe("Bypass Playwright's actionability checks.");
const actionTimeout = z.number().nonnegative().optional().describe(
    "Maximum action time in milliseconds. Use 0 for no timeout.",
);
const clickOptions = z.strictObject({
    button: z.enum(ClickButton).optional().describe("Mouse button. Defaults to left."),
    clickCount: z.int().min(1).optional().describe("Number of clicks. Defaults to 1."),
    delay: z.number().nonnegative().optional().describe("Milliseconds between pressing and releasing the mouse button."),
    force: forceAction,
    modifiers: z.array(z.enum(ClickModifier)).optional().describe("Modifier keys to hold during the click."),
    noWaitAfter: z.boolean().optional().describe("Skip waiting for a navigation started by the click."),
    position: z.strictObject({ x: z.number(), y: z.number() }).optional().describe("Click point relative to the element's padding box."),
    scroll: z.enum(ClickScroll).optional().describe("Use auto to scroll into view when needed, or none to skip scrolling."),
    steps: z.int().min(1).optional().describe("Number of interpolated mouse moves to reach the target."),
    timeout: actionTimeout,
    trial: z.boolean().optional().describe("Check whether the element can be clicked without clicking it."),
}).optional();
const fillOptions = z.strictObject({
    force: forceAction,
    noWaitAfter: z.boolean().optional().describe("Deprecated compatibility option. Playwright ignores it for fill."),
    timeout: actionTimeout,
}).optional();

function definedOptions<T extends object>(options: T | undefined) {
    const entries = Object.entries(options ?? {}).filter(([, value]) => value !== undefined);
    return Object.fromEntries(entries) as { [Key in keyof T]?: Exclude<T[Key], undefined> };
}

function findElement(page: Page, selector: Exclude<z.infer<typeof elementInput>["selector"], { by: "ref" }>) {
    if (selector.by === "label") {
        return PageInspector.findByLabel(page, selector.label, selector.exact);
    }

    const role = selector.role as Parameters<typeof PageInspector.findByRole>[0];
    return PageInspector.findByRole(role, selector.name, page, selector.exact);
}

type BrowserSession = {
    profile: string;
    ready: Promise<SessionManager>;
    manager?: SessionManager;
    closing?: Promise<void>;
};

export function createMCPServer(profiles = new AuthProfileStore()): McpServer {
    const server = new McpServer({ name: "nav-mcp", version: "1.1.0" }, {
        instructions: [
            "Open a browser session and a tab, then navigate and inspect the tab before acting.",
            "Use element refs from get-page-snapshot with its snapshotId. Refresh the snapshot after navigation or a stale ref.",
            "After an action, verify the result using a new snapshot, page info or list-pages. If submission is uncertain, inspect before retrying.",
            "For authenticated work, list profiles and open a named session with the correct profile. Pass its sessionId to tab tools, including each go-to request.",
            "If login is needed, start a recording and ask the user to log in and confirm in the separate browser window. Check recording status for saved. Do not request credentials in chat or fill them for the user.",
            "Use upload-files only with files the user has selected for the current destination. Some websites transmit the file as soon as it is selected.",
        ].join("\n"),
    });
    const sessions = new Map<string, BrowserSession>();
    const references = new PageReferences();
    const recorder = new AuthRecorder(profiles);
    const pendingByPage = new Map<string, Promise<unknown>>();

    function jsonResult(value: object, isError = false) {
        return {
            content: [{ type: "text" as const, text: JSON.stringify(value) }],
            ...(isError && { isError: true }),
        };
    }

    function closeSession(sessionId: string): Promise<void> {
        const entry = sessions.get(sessionId);
        if (!entry) return Promise.resolve();

        entry.closing ??= entry.ready
            .then(session => session.closeBrowserSession())
            .finally(() => {
                if (sessions.get(sessionId) === entry) sessions.delete(sessionId);
            });
        return entry.closing;
    }

    server.server.onclose = () => {
        void Promise.allSettled([
            recorder.close(),
            ...Array.from(sessions.keys(), closeSession),
        ]).then(results => {
            if (results.some(result => result.status === "rejected")) {
                console.error("Failed to close one or more browser sessions.");
            }
        });
    };

    async function requireSession(sessionId = "default"): Promise<SessionManager> {
        const entry = sessions.get(sessionId);
        const session = await entry?.ready;
        if (entry?.closing || !session || session.isClosed()) {
            throw new Error("No active browser session for this ID. Call create-session first.");
        }
        return session;
    }

    async function onPage<T>(sessionId: string | undefined, pageId: string, operation: (session: SessionManager) => Promise<T>): Promise<T> {
        const session = await requireSession(sessionId);
        const previous = pendingByPage.get(pageId) ?? Promise.resolve();
        const run = () => operation(session);
        const current = previous.then(run, run);
        pendingByPage.set(pageId, current);
        try {
            return await current;
        } finally {
            if (pendingByPage.get(pageId) === current) pendingByPage.delete(pageId);
        }
    }

    function inspectPage<T>({ sessionId, pageId }: z.infer<typeof pageInput>, inspect: (page: Page) => Promise<T>): Promise<T> {
        return onPage(sessionId, pageId, session => session.inspectPage(pageId, inspect));
    }

    function onElement<T>(
        { sessionId, pageId, selector }: z.infer<typeof elementInput>,
        operation: (locator: Locator, session: SessionManager) => Promise<T>,
    ): Promise<T> {
        return onPage(sessionId, pageId, session =>
            session.inspectPage(pageId, async page => {
                const locator = selector.by === "ref"
                    ? await references.locator(page, selector.snapshotId, selector.ref)
                    : findElement(page, selector);
                return operation(locator, session);
            }),
        );
    }

    server.registerTool("create-session", {
        description: "Open or reuse a browser session. Pass a unique sessionId for each account and a saved profile ID to authenticate.",
        inputSchema: sessionInput.extend({
            headless: z.boolean(),
            profile: z.string().optional().describe("Saved profile ID from list-auth-profiles. Omit to open a clean session."),
        }),
    }, async ({ headless, profile = "", sessionId = "default" }) => {
        if (!server.isConnected()) throw new Error("MCP connection closed.");
        let entry = sessions.get(sessionId);
        if (entry?.closing) throw new Error("This session is closing. Try again after it closes.");
        if (!entry || entry.manager?.isClosed()) {
            const storageState = profile ? profiles.load(profile) : undefined;
            const newEntry: BrowserSession = {
                profile,
                ready: SessionManager.create(headless, storageState).then(manager => {
                    newEntry.manager = manager;
                    return manager;
                }).catch(error => {
                    if (sessions.get(sessionId) === newEntry) sessions.delete(sessionId);
                    throw error;
                }),
            };
            sessions.set(sessionId, newEntry);
            entry = newEntry;
        } else if (entry.profile !== profile) {
            throw new Error("This session ID is already in use with a different profile. Choose another ID or close the session.");
        }
        await entry.ready;

        return jsonResult({ status: "ready", ...(sessionId !== "default" && { sessionId }) });
    });

    server.registerTool("list-sessions", {
        description: "List active browser session IDs and their saved profile IDs.",
        inputSchema: z.object({}),
    }, async () => jsonResult({
        sessions: Array.from(sessions, ([sessionId, entry]) => ({ sessionId, entry }))
            .filter(({ entry }) => !entry.closing && entry.manager && !entry.manager.isClosed())
            .map(({ sessionId, entry }) => ({ sessionId, profileId: entry.profile || null })),
    }));

    server.registerTool("list-auth-profiles", {
        description: "List saved authentication profiles by ID, category, label and application origin. Report unreadable profile IDs separately.",
        inputSchema: z.object({}),
    }, async () => jsonResult(profiles.listWithStatus()));

    server.registerTool("start-auth-recording", {
        description: "Open a separate browser window for the user to log in and confirm saving the authentication profile.",
        inputSchema: z.object({
            profileId: z.string().regex(AUTH_PROFILE_ID),
            category: z.string().trim().min(1).max(100),
            label: z.string().trim().min(1).max(100),
            url: webUrl.describe("Canonical URL of the application where the authenticated session will be used."),
            replace: z.boolean().optional().describe("Allow the user to replace an existing profile when confirming in the browser."),
        }),
    }, async ({ replace = false, ...recording }) => jsonResult(await recorder.start({ ...recording, replace })));

    server.registerTool("get-auth-recording", {
        description: "Check whether the user is still authenticating, has saved the profile or has cancelled.",
        inputSchema: z.object({ recordingId: z.string().min(1) }),
    }, async ({ recordingId }) => jsonResult(recorder.status(recordingId)));

    server.registerTool("close-session", {
        description: "Close the browser session and all its tabs.",
        inputSchema: sessionInput,
    }, async ({ sessionId = "default" }) => {
        await closeSession(sessionId);
        return jsonResult({ status: "closed" });
    });

    server.registerTool("new-page", {
        description: "Open a blank tab and return its page ID.",
        inputSchema: sessionInput,
    }, async ({ sessionId }) => {
        const session = await requireSession(sessionId);
        return jsonResult({ pageId: await session.newPage() });
    });

    server.registerTool("list-pages", {
        description: "List tab IDs, including tabs opened by the website, URLs, context notes and closed status.",
        inputSchema: sessionInput,
    }, async ({ sessionId }) => {
        const session = await requireSession(sessionId);
        return jsonResult({ pages: session.listPages() });
    });

    server.registerTool("add-page-context", {
        description: "Set a context note for a tab. It is returned by list-pages.",
        inputSchema: pageInput.extend({ context: z.string() }),
    }, async ({ sessionId, pageId, context }) => {
        const session = await requireSession(sessionId);
        await session.addPageContext(pageId, context);
        return jsonResult({ pageId, context });
    });

    server.registerTool("go-to", {
        description: "Navigate one or more tabs. Use each page ID once per call. Distinct tabs navigate in parallel.",
        inputSchema: z.object({
            requests: z.array(navigationInput).min(1).refine(
                requests => new Set(requests.map(({ pageId }) => pageId)).size === requests.length,
                "Use each page ID only once per call.",
            ),
        }),
    }, async ({ requests }) => {
        const results = await Promise.all(requests.map(async ({ sessionId, pageId, url, options }) => {
            const start = performance.now();
            const result = await onPage(sessionId, pageId, session =>
                session.runAction(executor => executor.goTo(url, pageId, definedOptions(options))),
            ).catch((error: unknown) => ({
                success: false,
                action: "goto",
                duration: performance.now() - start,
                error: error instanceof Error ? error.message : "Navigation failed.",
            }));
            return { pageId, ...result };
        }));
        return jsonResult({ results }, results.every(result => !result.success));
    });

    server.registerTool("click", {
        description: "Click an element identified by a snapshot reference, a label, or a role and accessible name.",
        inputSchema: elementInput.extend({ options: clickOptions }),
    }, async ({ options, ...target }, { mcpReq }) => {
        const result = await onElement(target, (locator, session) =>
            session.runAction(executor => executor.click(locator, {
                ...definedOptions(options),
                signal: mcpReq.signal,
            })),
        );
        return jsonResult(result, !result.success);
    });

    server.registerTool("fill", {
        description: "Replace the value of an input, textarea, or editable element. Use an empty string to clear it.",
        inputSchema: elementInput.extend({
            value: z.string().describe("Text to enter. An empty string clears the field."),
            options: fillOptions,
        }),
    }, async ({ value, options, ...target }, { mcpReq }) => {
        const result = await onElement(target, (locator, session) =>
            session.runAction(executor => executor.fill(locator, value, {
                ...definedOptions(options),
                signal: mcpReq.signal,
            })),
        );
        return jsonResult(result, !result.success);
    });

    server.registerTool("set-checked", {
        description: "Set the checked state of a checkbox or radio button.",
        inputSchema: elementInput.extend({ checked: z.boolean(), timeout: actionTimeout }),
    }, async ({ checked, timeout, ...target }) => {
        const result = await onElement(target, (locator, session) =>
            session.runAction(executor => executor.setChecked(locator, checked, definedOptions({ timeout }))),
        );
        return jsonResult(result, !result.success);
    });

    server.registerTool("select-option", {
        description: "Choose an option in a native dropdown using its label or value.",
        inputSchema: elementInput.extend({
            option: z.union([z.strictObject({ label: z.string() }), z.strictObject({ value: z.string() })]),
            timeout: actionTimeout,
        }),
    }, async ({ option, timeout, ...target }) => {
        const result = await onElement(target, (locator, session) =>
            session.runAction(executor => executor.selectOption(locator, option, definedOptions({ timeout }))),
        );
        return jsonResult(result, !result.success);
    });

    server.registerTool("upload-files", {
        description: "Attach staged local files to a file input. Use chooser for a button that opens the browser file chooser. The site may upload the files immediately.",
        inputSchema: elementInput.extend({
            fileNames: z.array(z.string().min(1)).min(1).describe("Plain file names from the upload directory. Paths are not accepted."),
            via: z.enum(["input", "chooser"]).default("input"),
            timeout: actionTimeout.default(5_000),
        }),
    }, async ({ fileNames, via, timeout, ...target }, { mcpReq }) => {
        return onElement(target, async locator => {
            const files = await resolveUploadFiles(fileNames);
            const cancel = new AbortController();
            const signal = AbortSignal.any([mcpReq.signal, cancel.signal]);
            const options = { timeout, signal };
            try {
                if (via === "chooser") {
                    const [chooser] = await Promise.all([
                        locator.page().waitForEvent("filechooser", options),
                        locator.click(options),
                    ]);
                    await chooser.setFiles(files, options);
                } else {
                    await locator.setInputFiles(files, options);
                }
            } catch {
                throw new Error(via === "chooser"
                    ? "Could not attach files. Choose a button that opens a file chooser and check the file count."
                    : "Could not attach files. Choose a file input and check the file count.");
            } finally {
                cancel.abort();
            }
            return jsonResult({ status: "attached", fileNames });
        });
    });

    server.registerTool("get-page-info", {
        description: "Read the current URL and title of a tab.",
        inputSchema: pageInput,
    }, async target => jsonResult(await inspectPage(target, PageInspector.getPageInfo)));

    server.registerTool("get-page-snapshot", {
        description: "Read a tab's accessibility snapshot, including element references and the snapshot ID needed to act on them.",
        inputSchema: pageInput,
    }, async target => jsonResult(await inspectPage(target, page => references.snapshot(page))));

    server.registerTool("get-page-html", {
        description: "Read a chunk of the current HTML. Use nextOffset to read the next chunk while the page remains unchanged.",
        inputSchema: pageInput.extend({
            offset: z.int().nonnegative().default(0).describe("Zero-based offset in Unicode code points. Use nextOffset from the previous result."),
            maxChars: z.int().min(1).max(maxPageHtmlChars).default(maxPageHtmlChars).describe("Maximum Unicode code points to return in this chunk."),
        }),
    }, async ({ offset, maxChars, ...target }) => {
        const html = await inspectPage(target, PageInspector.getHTML);
        const characters = Array.from(html);
        const end = offset + maxChars;
        const truncated = end < characters.length;
        return jsonResult({
            html: characters.slice(offset, end).join(""),
            totalChars: characters.length,
            truncated,
            ...(truncated && { nextOffset: end }),
        });
    });

    server.registerTool("get-page-screenshot", {
        description: "Capture a PNG screenshot of the tab viewport.",
        inputSchema: pageInput,
    }, async target => {
        const screenshot = await inspectPage(target, PageInspector.getScreenshot);
        return {
            content: [{ type: "image", mimeType: "image/png", data: screenshot.toString("base64") }],
        };
    });

    server.registerTool("get-element-info", {
        description: "Read text, visibility, enabled state and bounds of elements matched by snapshot reference, label, or role and name.",
        inputSchema: elementInput,
    }, async target => {
        const elements = await onElement(target, PageInspector.getElementInfo);
        return jsonResult({ elements });
    });

    server.registerTool("get-element-snapshot", {
        description: "Read the accessibility snapshot of one element. Use get-page-snapshot for actionable references.",
        inputSchema: elementInput,
    }, async target => {
        const snapshot = await onElement(target, locator => PageInspector.getElementSnapshot(locator));
        return jsonResult({ snapshot });
    });

    return server;
}
