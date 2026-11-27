import { randomUUID } from "node:crypto";
import type { Locator, Page } from "playwright";
import { PageInspector } from "./PageInspector.js";

interface ReferenceState {
    revision: number;
    snapshot: { id: string; refs: Set<string> } | undefined;
}

function readReferences(snapshot: string): Set<string> {
    // Match accessibility node keys so text and accessible names cannot introduce a ref.
    const nodeRef = /^[ \t]*- '?[a-z][\w-]*(?: "(?:[^"\\\r\n]|\\.)*")?(?: \[[\w-]+(?:=[\w-]+)?\])*? \[ref=((?:f\d+)?e\d+)\](?: \[cursor=pointer\])?'?(?::(?: |$)|$)/gm;
    return new Set(Array.from(snapshot.matchAll(nodeRef), match => match[1]!));
}

export class PageReferences {
    private readonly states = new WeakMap<Page, ReferenceState>();

    async snapshot(page: Page): Promise<{ snapshot: string; snapshotId: string }> {
        const state = this.stateFor(page);
        const revision = ++state.revision;
        state.snapshot = undefined;

        const snapshot = await PageInspector.getSnapshotAi(page);
        if (state.revision !== revision) {
            throw new Error("Page changed during inspection. Call get-page-snapshot again.");
        }

        const snapshotId = randomUUID();
        state.snapshot = { id: snapshotId, refs: readReferences(snapshot) };
        return { snapshot, snapshotId };
    }

    async locator(page: Page, snapshotId: string, ref: string): Promise<Locator> {
        const state = this.states.get(page);
        const inspected = state?.snapshot;
        if (!state || inspected?.id !== snapshotId || !inspected.refs.has(ref)) {
            throw new Error("Unknown or stale element reference. Call get-page-snapshot again.");
        }

        // Refresh Playwright's per-frame reference map after DOM changes or element-only snapshots.
        const current = await PageInspector.getSnapshotAi(page);
        if (state.snapshot !== inspected || !readReferences(current).has(ref)) {
            throw new Error("Element reference is no longer valid. Call get-page-snapshot again.");
        }

        return page.getByRef(ref);
    }

    private stateFor(page: Page): ReferenceState {
        const existing = this.states.get(page);
        if (existing) return existing;

        const state: ReferenceState = { revision: 0, snapshot: undefined };
        const invalidate = () => {
            state.revision++;
            state.snapshot = undefined;
        };
        page.on("framenavigated", invalidate);
        page.on("framedetached", invalidate);
        this.states.set(page, state);
        return state;
    }
}
