/** Local plugin root: <repo>/tools/*.mjs -> <repo>. Set PLUGIN_ROOT to override. */
import path from 'node:path'
import { fileURLToPath } from 'node:url'
export const PLUGIN_ROOT = process.env.PLUGIN_ROOT ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')