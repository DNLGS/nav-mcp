import { randomUUID } from "node:crypto";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import {
    type AuthProfile,
    type AuthProfileStore,
    type AuthStorageState,
    validateAuthProfile,
} from "../infrastructure/AuthProfileStore.js";

const controlUrl = "https://auth-recorder.invalid/";
const recordingTimeout = 10 * 60_000;

interface StartRecording {
    profileId: string;
    category: string;
    label: string;
    url: string;
    replace?: boolean;
}

type FinalStatus = "saved" | "cancelled" | "failed";

interface RecordingStatus {
    recordingId: string;
    profileId: string;
    status: "opening" | "awaiting-user" | "saving" | FinalStatus;
    message?: string;
}

interface Recording {
    state: RecordingStatus;
    opening?: Promise<void>;
    browser?: Browser;
    timer?: ReturnType<typeof setTimeout>;
    closing?: Promise<void>;
}

function isFinal(status: RecordingStatus["status"]): status is FinalStatus {
    return status === "saved" || status === "cancelled" || status === "failed";
}

function targetUrl(input: string): URL {
    try {
        const url = new URL(input);
        if ((url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password &&
            url.origin !== new URL(controlUrl).origin) return url;
    } catch {
        // The tool always returns a generic validation error to avoid echoing a URL containing secrets.
    }
    throw new Error("Enter an HTTP or HTTPS application URL without embedded credentials.");
}

function controlPage(profile: AuthProfile, replace: boolean) {
    const nonce = randomUUID();
    const detail = `${profile.label} (${profile.category}, ${profile.id}) — ${profile.site}`;
    const safeDetail = detail.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

    return {
        nonce,
        body: `<!doctype html><html lang="pt-BR"><meta charset="utf-8"><title>Gravador de login</title>
            <main><h1>Gravador de login</h1><p>${safeDetail}</p>
            <p>Faça login na outra aba e verifique se o aplicativo abriu. Volte aqui para salvar a sessão.</p>
            ${replace ? "<p>Se já existir, o perfil com este ID será substituído.</p>" : ""}
            <button type="button" id="save">Salvar sessão</button>
            <button type="button" id="cancel">Cancelar</button>
            <p id="feedback" role="status"></p></main>
            <script nonce="${nonce}">
            for (const action of ['save', 'cancel']) {
                document.getElementById(action).addEventListener('click', async event => {
                    if (!event.isTrusted || !navigator.userActivation.isActive) return;
                    for (const button of document.querySelectorAll('button')) button.disabled = true;
                    const feedback = document.getElementById('feedback');
                    feedback.textContent = action === 'save' ? 'Salvando…' : 'Cancelando…';
                    try {
                        await window.completeLocalRecording(action);
                    } catch {
                        feedback.textContent = 'A gravação foi encerrada ou não está mais disponível.';
                    }
                });
            }
            </script></html>`,
    };
}

function siteState(state: AuthStorageState, url: URL): AuthStorageState {
    return {
        cookies: state.cookies.filter(cookie => {
            const domain = cookie.domain.toLowerCase();
            return domain === url.hostname || (domain.startsWith(".") &&
                (url.hostname === domain.slice(1) || url.hostname.endsWith(domain)));
        }),
        origins: state.origins.filter(origin => origin.origin === url.origin),
    };
}

export class AuthRecorder {
    private readonly history = new Map<string, RecordingStatus>();
    private active: Recording | undefined;
    private closed = false;

    constructor(
        private readonly store: AuthProfileStore,
        private readonly launch: () => Promise<Browser> = () => {
            const { AES_KEY: _encryptionKey, ...env } = process.env;
            // Installed Google Chrome instead of "Chrome for Testing", without the "controlled by automated test software" bar.
            return chromium.launch({ headless: false, env, channel: "chrome", ignoreDefaultArgs: ["--enable-automation"] });
        },
    ) {}

    async start(input: StartRecording): Promise<RecordingStatus> {
        if (this.closed) throw new Error("Authentication recorder is closed.");
        if (this.active) throw new Error("Finish or close the current authentication recorder first.");

        const url = targetUrl(input.url);
        const profile = validateAuthProfile({ id: input.profileId, category: input.category, label: input.label, site: url.origin });
        const replace = input.replace ?? false;
        this.store.assertWritable(profile, replace);

        const state: RecordingStatus = { recordingId: randomUUID(), profileId: profile.id, status: "opening" };
        const record: Recording = { state };
        this.active = record;
        if (this.history.size >= 32) {
            const oldest = this.history.keys().next();
            if (!oldest.done) this.history.delete(oldest.value);
        }
        this.history.set(state.recordingId, state);
        record.timer = setTimeout(() => {
            void this.finish(record, "cancelled", "Authentication recording timed out.");
        }, recordingTimeout);
        record.timer.unref();

        record.opening = this.open(record, url, profile, replace);
        await record.opening;
        return { ...state };
    }

    status(recordingId: string): RecordingStatus {
        const state = this.history.get(recordingId);
        if (!state) throw new Error("Authentication recording not found.");
        return { ...state };
    }

    async close(): Promise<void> {
        this.closed = true;
        const record = this.active;
        if (!record) return;
        await this.finish(record, "cancelled");
        await record.opening;
        if (record.browser?.isConnected()) await record.browser.close();
    }

    private async open(record: Recording, url: URL, profile: AuthProfile, replace: boolean): Promise<void> {
        try {
            const browser = await this.launch();
            record.browser = browser;
            if (isFinal(record.state.status)) {
                await browser.close();
                return;
            }
            browser.once("disconnected", () => {
                void this.finish(record, "cancelled", "The recorder browser was closed.");
            });
            const context = await browser.newContext();
            const control = await context.newPage();
            await this.configureControl(control, record, context, url, profile, replace);

            const website = await context.newPage();
            await website.bringToFront();
            if (isFinal(record.state.status)) return;
            record.state.status = "awaiting-user";
            // A failed initial navigation leaves the browser open for the user to retry manually.
            void website.goto(url.href, { waitUntil: "commit", timeout: 30_000 }).catch(() => {
                if (record.state.status === "awaiting-user") {
                    record.state.message = "The initial page did not load. Open the application manually in the recorder window.";
                }
            });
        } catch {
            await this.finish(record, "failed", "Could not open the local authentication recorder.");
        }
    }

    private async configureControl(
        control: Page, record: Recording, context: BrowserContext, url: URL, profile: AuthProfile, replace: boolean,
    ): Promise<void> {
        const { nonce, body } = controlPage(profile, replace);
        await control.route(controlUrl, route => route.fulfill({
            contentType: "text/html; charset=utf-8",
            headers: {
                "content-security-policy": `default-src 'none'; frame-ancestors 'none'; script-src 'nonce-${nonce}'`,
                "cross-origin-opener-policy": "same-origin",
            },
            body,
        }));
        await control.exposeBinding("completeLocalRecording", ({ frame }, action: unknown) => {
            if (frame !== control.mainFrame() || frame.url() !== controlUrl ||
                record.state.status !== "awaiting-user" || (action !== "save" && action !== "cancel")) {
                throw new Error("The local recording is unavailable.");
            }
            if (action === "cancel") {
                void this.finish(record, "cancelled");
                return;
            }
            record.state.status = "saving";
            void this.save(record, context, url, profile, replace);
        });
        control.once("close", () => {
            void this.finish(record, "cancelled", "The consent tab was closed.");
        });
        await control.goto(controlUrl);
    }

    private async save(record: Recording, context: BrowserContext, url: URL, profile: AuthProfile, replace: boolean): Promise<void> {
        try {
            const state = siteState(await context.storageState({ indexedDB: true }), url);
            if (record.state.status !== "saving") return;
            if (!state.cookies.length && !state.origins.length) {
                await this.finish(record, "failed", "The application origin had no reusable browser state to save.");
                return;
            }
            this.store.save(profile, state, replace);
            await this.finish(record, "saved");
        } catch {
            await this.finish(record, "failed", "Could not save the authentication profile.");
        }
    }

    private async finish(record: Recording, status: FinalStatus, message?: string): Promise<void> {
        if (isFinal(record.state.status)) return record.closing;
        record.state.status = status;
        if (message !== undefined) record.state.message = message;
        else delete record.state.message;
        clearTimeout(record.timer);
        record.closing = (async () => {
            try {
                if (record.browser?.isConnected()) await record.browser.close();
            } catch {
                record.state.message = "Close the authentication recorder window manually.";
            } finally {
                if (this.active === record && !record.browser?.isConnected()) this.active = undefined;
            }
        })();
        return record.closing;
    }
}
