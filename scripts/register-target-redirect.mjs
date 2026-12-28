import { register } from "node:module";

// Registered after tsx on the command line; Node runs ESM resolve hooks in LIFO order,
// so target-redirect-loader.mjs intercepts ../src/*.ts imports before tsx resolves them.
register(new URL("./target-redirect-loader.mjs", import.meta.url).href, import.meta.url);
