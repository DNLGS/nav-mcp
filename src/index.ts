#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { createMCPServer } from "./mcp/server.js";

const server = createMCPServer();
const transport = new StdioServerTransport();
await server.connect(transport);
