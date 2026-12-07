import { appendFile, mkdir, readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { LaunchOptions } from "playwright";
import { SessionManager } from "../ai/SessionManager.js";
import type { PageInfo } from "../core/PageManager.js";
import { automations } from "./automations.js";
import { parseCookies } from "./cookies.js";

const port = Number(process.env.PORT ?? 3333);
const maxSessions = Number(process.env.MAX_SESSIONS ?? 3);
const dataDir = "web-data";
const html = await readFile(new URL("./index.html", import.meta.url), "utf8");

// Fewer background jobs per browser: each session is a full Chrome process tree.
const lowCpuArgs = [
    "--disable-background-networking", "--disable-component-update", "--disable-default-apps",
    "--disable-sync", "--no-first-run", "--mute-audio", "--autoplay-policy=user-gesture-required",
];

type Entry = {
    id: string; headless: boolean; light: boolean; timeoutMin: number; createdAt: number;
    ready: Promise<SessionManager>; manager?: SessionManager;
    // Cached so polling the list never counts as activity and keeps the 5 min idle close working.
    pages: PageInfo[];
};
type Result = { at: string; sessionId: string; pageId: string; automation: string; input: string; ok: boolean; data: unknown };

const sessions = new Map<string, Entry>();
const results: Result[] = [];

function live(id: string): Entry {
    const entry = sessions.get(id);
    if (!entry?.manager || entry.manager.isClosed()) throw new HttpError(404, "Sessão não encontrada ou expirada.");
    return entry;
}

class HttpError extends Error {
    constructor(readonly status: number, message: string) { super(message); }
}

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
    // JSON-only blocks simple cross-site form posts (they cannot send this type without a CORS preflight).
    if (!req.headers["content-type"]?.startsWith("application/json")) throw new HttpError(415, "Use application/json.");
    let text = "";
    for await (const chunk of req) {
        text += chunk;
        if (text.length > 1_000_000) throw new HttpError(413, "Corpo muito grande.");
    }
    return text ? JSON.parse(text) : {};
}

function str(value: unknown): string {
    return typeof value === "string" ? value.trim() : "";
}

