// Loads extension modules by path, without a bundler.
import {pathToFileURL, fileURLToPath} from 'node:url';
import path from 'node:path';
export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const load = file => import(pathToFileURL(path.join(root, 'extension', file)).href);
