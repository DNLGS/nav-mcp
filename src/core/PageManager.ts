import type { Page, BrowserContext } from "playwright";
import { ContextManager } from "./ContextManager.js";
import { Guid } from "guid-ts";

export interface PageData {
    context: string|null;
    page: Page,
}

export interface PageInfo {
    id: string;
    context: string | null;
    url: string;
    closed: boolean;
}

export class PageManager{
    private readonly pages: Map<string, PageData> = new Map();
    private readonly pageIds = new WeakMap<Page, string>();
    constructor(
        private readonly context: ContextManager
    ){}

    async addPage(): Promise<string>{
        return this.trackPage(await (await this.context.getContext()).newPage());
    }

    async trackContextPages(): Promise<void> {
        const context = await this.context.getContext();
        context.on("page", page => this.trackPage(page));
        for (const page of context.pages()) this.trackPage(page);
    }

    private trackPage(page: Page): string {
        const existing = this.pageIds.get(page);
        if (existing) return existing;

        const id = Guid.newGuid().toString();
        this.pageIds.set(page, id);
        this.pages.set(id, {page: page, context: null});
        return id;
    }

    addPageContext(id:string, context:string):void {
        const data = this.pages.get(id);
        if (data === undefined) throw new Error("Page not found");
        data.context = context;
    }

    listPages(): PageInfo[] {
        return Array.from(this.pages, ([id, data]) => ({
            id,
            context: data.context,
            url: data.page.url(),
            closed: data.page.isClosed()
        }));
    }

    getPage(id:string): Page{
        const page = this.pages.get(id);
        if (page === undefined)
            throw new Error("Page not found");

        return page.page;
    }
}
