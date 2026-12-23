/** The door's own page. It names nothing about what is behind it but the product. */

export const SIGN_IN_PAGE_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "same-origin",
  "Strict-Transport-Security": "max-age=31536000",
  "X-Robots-Tag": "noindex",
};

const STYLE = `
  :root { color-scheme: light dark; --bg:#f5f6f8; --card:#fff; --text:#1b1f27; --muted:#5d6675; --line:#cfd5df; --go:#0b6e7a; --bad:#b3261e; }
  @media (prefers-color-scheme: dark) { :root { --bg:#0e1116; --card:#171b22; --text:#e8ebf0; --muted:#9aa4b4; --line:#343c49; --go:#1a8a97; --bad:#ff9d94; } }
  * { box-sizing:border-box } body { margin:0; min-height:100vh; display:grid; place-items:center; padding:20px; background:var(--bg); color:var(--text); font:16px/1.5 system-ui,sans-serif }
  form { width:100%; max-width:380px; background:var(--card); border:1px solid var(--line); border-radius:14px; padding:28px }
  h1 { font-size:22px; margin:0 0 4px } p { margin:0 0 18px; color:var(--muted) } .bad { color:var(--bad) }
  label { display:block; font-weight:600; margin:14px 0 6px } input { width:100%; padding:12px; font:inherit; color:inherit; background:transparent; border:1px solid var(--line); border-radius:9px }
  button { width:100%; margin-top:22px; padding:12px; font:inherit; font-weight:600; color:#fff; background:var(--go); border:0; border-radius:9px; cursor:pointer }
  :focus-visible { outline:3px solid var(--go); outline-offset:2px }`;

function page(title: string, form: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>${STYLE}</style></head><body>${form}</body></html>`;
}

export function signInPage(problem?: string): string {
  return page("Sign in to Agent X", `<form method="post" action="/door/sign-in"><h1>Agent X</h1>
    ${problem ? `<p class="bad" role="alert">${problem}</p>` : "<p>Sign in to continue.</p>"}
    <label for="n">Username</label><input id="n" name="name" autocomplete="username" autocapitalize="none" spellcheck="false" required autofocus>
    <label for="p">Password</label><input id="p" name="password" type="password" autocomplete="current-password" required>
    <button>Sign in</button></form>`);
}

export function signOutPage(): string {
  return page("Sign out of Agent X", `<form method="post" action="/door/sign-out"><h1>Sign out?</h1>
    <p>Agent X keeps running. You can sign in again at any time.</p><button>Sign out</button></form>`);
}
