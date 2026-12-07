import type { BrowserContext, LaunchOptions, Page } from "playwright";
import { ActionExecutor } from "../core/ActionExecutor.js";
import { BrowserManager } from "../core/BrowserManager.js";
import { ContextManager } from "../core/ContextManager.js";
import { PageManager, type PageInfo } from "../core/PageManager.js";

function Monitor(
    instance: SessionManager,
    callback: (
        target: SessionManager,
        prop: PropertyKey
    ) => void
): SessionManager {
    return new Proxy(instance, {
        get(target, property) {
            const value = Reflect.get(
                target, property, target
            );

            if (typeof value !== "function")
                return value;

            return (...args: unknown[]) => {
                callback(target, property);
                return Reflect.apply(value, target, args);
            };
        }
    });
}

export class SessionManager {
    // Idle time before closing; 0 keeps the session open until closed explicitly.
    private timeout = 5 * 60_000;

    private timer?: ReturnType<typeof setTimeout>;
    private expiresAt: number = 0;
    private closed: boolean = false;
    private closePromise?: Promise<void>;
    private readonly browser = new BrowserManager();
    private readonly context = new ContextManager(this.browser);
    private readonly pageManager = new PageManager(this.context);
    private readonly actionExe = new ActionExecutor(this.pageManager);

    private constructor() {}

    public static async create(
        headless: boolean,
        storageState?: Awaited<ReturnType<BrowserContext["storageState"]>>,
        launchOptions?: LaunchOptions,
        timeoutMs = 5 * 60_000,
    ): Promise<SessionManager> {
        const session = new SessionManager();
        session.timeout = timeoutMs;
        try {
            await session.browser.launchBrowser(headless, launchOptions);
            session.browser.getBrowser().once("disconnected", () => {
                void session.closeBrowserSession().catch(() => console.error("Failed to close the disconnected browser session."));
            });
            await session.context.createContext(storageState);
            await session.pageManager.trackContextPages();
            if (session.isClosed()) throw new Error("Browser disconnected while opening the session.");
        } catch (error) {
            await session.closeBrowserSession();
            throw error;
        }

        session.restart();
        return Monitor(session, (target, prop) => {
            if (["closeBrowserSession", "isClosed"]
                .includes(prop.toString()))
                return;

            if (target.isClosed())
                throw new Error("Session expired");

            target.restart();
        });
    }

    public get remaining(): number {
        return this.closed
            ? 0
            : this.timeout ? Math.max(0, this.expiresAt - Date.now()) : Infinity;
    }

    private restart(): void {
        clearTimeout(this.timer);
        if (!this.timeout) return;

        this.expiresAt = Date.now() + this.timeout;

        this.timer = setTimeout(() => {
            this.closeBrowserSession().catch(console.error);
        }, this.timeout);
    }

    public isClosed(): boolean {
        return this.closed;
    }

    public closeBrowserSession(): Promise<void> {
        if (this.closePromise)
            return this.closePromise;

        this.closed = true;
        clearTimeout(this.timer);

        this.closePromise = this.closeResources();

        return this.closePromise;
    }

    private async closeResources(): Promise<void> {
        try {
            await this.context.closeContext();
        } finally {
            await this.browser.closeBrowser();
        }
    }

    public async newPage(): Promise<string> {
        return this.pageManager.addPage();
    }

    public listPages(): PageInfo[] {
        return this.pageManager.listPages();
    }

    public async addPageContext(
        id: string,
        context: string
    ): Promise<void> {
        this.pageManager.addPageContext(id, context);
    }

    public runAction<T>(action: (executor: ActionExecutor) => T): T{
        return action(this.actionExe);
    }

    public inspectPage<T>(pageId: string, inspect: (page: Page) => T): T {
        return inspect(this.pageManager.getPage(pageId));
    }
}
