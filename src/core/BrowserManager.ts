import type { Browser, LaunchOptions } from "playwright";
import { chromium } from "playwright-extra";
import StealthPlugin from "puppeteer-extra-plugin-stealth";

const stealth = StealthPlugin();
// Its fixed ["en-US","en"] would contradict the per-context locale (e.g. the proxy's country).
stealth.enabledEvasions.delete("navigator.languages");
chromium.use(stealth);

export type BrowserLauncher = (options: LaunchOptions) => Promise<Browser>;

// Local Chromium; the Cloudflare worker passes its own launcher instead.
const launchLocal: BrowserLauncher = options => {
    const env = Object.fromEntries(Object.entries(options.env ?? process.env).filter(([name]) => name.toUpperCase() !== "AES_KEY"));
    // Installed Google Chrome instead of "Chrome for Testing", without the "controlled by automated test software" bar.
    return chromium.launch({channel: "chrome", ignoreDefaultArgs: ["--enable-automation"], ...options, env});
};

export class BrowserManager
{
    private browser: Browser|null = null;
    private opening: Promise<void>|undefined;
    constructor(private readonly launcher: BrowserLauncher = launchLocal){}

    async launchBrowser(headless: boolean, options?: LaunchOptions): Promise<void>{
        if (this.browser) return;

        this.opening ??= this.launcher({...options, headless}).then(
            browser=>{
                this.browser = browser
            }).finally(()=>{
                this.opening = undefined;
            });
        await this.opening;
    }

    async closeBrowser(): Promise<void>{
        if (this.browser === null) return

        try{
            await this.browser.close();
        }            
        finally{
            this.browser = null;
        }
    }    

    getBrowser(): Browser{
        if (this.browser === null)
            throw new Error("Broser is not initialized");
        
        return this.browser
    }
}
