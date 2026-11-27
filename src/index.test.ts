import { createInterface } from "node:readline/promises";
import { ActionExecutor } from "./core/ActionExecutor.js";
import { BrowserManager } from "./core/BrowserManager.js";
import { ContextManager } from "./core/ContextManager.js";
import { PageManager } from "./core/PageManager.js";
import { CryptHelper } from "./infrastructure/CryptHelper.js";
import { EnvironmentHelper } from "./infrastructure/EnvironmentHelper.js";

const rl = createInterface({
    input: process.stdin,
    output: process.stdout
});

const browser = new BrowserManager();
const  context = new ContextManager(browser);
const  pageManager = new PageManager(context);
const  actionExe = new ActionExecutor(pageManager);
const ev = EnvironmentHelper.getInstance("src\\.env.test");

try {
    await browser.launchBrowser(false);
    await context.createContext("key.enc");
    const idPage = await pageManager.addPage();
    
    cli: while (true) {
        const command = await rl.question("\n>\n1: goto\n3: Storage Context\n0: exit\n");
        switch (command.trim()) {
            case "1":
                const url = await rl.question("URL: ");
                console.log(await actionExe.goTo(url, idPage));
                break;

            case "3":
                const data = await context.getStoraState();                
                CryptHelper.saveEncryptFile(data, ev.getValue("AES_KEY", "hex"), "key.enc");
                console.log("success")
                break;

            case "0":
                break;

            default:
                console.log("Comando inválido");
        }
        
        switch (command.trim()) {
            case "0":
                break cli;
        }
    }

} catch (error) {
    console.log(error);
}finally{
    await context.closeContext();
    await browser.closeBrowser();    
}

