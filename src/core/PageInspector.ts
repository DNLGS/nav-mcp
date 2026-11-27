import type { Locator, Page } from "playwright";
import type { PageManager } from "./PageManager.js";

export class PageData {
    constructor(
        public readonly url: string,
        public readonly title: string,
    ) {}
}

export class ElementData{
    constructor(
        public readonly visible: boolean,
        public readonly enabled: boolean,
        public readonly text: string | null,
        public readonly box: {
            x: number;
            y: number;
            width: number;
            height: number;
        } | null,
    ) {}
}

export class PageInspector{

    static async getSnapshotAi(page: Page) : Promise<string>{
        return page.ariaSnapshot({ mode: "ai", timeout: 5_000 });
    }

    static async getHTML(page: Page): Promise<string> {
        return page.content();
    }

    static async getScreenshot(page: Page): Promise<Buffer> {
        return page.screenshot();
    }

    static findByRole(
        role: Parameters<Page["getByRole"]>[0],
        name: string,
        page: Page,
        exact = false,
    ): Locator {
        return page.getByRole(role, { name, exact });
    }

    static findByLabel(page: Page, label: string, exact = false): Locator{
        return page.getByLabel(label, { exact });
    }

    static async getElementSnapshot(locator: Locator): Promise<string>{
        return locator.ariaSnapshot({mode:"ai"});
    }

    static async getElementInfo(locator: Locator): Promise<ElementData[]> {
        const count = await locator.count();
        const elements : ElementData[] = [];

        for (let i = 0; i < count; i++) {
            const element = locator.nth(i);

            elements.push(new ElementData(
                await element.isVisible(),
                await element.isEnabled(),
                await element.textContent(),
                await element.boundingBox(),
            ));
        }
        return elements;
    }

    static async getPageInfo(page: Page): Promise<PageData> {
        return new PageData(page.url(), await page.title());
    }


}