function httpUrl(value: unknown): string {
    const url = str(value);
    if (url && !/^https?:\/\//i.test(url)) throw new HttpError(400, "URL precisa começar com http:// ou https://.");
    return url;
}

async function createSession(input: Record<string, unknown>) {
    const id = str(input.id) || `s${Date.now().toString(36)}`;
    if (!/^[\w-]{1,40}$/.test(id)) throw new HttpError(400, "ID inválido (letras, números, _ e -).");
    const url = httpUrl(input.url);
    const cookies = parseCookies(str(input.cookies));
    for (const [key, entry] of sessions) if (entry.manager?.isClosed()) sessions.delete(key);
    if (sessions.has(id)) throw new HttpError(409, "Já existe uma sessão com esse ID.");
    if (sessions.size >= maxSessions) throw new HttpError(429, `Limite de ${maxSessions} sessões abertas (MAX_SESSIONS).`);

    const headless = input.headless !== false;
    const light = input.light === true;
    // 0 = always open; capped at 24 h (setTimeout limit is ~24 days anyway).
    const timeoutMin = input.timeoutMin === undefined ? 5 : Number(input.timeoutMin);
    if (!Number.isFinite(timeoutMin) || timeoutMin < 0 || timeoutMin > 1440) throw new HttpError(400, "Timeout deve ser de 0 a 1440 minutos.");
    const launch: LaunchOptions = {
        args: [...lowCpuArgs, ...(light ? ["--blink-settings=imagesEnabled=false"] : [])],
    };
    const entry: Entry = {
        id, headless, light, timeoutMin, createdAt: Date.now(), pages: [],
        ready: SessionManager.create(headless, { cookies, origins: [] }, launch, timeoutMin * 60_000),
    };
    sessions.set(id, entry);
    try {
        entry.manager = await entry.ready;
        const pageId = await entry.manager.newPage();
        const nav = url ? await entry.manager.runAction(exe => exe.goTo(url, pageId)) : undefined;
        entry.pages = entry.manager.listPages();
        return { id, pageId, navigation: nav };
    } catch (error) {
        sessions.delete(id);
        await entry.manager?.closeBrowserSession().catch(() => {});
        throw error;
    }
}

async function runAutomation(entry: Entry, pageId: string, name: string, input: string): Promise<Result> {
    const automation = automations[name];
    if (!automation) throw new HttpError(404, "Automação não encontrada.");
    let ok = true, data: unknown;
    try {
        data = await entry.manager!.inspectPage(pageId, page => automation.run(page, input));
    } catch (error) {
        ok = false;
        data = error instanceof Error ? error.message : String(error);
    }
    const result = { at: new Date().toISOString(), sessionId: entry.id, pageId, automation: name, input, ok, data };
    results.unshift(result);
    results.length = Math.min(results.length, 100);
    await mkdir(dataDir, { recursive: true });
    await appendFile(`${dataDir}/results.jsonl`, JSON.stringify(result) + "\n");
    return result;
}

async function route(req: IncomingMessage, res: ServerResponse): Promise<unknown> {
    // Only answer to local names, against DNS rebinding.
    if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host ?? "")) throw new HttpError(403, "Host não permitido.");
    const url = new URL(req.url ?? "/", "http://localhost");
    const [, api, a, b, c, d, e] = url.pathname.split("/");
    const method = req.method;

    if (method === "GET" && url.pathname === "/") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(html);
        return;
    }
    if (api !== "api") throw new HttpError(404, "Não encontrado.");

    if (a === "automations" && method === "GET")
        return Object.entries(automations).map(([name, { description }]) => ({ name, description }));
    if (a === "results" && method === "GET") return results;
    if (a !== "sessions") throw new HttpError(404, "Não encontrado.");

    // /api/sessions
    if (!b) {
        if (method === "POST") return createSession(await body(req));
        if (method === "GET") {
            for (const [key, entry] of sessions) if (entry.manager?.isClosed()) sessions.delete(key);
            return Array.from(sessions.values(), ({ id, headless, light, timeoutMin, createdAt, manager, pages }) => ({
                id, headless, light, timeoutMin, createdAt, pages, starting: !manager,
                remainingMs: manager && timeoutMin ? manager.remaining : null,
            }));
        }
    }

    const entry = live(decodeURIComponent(b!));
    const session = entry.manager!;
    // /api/sessions/:id
    if (!c && method === "DELETE") {
        sessions.delete(entry.id);
        await session.closeBrowserSession();
        return { closed: entry.id };
    }
    if (c !== "pages") throw new HttpError(404, "Não encontrado.");

    // /api/sessions/:id/pages
    if (!d) {
        if (method === "POST") {
            const pageId = await session.newPage();
            entry.pages = session.listPages();
            return { pageId };
        }
        if (method === "GET") return entry.pages = session.listPages();
    }

    const pageId = decodeURIComponent(d!);
    // /api/sessions/:id/pages/:pageId/{goto|screenshot|run}
    if (e === "goto" && method === "POST") {
        const target = httpUrl((await body(req)).url);
        if (!target) throw new HttpError(400, "Informe a URL.");
        const nav = await session.runAction(exe => exe.goTo(target, pageId));
        entry.pages = session.listPages();
        return nav;
    }
    if (e === "screenshot" && method === "GET") {
        // On demand JPEG only: no streaming, so an idle tab costs nothing.
        const image = await session.inspectPage(pageId, page => page.screenshot({ type: "jpeg", quality: 60 }));
        res.writeHead(200, { "content-type": "image/jpeg", "cache-control": "no-store" }).end(image);
        return;
    }
    if (e === "run" && method === "POST") {
        const input = await body(req);
        return runAutomation(entry, pageId, str(input.automation), str(input.input));
    }
    throw new HttpError(404, "Não encontrado.");
}

const server = createServer((req, res) => {
    route(req, res).then(
        value => { if (!res.headersSent) res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(value ?? null)); },
        (error: unknown) => {
            const status = error instanceof HttpError ? error.status : error instanceof SyntaxError ? 400 : 500;
            const message = error instanceof Error ? error.message : String(error);
            if (!res.headersSent) res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ error: message }));
        },
    );
});

async function shutdown() {
    server.close();
    await Promise.allSettled(Array.from(sessions.values(), entry => entry.ready.then(s => s.closeBrowserSession())));
    process.exit(0);
}
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);

server.listen(port, "127.0.0.1", () => console.log(`Painel de sessões: http://localhost:${port}`));
