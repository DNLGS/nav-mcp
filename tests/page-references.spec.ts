import { expect, test } from "@playwright/test";
import { PageReferences } from "../src/core/PageReferences.js";

test("snapshot refs distinguish duplicate controls and reject stale references", async ({ page, context }) => {
    await page.setContent(`
        <button id="draft" type="button">Save</button>
        <button id="final" type="button" onclick="document.getElementById('status').textContent = 'Saved'">Save</button>
        <button aria-label="Other [ref=e99999]">Other</button>
        <button aria-label="Review: account's details" id="review">Review</button>
        <div id="status" role="status"></div>
    `);
    const references = new PageReferences();
    const { snapshot, snapshotId } = await references.snapshot(page);
    const saveRefs = Array.from(snapshot.matchAll(/button "Save" \[ref=(e\d+)\]/g), match => match[1]!);
    expect(saveRefs).toHaveLength(2);
    const [draftRef, finalRef] = saveRefs;
    if (!draftRef || !finalRef) throw new Error("Expected both Save references");

    const reviewRef = snapshot.match(/button "Review: account''s details" \[ref=(e\d+)\]/)?.[1];
    expect(reviewRef).toBeDefined();
    expect(await (await references.locator(page, snapshotId, reviewRef!)).getAttribute("id")).toBe("review");
    await expect(references.locator(page, snapshotId, "e99999")).rejects.toThrow(/stale element reference/);

    const otherPage = await context.newPage();
    await expect(references.locator(otherPage, snapshotId, finalRef)).rejects.toThrow(/stale element reference/);
    await otherPage.close();

    await page.locator("#draft").ariaSnapshot({ mode: "ai" });
    await (await references.locator(page, snapshotId, finalRef)).click();
    await expect(page.getByRole("status")).toHaveText("Saved");

    await page.locator("#draft").evaluate(element => element.replaceWith(element.cloneNode(true)));
    await expect(references.locator(page, snapshotId, draftRef)).rejects.toThrow(/no longer valid/);
    const refreshed = await references.snapshot(page);
    await expect(references.locator(page, snapshotId, finalRef)).rejects.toThrow(/stale element reference/);
    await page.goto("data:text/html,<button>Save</button>");
    await expect(references.locator(page, refreshed.snapshotId, finalRef)).rejects.toThrow(/stale element reference/);
});

test("snapshot refs resolve a matching control inside its own frame", async ({ page }) => {
    await page.setContent('<button>Save</button><iframe srcdoc="<button id=child>Save</button>"></iframe>');
    await expect(page.frameLocator("iframe").getByRole("button", { name: "Save" })).toBeVisible();

    const references = new PageReferences();
    const { snapshot, snapshotId } = await references.snapshot(page);
    const childRef = snapshot.match(/button "Save" \[ref=(f\d+e\d+)\]/)?.[1];
    expect(childRef).toBeDefined();
    expect(await (await references.locator(page, snapshotId, childRef!)).getAttribute("id")).toBe("child");
});
