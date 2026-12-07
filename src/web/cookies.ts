import type { BrowserContext } from "playwright";

type Cookie = Awaited<ReturnType<BrowserContext["cookies"]>>[number];
const sameSites: Record<string, Cookie["sameSite"]> = { strict: "Strict", lax: "Lax", none: "None", no_restriction: "None" };

// Accepts a cookie array, a Playwright storageState ({cookies}) or a browser-extension export (expirationDate, sameSite "no_restriction").
export function parseCookies(text: string): Cookie[] {
    if (!text.trim()) return [];
    const json: unknown = JSON.parse(text);
    const list = Array.isArray(json) ? json : (json as { cookies?: unknown })?.cookies;
    if (!Array.isArray(list)) throw new Error("Cookies: envie um array JSON ou um objeto { cookies: [...] }.");

    return list.map((raw: Record<string, unknown>, i) => {
        const { name, value, domain } = raw;
        if (typeof name !== "string" || !name || typeof value !== "string" || typeof domain !== "string" || !domain)
            throw new Error(`Cookie ${i}: name, value e domain são obrigatórios.`);
        const expires = Number(raw.expires ?? raw.expirationDate ?? -1);
        return {
            name,
            value,
            domain,
            path: typeof raw.path === "string" ? raw.path : "/",
            expires: Number.isFinite(expires) && !raw.session ? expires : -1,
            httpOnly: raw.httpOnly === true,
            secure: raw.secure === true,
            sameSite: sameSites[String(raw.sameSite).toLowerCase()] ?? "Lax",
        };
    });
}
