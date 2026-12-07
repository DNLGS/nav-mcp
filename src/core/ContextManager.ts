import { request, type BrowserContext, type BrowserContextOptions } from "playwright";
import type { BrowserManager } from "./BrowserManager.js";
import { CryptHelper } from "../infrastructure/CryptHelper.js";
import { EnvironmentHelper } from "../infrastructure/EnvironmentHelper.js";

export class ContextManager{
    private readonly browser: BrowserManager;
    private context: BrowserContext|null = null;
    private opening: Promise<void>|undefined;    
    constructor(browser: BrowserManager){        
        this.browser = browser;
    }

    async createContext(
        storageState?: string | Awaited<ReturnType<BrowserContext["storageState"]>> | null,
        options?: BrowserContextOptions,
    ): Promise<void> {
        if (this.context) return;

        this.opening ??= (async () => this.browser.getBrowser().newContext({
            // Explicit options win over the proxy's location.
            ...(options?.proxy ? await ContextManager.proxyLocation(options.proxy) : {}),
            ...options,
            storageState: typeof storageState === "string" && storageState
                ? JSON.parse(CryptHelper.decryptFile(
                    storageState,
                    EnvironmentHelper.getInstance().getValue("AES_KEY", "hex")))
                : storageState || undefined
        }))().then(async context => {
            // Canvas noise (the stealth plugin has none); one seed per context keeps the fingerprint stable within it.
            await context.addInitScript(seed => {
                const toDataURL = HTMLCanvasElement.prototype.toDataURL;
                HTMLCanvasElement.prototype.toDataURL = function (this: HTMLCanvasElement, ...args: Parameters<HTMLCanvasElement["toDataURL"]>) {
                    try {
                        // Noise goes on a copy so the page's own canvas is never changed.
                        const copy = document.createElement("canvas");
                        copy.width = this.width;
                        copy.height = this.height;
                        const ctx = copy.getContext("2d");
                        if (!ctx || !copy.width || !copy.height) return toDataURL.apply(this, args);
                        ctx.drawImage(this, 0, 0);
                        const image = ctx.getImageData(0, 0, copy.width, copy.height);
                        for (let i = 0; i < image.data.length; i += 4)
                            image.data[i]! ^= ((i * 2654435761 + seed) >>> 16) & 1;
                        ctx.putImageData(image, 0, 0);
                        return toDataURL.apply(copy, args);
                    } catch {
                        return toDataURL.apply(this, args);
                    }
                };
            }, Math.floor(Math.random() * 2 ** 31));
            this.context = context;
        }).finally(() => {
            this.opening = undefined;
        });

        await this.opening;
    } 

    // Timezone, locale and geolocation of the proxy's exit IP, so they never contradict the IP the site sees.
    private static async proxyLocation(proxy: NonNullable<BrowserContextOptions["proxy"]>): Promise<BrowserContextOptions> {
        const api = await request.newContext({ proxy });
        try {
            // shortcut: ip-api.com free tier is plain HTTP, 45 requests/min; switch to a keyed HTTPS service if that limit is hit.
            const geo = await (await api.get("http://ip-api.com/json/?fields=status,message,countryCode,timezone,lat,lon")).json();
            if (geo.status !== "success")
                throw new Error(`Could not locate proxy exit IP: ${geo.message ?? geo.status}`);

            return {
                timezoneId: geo.timezone,
                locale: `${new Intl.Locale(`und-${geo.countryCode}`).maximize().language}-${geo.countryCode}`,
                geolocation: { latitude: geo.lat, longitude: geo.lon },
                permissions: ["geolocation"],
            };
        } finally {
            await api.dispose();
        }
    }

    async closeContext(): Promise<void>{
        if (this.context === null) return

        try{
            await this.context.close()
        }
        finally{
            this.context = null;
        }
    }

    async getContext(): Promise<BrowserContext>{
        if(this.context === null)
            throw new Error("Context not initialized");

        return this.context;
    }

    async getStoraState(options?: Parameters<BrowserContext["storageState"]>[0]): Promise<string>{
        if(this.context === null)
            throw new Error("Context not initialized");

        const data = await this.context.storageState(
            {
                credentials: true,
                indexedDB:true,
                ...options,
            })
        return JSON.stringify(data, null, 2);        
    }

    async setStorageState(value: string): Promise<void>{
        if(this.context === null)
            throw new Error("Context not initialized");

        await this.context.setStorageState(value);
    }
}
