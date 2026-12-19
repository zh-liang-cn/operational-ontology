/**
 * Expose the orders ontology to AI agents over MCP (stdio). Run with: pnpm mcp
 *
 * Claude Code config example (.mcp.json):
 *   { "mcpServers": { "orders": { "command": "pnpm", "args": ["mcp"] } } }
 *
 * Then ask the agent to "cancel every order of Yamada Trading" and watch the
 * shipped one get refused with a machine-readable error the agent can explain.
 *
 * Over stdio all callers collapse to a single identity; set OO_AGENT to name
 * the agent this server instance serves (actor becomes `agent:<name>`).
 */
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { buildMcpServer } from '../../src/mcp.js'
import { createOrders } from './runtime.js'

const { rt } = createOrders()

await buildMcpServer(rt, { agent: process.env.OO_AGENT }).connect(new StdioServerTransport())
console.error('operational-ontology: orders ontology served over stdio')
