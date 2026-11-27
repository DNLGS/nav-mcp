import { loadEnvFile } from "node:process";

export class EnvironmentHelper {
    private static instance: EnvironmentHelper;

    private constructor(file: string) {
        loadEnvFile(file);
    }

    static getInstance(file = ".env"): EnvironmentHelper {
        return this.instance ??= new EnvironmentHelper(file);
    }

    getValue(key: string, type: BufferEncoding): Buffer {
        const value = process.env[key];

        if (!value)
            throw new Error(`Variável ${key} não definida`);

        return Buffer.from(value, type);
    }
}