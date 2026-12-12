// /session: where you paste a fresh MyFitnessPal session cookie.
//
// MFP has no API login a server can use, so the Worker borrows the session of
// your browser. Paste it here once; the Worker keeps it renewed in KV. Do it
// again only if MFP signs you out (password change, "log out everywhere", or
// more than 30 days without any use).

import { escape, sameSecret, type AuthEnv } from "./auth";
import { MfpClient, MfpError, SESSION_COOKIE } from "./mfp";

interface SessionEnv extends AuthEnv {
  OAUTH_KV: KVNamespace;
}

function page(body: string, status = 200) {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>MyFitnessPal session</title>
<style>
 body{font-family:system-ui,sans-serif;max-width:36rem;margin:3rem auto;padding:0 1rem;color:#222;line-height:1.45}
 h1{font-size:1.3rem} .muted{color:#666;font-size:.9rem} .err{color:#b00020} .ok{color:#0a7a2f}
 input,textarea{width:100%;padding:.6rem;font-size:1rem;margin:.3rem 0 1rem;box-sizing:border-box}
 textarea{height:7rem;font-family:monospace;font-size:.8rem} button{padding:.6rem 1.2rem;font-size:1rem;cursor:pointer}
 code{background:#f2f2f2;padding:0 .2rem}
</style></head><body>${body}</body></html>`,
    { status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } },
  );
}

const form = (message = "") => `
<h1>Connect your MyFitnessPal account</h1>
${message}
<ol>
 <li>Sign in at <a href="https://www.myfitnesspal.com" target="_blank" rel="noreferrer">myfitnesspal.com</a> in Chrome, Edge or Firefox.</li>
 <li>Press <b>F12</b> → <b>Application</b> tab (Firefox: <b>Storage</b>) → <b>Cookies</b> → <code>https://www.myfitnesspal.com</code>.</li>
 <li>MyFitnessPal needs two cookies. In Notepad, write one line:<br>
  <code>${SESSION_COOKIE}=<i>value</i>; _mfp_session=<i>value</i></code><br>
  copying each <b>Value</b> from that list (double-click it, Ctrl+A, Ctrl+C).
  <span class="muted">Or: Network tab → F5 → click the first request → Request Headers → right-click <code>cookie</code> → Copy value, and paste all of it.</span></li>
</ol>
<form method="post">
 <label>Owner passphrase<input type="password" name="passphrase" autocomplete="current-password" required></label>
 <label>Session cookie<textarea name="cookie" required spellcheck="false" autocomplete="off"></textarea></label>
 <button>Save</button>
</form>
<p class="muted">The cookie is stored only in this Worker's storage on your Cloudflare account and is used only to talk to MyFitnessPal.
Treat it like a password. Signing out of MyFitnessPal on all devices makes it useless.</p>`;

export async function handleSessionPage(request: Request, env: SessionEnv): Promise<Response> {
  if (request.method === "GET") return page(form());
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });

  const data = await request.formData();
  const passphrase = String(data.get("passphrase") ?? "");
  if (!env.OWNER_PASSPHRASE || !(await sameSecret(passphrase, env.OWNER_PASSPHRASE))) {
    await new Promise((r) => setTimeout(r, 1500));
    return page(form('<p class="err">Wrong passphrase.</p>'), 403);
  }
  try {
    const who = await new MfpClient(env.OAUTH_KV).setSession(String(data.get("cookie") ?? ""));
    return page(
      `<h1 class="ok">Connected ✔</h1><p>MyFitnessPal account ${escape(who.username ?? `#${who.user_id}`)} is linked. You can close this page.</p>`,
    );
  } catch (e) {
    const msg = e instanceof MfpError ? e.message : "MyFitnessPal did not accept that cookie.";
    return page(form(`<p class="err">${escape(msg)}</p>`), 400);
  }
}
