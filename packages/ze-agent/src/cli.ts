#!/usr/bin/env node
import { APP_NAME } from "./config.ts";
import { main } from "./main.ts";

process.title = APP_NAME;
process.env.ZE_AGENT = "true";

await main(process.argv.slice(2));
