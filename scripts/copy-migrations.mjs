import { cp, mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const source = resolve(projectRoot, "src/db/migrations");
const destination = resolve(projectRoot, "dist/db/migrations");

await mkdir(dirname(destination), { recursive: true });
await cp(source, destination, { recursive: true });
