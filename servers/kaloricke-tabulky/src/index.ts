// Remote MCP server for kaloricketabulky.cz, running on Cloudflare Workers.
//
//   Claude ──OAuth──► this Worker (/authorize, /oauth/token, /register)
//          ──MCP────► this Worker (/mcp) ──session cookie──► kaloricketabulky.cz

import { OAuthProvider } from "@cloudflare/workers-oauth-provider";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { handleAuthorize, type AuthEnv } from "./auth";
import { KtClient } from "./kt";
import { registerTools } from "./tools";

export interface Env extends AuthEnv {
  OAUTH_KV: KVNamespace;
  KT_EMAIL: string;
  KT_PASSWORD: string;
  STATIC_TOKEN?: string;
}

const SCOPES = ["mcp"];

// The MCP endpoint. Only reached with a valid OAuth token.
const mcpHandler = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const server = new McpServer({ name: "kaloricke-tabulky", version: "0.1.0" });
    registerTools(server, new KtClient(env.KT_EMAIL, env.KT_PASSWORD, env.OAUTH_KV));
    // Stateless: every request gets a fresh server, so no Durable Objects are needed.
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);
    return transport.handleRequest(request);
  },
};

// Everything that isn't /mcp or an OAuth endpoint: the sign-in page and a health check.
const defaultHandler = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/authorize") return handleAuthorize(request, env);
    if (pathname === "/") {
      return new Response(`${env.SERVER_TITLE ?? "MCP server"} is running. Connect Claude to ${new URL("/mcp", request.url)}`, {
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      });
    }
    return new Response("Not found", { status: 404 });
  },
};

// The provider needs this Worker's public URL. Taking it from the first request
// means the same code works on *.workers.dev and on a custom domain unchanged.
const providers = new Map<string, OAuthProvider<Env>>();
function providerFor(origin: string): OAuthProvider<Env> {
  let p = providers.get(origin);
  if (!p) {
    p = new OAuthProvider<Env>({
      apiRoute: "/mcp",
      apiHandler: mcpHandler as never,
      defaultHandler: defaultHandler as never,
      authorizeEndpoint: "/authorize",
      tokenEndpoint: "/oauth/token",
      clientRegistrationEndpoint: "/register",
      scopesSupported: SCOPES,
      requiredScopes: SCOPES,
      resourceMetadata: { resource: `${origin}/mcp`, resource_name: "Kalorické tabulky" },
      clientIdMetadataDocumentEnabled: true,
      accessTokenTTL: 60 * 60 * 24, // 1 day; Claude refreshes it silently
      refreshTokenTTL: 60 * 60 * 24 * 90, // reconnect every 90 days at most
    });
    providers.set(origin, p);
  }
  return p;
}

// Optional fixed token for clients whose OAuth support is weak (some CLIs):
// send `Authorization: Bearer <STATIC_TOKEN>`. Unset STATIC_TOKEN to turn it off.
async function hasStaticToken(request: Request, env: Env): Promise<boolean> {
  const token = env.STATIC_TOKEN;
  const header = request.headers.get("Authorization") ?? "";
  if (!token || token.length < 24 || !header.startsWith("Bearer ")) return false;
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(header.slice(7).trim())),
    crypto.subtle.digest("SHA-256", enc.encode(token)),
  ]);
  return crypto.subtle.timingSafeEqual(a, b);
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/mcp" && (await hasStaticToken(request, env))) {
      return mcpHandler.fetch(request, env);
    }
    return providerFor(url.origin).fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
