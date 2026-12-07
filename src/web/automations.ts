import type { Page } from "playwright";
import { PageInspector } from "../core/PageInspector.js";

// Hook for automations: add an entry here and it shows up in the control page.
// Whatever it returns is shown in the data panel and appended to web-data/results.jsonl.
export type Automation = {
    description: string;
    run: (page: Page, input: string) => Promise<unknown>;
};

export const automations: Record<string, Automation> = {
    "page-info": {
        description: "URL e título da aba",
        run: page => PageInspector.getPageInfo(page),
    },
    "links": {
        description: "Links da página (texto e href)",
        run: page => page.locator("a[href]").evaluateAll(links =>
            links.map(a => ({ text: (a.textContent ?? "").trim().slice(0, 120), href: (a as HTMLAnchorElement).href }))),
    },
    "table": {
        description: "Linhas de uma <table> (input: seletor CSS, padrão 'table')",
        run: (page, input) => page.locator(input || "table").first().evaluate(table =>
            Array.from((table as HTMLTableElement).rows, row => Array.from(row.cells, cell => cell.innerText.trim()))),
    },
    "snapshot": {
        description: "Snapshot de acessibilidade (texto)",
        run: page => PageInspector.getSnapshotAi(page),
    },
    "cookies": {
        // Values left out on purpose: results are written to disk.
        description: "Cookies da sessão (sem valores)",
        run: async page => (await page.context().cookies()).map(({ name, domain, path, expires, httpOnly, secure }) =>
            ({ name, domain, path, expires, httpOnly, secure })),
    },
};
