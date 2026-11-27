import { chromium, type Browser} from "playwright";

export class BrowserManager
{
    private browser: Browser|null = null;
    private opening: Promise<void>|undefined;
    constructor(){
        this.browser = null;
    }

    async launchBrowser(headless: boolean): Promise<void>{
        if (this.browser) return;

        const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== "AES_KEY"));
        this.opening ??= chromium.launch({headless, env}).then(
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
