import { array } from "zod";
import type { PageManager } from "./PageManager.js";
import type { Locator, Page, Response } from "playwright";
import path from "node:path";

export interface ActionResult<T> {
    success: boolean;
    action: string;
    duration: number;
    data?: T|undefined;
    error?: string;
}


export enum ClickButton {
    Left = "left",
    Right = "right",
    Middle = "middle",
}

export enum ClickModifier {
    Alt = "Alt",
    Control = "Control",
    ControlOrMeta = "ControlOrMeta",
    Meta = "Meta",
    Shift = "Shift",
}

export enum ClickScroll {
    Auto = "auto",
    None = "none",
}

export enum ActionType {
    Click = "click",
    Fill = "fill",
    SetChecked = "set-checked",
    SelectOption = "select-option",
}

export type ClickOptions = Omit<
    NonNullable<Parameters<Locator["click"]>[0]>,
    "button" | "modifiers" | "scroll"
> & {
    button?: ClickButton;
    modifiers?: ClickModifier[];
    scroll?: ClickScroll;
};

export type FillOptions = NonNullable<Parameters<Locator["fill"]>[1]>;
export type SetCheckedOptions = NonNullable<Parameters<Locator["setChecked"]>[1]>;
export type SelectOptionValues = Parameters<Locator["selectOption"]>[0];
export type SelectOptionOptions = NonNullable<Parameters<Locator["selectOption"]>[1]>;

export interface NavigationData {
    status: number | null;
    requestedUrl: string;
    url: string;
    title: string;
    redirected: boolean;
}

export class ActionExecutor{
    constructor(
        private readonly pageMan: PageManager
    ){}    

    fill(locator: Locator, value: string, options?: FillOptions): Promise<ActionResult<void>> {
        return this.performElementAction<void>(ActionType.Fill, () => locator.fill(value, options));
    }

    click(locator: Locator, options?: ClickOptions): Promise<ActionResult<void>> {
        return this.performElementAction<void>(ActionType.Click, () => locator.click(options));
    }

    setChecked(locator: Locator, checked: boolean, options?: SetCheckedOptions): Promise<ActionResult<void>> {
        return this.performElementAction(ActionType.SetChecked, () => locator.setChecked(checked, options));
    }

    selectOption(locator: Locator, values: SelectOptionValues, options?: SelectOptionOptions): Promise<ActionResult<string[]>> {
        return this.performElementAction(ActionType.SelectOption, () => locator.selectOption(values, options));
    }

    private async performElementAction<T>(
        action: ActionType,
        perform: () => Promise<T>,
    ): Promise<ActionResult<T>> {
        const start = performance.now();
        let error: string | undefined;
        let value: T | undefined = undefined;
        try {
            value = await perform();
        } catch (cause: unknown) {
            const message = cause instanceof Error ? cause.message : String(cause);
            // Playwright's fill call log includes the value entered by the caller.
            error = action === "fill"
                ? message.split(/\r?\n/, 1)[0] || "Fill failed"
                : message || `${action} failed`;
        }

        return {
            success: error === undefined,
            action,
            data: value,
            ...(error !== undefined && { error }),
            duration: performance.now() - start,
        };
    }

    async goTo(
        url: string,
        idPage: string,
        options?: Parameters<Page["goto"]>[1],
    ): Promise<ActionResult<NavigationData>> {
        const start = performance.now();
        let page: Page | undefined;
        let response: Response | null = null;
        let error: string | undefined;

        try {
            page = this.pageMan.getPage(idPage);
            response = await page.goto(url, options);
            if (response && !response.ok()) {
                error = `HTTP ${response.status()}`;
            }
        } catch (cause: unknown) {
            error = (cause instanceof Error ? cause.message : String(cause)) || "Navigation failed";
        }

        const data = page && {
            status: response?.status() ?? null,
            requestedUrl: url,
            url: page.url(),
            title: await page.title().catch(() => ""),
            redirected: !!response?.request().redirectedFrom(),
        };

        return {
            success: error === undefined,
            action: "goto",
            ...(error !== undefined && { error }),
            ...(data && { data }),
            duration: performance.now() - start
        };
    }
}
