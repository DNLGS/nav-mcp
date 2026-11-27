import type { Browser, BrowserContext } from "playwright";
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

    async createContext(storageState?: string | Awaited<ReturnType<BrowserContext["storageState"]>> | null): Promise<void> {
        if (this.context) return;

        this.opening ??= this.browser.getBrowser().newContext({
            storageState: typeof storageState === "string" && storageState
                ? JSON.parse(CryptHelper.decryptFile(
                    storageState,
                    EnvironmentHelper.getInstance().getValue("AES_KEY", "hex")
                ))
                : storageState || undefined
        }).then(context => {
            this.context = context;
        }).finally(() => {
            this.opening = undefined;
        });

        await this.opening;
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

    async getStoraState(): Promise<string>{
        if(this.context === null)
            throw new Error("Context not initialized");

        const data = await this.context.storageState(
            {
                credentials: true,
                indexedDB:true,
            })
        return JSON.stringify(data, null, 2);        
    }

    async setStorageState(value: string): Promise<void>{
        if(this.context === null)
            throw new Error("Context not initialized");

        this.context.setStorageState(value);
    }
}
