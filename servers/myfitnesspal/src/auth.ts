// The sign-in page Claude opens when you connect this server.
//
// This is a single-user server: instead of accounts, the page asks for one
// passphrase that you set as the OWNER_PASSPHRASE secret in Cloudflare. After
// the first connect, Claude keeps a token and you won't see this page again
// until the token expires or you reconnect.

import { AuthorizationError, CimdFetchError, type ConsentDescription, type OAuthHelpers } from "@cloudflare/workers-oauth-provider";

export interface AuthEnv {
  OAUTH_PROVIDER: OAuthHelpers;
  OWNER_PASSPHRASE: string;
  SERVER_TITLE?: string;
}

const OWNER_ID = "owner";

export const escape = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export async function sameSecret(a: string, b: string): Promise<boolean> {
  // Constant-time compare over fixed-length digests.
  const enc = new TextEncoder();
  const [da, db] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  return crypto.subtle.timingSafeEqual(da, db);
}

function page(title: string, d: ConsentDescription, handle: string, error?: string): string {
  const name = escape(d.clientName || "An app");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Connect ${escape(title)}</title>
<style>
 body{font-family:system-ui,sans-serif;max-width:28rem;margin:3rem auto;padding:0 1rem;color:#222}
 h1{font-size:1.3rem} .muted{color:#666;font-size:.9rem} .err{color:#b00020}
 input[type=password]{width:100%;padding:.6rem;font-size:1rem;margin:.4rem 0 1rem;box-sizing:border-box}
 button{padding:.6rem 1.2rem;font-size:1rem;margin-right:.5rem;cursor:pointer}
</style></head><body>
<h1>Allow ${name} to use ${escape(title)}?</h1>
<p class="muted">${d.clientDomain ? `Published by <strong>${escape(d.clientDomain)}</strong>.` : "This app registered itself; its name is not verified."}
 Access goes to <strong>${escape(d.redirectHost)}</strong>.</p>
${d.redirectIsLoopback ? '<p class="err">This sends access to an app on your computer. Continue only if you just started connecting from it.</p>' : ""}
${error ? `<p class="err">${escape(error)}</p>` : ""}
<form method="post">
 <input type="hidden" name="handle" value="${escape(handle)}">
 <label>Owner passphrase<input type="password" name="passphrase" autocomplete="current-password" required autofocus></label>
 <button name="decision" value="approve">Allow</button>
 <button name="decision" value="deny" formnovalidate>Deny</button>
</form></body></html>`;
}

function render(html: string, headers = new Headers(), status = 200) {
  headers.set("Content-Type", "text/html; charset=utf-8");
  return new Response(html, { status, headers });
}

export async function handleAuthorize(request: Request, env: AuthEnv): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  const title = env.SERVER_TITLE ?? "this MCP server";
  try {
    if (request.method === "GET") {
      const authRequest = await oauth.parseAuthRequest(request);
      const details = await oauth.describeConsent(authRequest);
      const consent = await oauth.beginConsent(authRequest);
      return render(page(title, details, consent.handle), consent.headers);
    }

    if (request.method === "POST") {
      const form = await request.formData();
      const handle = String(form.get("handle") ?? "");
      if (form.get("decision") !== "approve") {
        const denied = await oauth.denyConsent(request, handle);
        denied.headers.set("Location", denied.redirectTo);
        return new Response(null, { status: 302, headers: denied.headers });
      }
      const ok = env.OWNER_PASSPHRASE && (await sameSecret(String(form.get("passphrase") ?? ""), env.OWNER_PASSPHRASE));
      if (!ok) {
        // Slow down guessing; the consent handle is single-use, so retrying means starting over.
        await new Promise((r) => setTimeout(r, 1500));
        return render(
          `<!doctype html><meta charset="utf-8"><p>Wrong passphrase. Go back to Claude and start connecting again.</p>`,
          new Headers(),
          403,
        );
      }
      const approved = await oauth.approveConsent(request, handle);
      const { redirectTo } = await oauth.completeAuthorization({
        request: approved.request,
        userId: OWNER_ID,
        metadata: {},
        scope: approved.request.scope,
        props: { userId: OWNER_ID },
      });
      approved.headers.set("Location", redirectTo);
      return new Response(null, { status: 302, headers: approved.headers });
    }

    return new Response("Method not allowed", { status: 405 });
  } catch (error) {
    if (error instanceof AuthorizationError && error.redirectTo) {
      return Response.redirect(error.redirectTo, 302);
    }
    if (error instanceof AuthorizationError || error instanceof CimdFetchError) {
      const message = error instanceof AuthorizationError ? error.description : "This app could not be verified.";
      return new Response(message, { status: 400, headers: { "Content-Type": "text/plain; charset=utf-8" } });
    }
    throw error;
  }
}
