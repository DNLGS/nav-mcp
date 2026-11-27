import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

export class CryptHelper{
    static saveEncryptFile(value: string, key: Buffer, file: string): void{
        const iv = randomBytes(12);
        const cipher = createCipheriv("aes-256-gcm", key, iv);
        const encrypted = Buffer.concat([
            cipher.update(value, "utf8"),
            cipher.final()
        ]);

        writeFileSync(file,
            Buffer.concat([
                iv,
                cipher.getAuthTag(),
                encrypted
            ]));        
    }

    
    static decryptFile(value: string, key: Buffer): string {
        const data = readFileSync(value);

        const iv = data.subarray(0, 12);
        const tag = data.subarray(12, 28);
        const encrypted = data.subarray(28);

        const decipher = createDecipheriv("aes-256-gcm", key, iv);
        decipher.setAuthTag(tag);

        return Buffer.concat([
            decipher.update(encrypted),
            decipher.final()
        ]).toString("utf8");
    }
}