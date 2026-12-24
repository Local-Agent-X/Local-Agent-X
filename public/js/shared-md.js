// Extensions the OS runs, or hands to an interpreter, when the file is opened.
// A chat link that opens one from this machine is labelled with the file's own
// name and a "program" badge (labelProgramLinks), never the agent's words, so a
// script cannot pass as a report. One list for every platform: a chat reads
// the same anywhere.
const PROGRAM_EXTENSIONS = new Set([
  'exe', 'com', 'scr', 'pif', 'cpl', 'msi', 'msp', 'msix', 'appx', 'bat', 'cmd', 'ps1', 'psm1',
  'vbs', 'vbe', 'js', 'jse', 'wsf', 'wsh', 'hta', 'lnk', 'url', 'reg',
  'msc', 'chm', 'ws', 'wsc', 'xll', 'application', 'appref-ms', 'inf', 'scf',
  'settingcontent-ms', 'library-ms', 'search-ms', 'diagcab', 'appinstaller',
  'app', 'command', 'tool', 'scpt', 'pkg', 'mpkg',
  'sh', 'bash', 'zsh', 'desktop', 'appimage', 'run', 'deb', 'rpm',
  'jar', 'py', 'pyw', 'pl', 'rb',
]);

// The decoded path a link points at, parsed the way the browser, the server and
// the desktop window-open handler parse it: the URL path, without query or
// fragment. The file-link click handler (shared-dom.js) opens this same path,
// so a label derived from it names the file the click opens.
function linkPath(href) {
  let path;
  try { path = new URL(href, 'http://localhost/').pathname; } catch { return ''; }
  try { return decodeURIComponent(path); } catch { return path; }
}

// The name of the program a link opens, or null. Read as Win32 reads a path,
// the opener that rewrites the most: ShellExecute stops at a NUL
// (`run.cmd%00.pdf` runs run.cmd) and drops trailing dots and spaces
// (`run.cmd.` runs run.cmd), and a `..` decoded from `%2F..` steps out of the
// segment before it.
function programLinkName(href) {
  const segments = [];
  for (const seg of linkPath(href).split('\0')[0].split(/[\\/]/)) {
    if (seg === '..') segments.pop();
    else if (seg && seg !== '.') segments.push(seg);
  }
  const name = (segments.pop() || '').replace(/[. ]+$/, '');
  const dot = name.lastIndexOf('.');
  return dot !== -1 && PROGRAM_EXTENSIONS.has(name.slice(dot + 1).toLowerCase()) ? name : null;
}

// A link to another site: an absolute http(s) URL off the app's own origin. It
// opens in a browser, which runs nothing, so a page named like a program
// (github.com/vercel/next.js) is still a page. Everything else, a /files/ or
// workspace link, a relative path, a file: URL, is something this machine may
// open.
function isWebLink(href) {
  let url;
  try { url = new URL(href); } catch { return false; } // relative: a path on the app's own origin
  return (url.protocol === 'http:' || url.protocol === 'https:') && url.origin !== location.origin;
}

// Agent-built apps and workspace files are served from the agent origin, not
// this UI's (src/server/agent-origin.ts), so nothing they run can reach the
// shell. laxAgent holds where that is and the files-link capability: /files
// links carry it to this origin's /files redirect in place of the operator
// token. Fetched at load and again on every chat reconnect: the agent origin
// is a fresh port each server start, and a page that outlives a restart would
// otherwise keep pinning to the old one. Until the first answer lands, /apps
// frames load through this origin's redirect and /files links get the
// capability only when clicked.
var laxAgent = { origin: '', filesLinkToken: '' };
// Each app has an origin of its own (src/server/app-origins.ts), so one app's
// page cannot read another's. App id to that origin, as the server gave it.
const laxAppOrigins = new Map();
function refreshLaxAgent() {
  return fetch('/api/agent-origin', { headers: { Authorization: 'Bearer ' + AUTH_TOKEN } })
    .then(r => (r.ok ? r.json() : null))
    .then(d => { if (d) { laxAgent = d; laxAppOrigins.clear(); signDrawnFileImages(); } })
    .catch(() => {});
}
// The agent writes this UI's address as its own machine knows it
// (http://127.0.0.1:<port>/apps/...). Opened from the web, that names the
// reader's computer; it becomes the same page here. Untouched on the machine
// itself.
function ownPageAddress(href) {
  if (typeof location === 'undefined' || !laxAgent.uiPort || /^(127\.0\.0\.1|localhost|\[::1\])$/.test(location.hostname)) return href;
  const m = String(href).match(/^http:\/\/(?:127\.0\.0\.1|localhost):(\d+)(\/.*)?$/);
  return m && Number(m[1]) === laxAgent.uiPort ? (m[2] || '/') : href;
}
// An image drawn from /files/ before the capability arrived was asked for
// without it and refused; ask again with it now.
function signDrawnFileImages() {
  if (typeof document === 'undefined' || !laxAgent.filesLinkToken) return;
  document.querySelectorAll('img[src^="/files/"]').forEach((img) => {
    const src = img.getAttribute('src');
    const signed = agentFilesHref(src);
    if (signed !== src) img.setAttribute('src', signed);
  });
}
const laxAgentReady = refreshLaxAgent();

// One app's origin, asked of the server once and remembered; '' when there is
// no such app or the server did not answer.
function laxAppOrigin(appId) {
  if (laxAppOrigins.has(appId)) return Promise.resolve(laxAppOrigins.get(appId));
  return fetch('/api/agent-origin?app=' + encodeURIComponent(appId), { headers: { Authorization: 'Bearer ' + AUTH_TOKEN } })
    .then(r => (r.ok ? r.json() : null))
    .then(d => {
      const origin = (d && d.appOrigin) || '';
      if (origin) laxAppOrigins.set(appId, origin);
      return origin;
    })
    .catch(() => '');
}

// Is this an origin the server named as an app's own?
function isLaxAppOrigin(origin) {
  for (const known of laxAppOrigins.values()) if (known === origin) return true;
  return false;
}

// The app a link on this origin shows, or '' when it shows none.
function laxAppIdOf(url) {
  if (url.origin !== location.origin) return '';
  const m = url.pathname.match(/^\/(?:apps|dashboards)\/([a-zA-Z0-9_-]{1,64})(?:\/|$)/);
  return m ? m[1] : '';
}

// Where a frame showing agent content loads it, and whether the frame may keep
// the origin it lands on. /apps and /dashboards go straight to that app's own
// origin, once it is known (agentFrameTargetFor asks first); /files goes
// through this origin's redirect. A page this UI's origin would render keeps
// no origin at all (ownOrigin false), so it cannot reach the shell's DOM,
// storage or window.desktop. Only http(s): a javascript: src runs in the
// frame. Cache-busted so an agent's edits show on every load.
function agentFrameTarget(href) {
  let url;
  try { url = new URL(href, location.href); } catch { return null; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  const appOrigin = laxAppOrigins.get(laxAppIdOf(url));
  if (appOrigin) url = new URL(url.pathname + url.search + url.hash, appOrigin);
  if (url.origin === location.origin && url.pathname.startsWith('/files/') && laxAgent.filesLinkToken) {
    url.searchParams.set('ft', laxAgent.filesLinkToken);
  }
  url.searchParams.set('_t', String(Date.now()));
  return { src: url.href, ownOrigin: url.origin !== location.origin };
}

// agentFrameTarget once the origin it needs is known: the agent origin, and
// for an app's page that app's own. Every frame that shows agent content loads
// through this, so an app never lands on the redirect with no origin.
function agentFrameTargetFor(href) {
  let appId = '';
  try { appId = laxAppIdOf(new URL(href, location.href)); } catch { /* agentFrameTarget answers null */ }
  return laxAgentReady
    .then(() => (appId ? laxAppOrigin(appId) : ''))
    .then(() => agentFrameTarget(href));
}

// Every /files link this UI opens carries the files-link capability, never the
// operator token; the server trades it for a one-file signature on the agent
// origin. Only this origin's /files, as a path or as this UI's full address:
// an agent's absolute link may name another host.
function agentFilesHref(url) {
  const ft = laxAgent.filesLinkToken;
  if (!ft) return url;
  let parsed;
  try { parsed = new URL(url, location.origin); } catch { return url; }
  if (parsed.origin !== location.origin || !parsed.pathname.startsWith('/files/') || parsed.searchParams.has('ft')) return url;
  parsed.searchParams.set('ft', ft);
  return url.startsWith('/') ? parsed.pathname + parsed.search + parsed.hash : parsed.href;
}

// Relabels program links in sanitized markup. It reads each href from the
// parsed DOM, the value the click handler reads, so the label and the click
// cannot disagree. The badge
// sits inside the anchor, so opening the program stays one click. Format
// characters in the name are replaced: a right-to-left override would make
// `photo<RLO>gpj.cmd` show as `photodmc.jpg`.
function labelProgramLinks(html) {
  // md() runs on every streaming render, and most of them carry no link.
  if (!html.includes('<a')) return html;
  const tpl = document.createElement('template');
  tpl.innerHTML = html;
  for (const a of tpl.content.querySelectorAll('a[href]')) {
    const href = a.getAttribute('href');
    const name = isWebLink(href) ? null : programLinkName(href);
    if (!name) continue;
    const badge = document.createElement('span');
    badge.className = 'link-program-badge';
    badge.setAttribute('style', 'display:inline-block;margin-left:4px;padding:0 6px;border-radius:8px;font-family:var(--mono);font-size:.62rem;font-weight:600;letter-spacing:.5px;text-transform:uppercase;vertical-align:middle;color:var(--warn);background:color-mix(in srgb, var(--warn) 10%, transparent);border:1px solid color-mix(in srgb, var(--warn) 40%, transparent)');
    badge.textContent = 'program';
    a.textContent = name.replace(/[\p{Cc}\p{Cf}]/gu, '\uFFFD');
    a.append(badge);
  }
  return tpl.innerHTML;
}

// Markdown renderer
// The workspace folders a reply names, each with where in `text` it is named:
// a folder (`workspace/black-friday-sale/`) or a file's own folder, written
// short or in full (C:\…\workspace\…), as text or inside a link md() already
// drew (a placeholder whose href is a /files/ address).
function workspaceFoldersIn(text, placeholders) {
  const found = [];
  const re = /\x00PH(\d+)\x00|(?:^|[^A-Za-z0-9_-])workspace[\\/]([^\s`<>"]*)/gi;
  let m;
  while ((m = re.exec(text))) {
    const drawn = m[1] === undefined ? null : (placeholders[Number(m[1])] || '').match(/href="\/files\/([^"?#]*)/);
    const rest = m[1] === undefined ? m[2] : drawn && drawn[1];
    if (rest === null || rest === undefined) continue;
    const clean = rest.replace(/\\/g, '/').replace(/[.,;:!?)]+$/, '').replace(/^\/+/, '');
    const dir = /\.[A-Za-z0-9]{1,5}$/.test(clean) ? clean.replace(/[^/]*$/, '') : (clean ? clean.replace(/\/?$/, '/') : '');
    found.push({ at: m.index, folder: 'workspace/' + dir });
  }
  return found;
}

// The folder named last before position `at`, or null.
function folderNamedBefore(folders, at) {
  let folder = null;
  for (const f of folders) { if (f.at < at) folder = f.folder; }
  return folder;
}

// The inside of a pair of parentheses, as a pattern: characters of the class
// `plain`, and pairs nested up to `depth` deeper. A character can only match one
// way, so a pair that never closes fails in one pass instead of being retried.
const balancedParens = (plain, depth) => `${plain}*(?:\\(${depth ? balancedParens(plain, depth - 1) : plain + '*'}\\)${plain}*)*`;
// The address of a markdown link or image, up to its closing parenthesis: whole
// inside <angle brackets> (first group), or with balanced parentheses of its own
// (second group), which stay on one line so a stray "(" cannot reach into a later
// paragraph. When they do not balance, it ends at the first ")".
const LINK_ADDRESS = `(?:<([^<>\\n]+)>|((?!\\))[^()]*(?:\\(${balancedParens('[^()\\n]', 3)}\\)[^()\\n]*)*|[^)]+))`;

function md(s) {
  if (!s) return '';

  // Placeholders for protected content
  const placeholders = [];
  function ph(html) { const i = placeholders.length; placeholders.push(html); return '\x00PH' + i + '\x00'; }

  // Every value md() puts in an attribute goes through attr(). Unescaped, a
  // quote in the agent's URL closes the attribute and adds the agent's own
  // style or class: an invisible program link stretched over the window. NUL
  // becomes U+FFFD, as the HTML parser would make it, so a placeholder sentinel
  // caught inside a URL is never restored as markup within the attribute.
  function attr(value) { return esc(value).replace(/\x00/g, '\uFFFD'); }
  // From step 3 on the text is escaped. Builders there decode it, so attr()
  // escapes the real value once.
  function unesc(html) { const d = document.createElement('div'); d.innerHTML = html; return d.textContent; }

  // A /files/ URL for a workspace-relative path. '#' is legal in a file name
  // (Invoice #42.docx) but starts a URL fragment, which would cut the name that
  // the click handler, the server and the desktop opener read; %23 keeps it.
  function filesUrl(rel) {
    return agentFilesHref('/files/' + rel.replace(/^\/+/, '').replace(/#/g, '%23'));
  }

  // Shared builder for workspace/report file links: 📄 + filename, routed
  // through the capability-gated /files/ route. The .file-download class is what
  // the global click handler (shared-dom.js) intercepts to open the file
  // natively in Electron; file-link is kept for existing CSS.
  // The file types a named workspace path links to: documents, and what the
  // agent makes for the user to look at or play (an image, a page, a video, a
  // song, a zip). Each opens in LAX's in-app browser or in its own program
  // (openFileLink, shared-dom.js). Never a script or program. Live 2026-11-26:
  // two Black Friday graphics named as `workspace/…/bf-post.png` rendered as
  // plain code, with nothing to click. The desktop opens the same types outside
  // the workspace (VIEWABLE, desktop/src/open-workspace-file.ts).
  const FILE_EXTS = 'docx?|xlsx?|pptx?|pdf|csv|md|markdown|txt|json|png|jpe?g|gif|webp|svg|html|mp4|webm|mov|m4v|mp3|wav|m4a|ogg|zip';
  const FILE_EXT = new RegExp('\\.(?:' + FILE_EXTS + ')$', 'i');
  const IMAGE_EXT = /\.(?:png|jpe?g|gif|webp|svg)$/i;
  const MEDIA_EXT = /\.(?:mp4|webm|mov|m4v|mp3|wav|m4a|ogg)$/i;
  const fileIcon = (name) => (IMAGE_EXT.test(name) ? '🖼️' : MEDIA_EXT.test(name) ? '🎬' : '📄');
  // A full path on this machine: C:\ or C:/, Git Bash's /c/, or a Mac or Linux
  // home (/Users/…, /home/…). Not /files/ or any other address of this app.
  const LOCAL_PATH = /^(?:[A-Za-z]:\/|\/[A-Za-z]\/|\/(?:Users|home)\/)/;
  // A file outside the workspace (a photo in Pictures) opens in its own program
  // through the desktop app, which decides what it may reach. Without the
  // desktop app there is nothing that can open it, so it stays code.
  function localFileLink(path, label) {
    if (!(window.desktop && window.desktop.openFile)) return null;
    const full = path.replace(/^\/([A-Za-z])\//, (_, drive) => drive.toUpperCase() + ':/');
    const fileName = full.split('/').pop();
    return `<a href="#" data-local-path="${attr(full)}" class="md-link file-link file-download">${label === undefined ? fileIcon(fileName) + ' ' + esc(fileName) : esc(label)}</a>`;
  }
  // An absolute path into the workspace (C:\…\workspace\x, /c/…/workspace/x,
  // /Users/…/workspace/x) as workspace/x, the form /files/ serves; any other
  // path unchanged. Agents name the files they make by full path as often as not.
  function workspaceRelative(path) {
    const slashed = path.replace(/\\/g, '/');
    const abs = slashed.match(/^(?:[A-Za-z]:\/|\/).*?\/workspace\/(.+)$/i);
    return abs ? 'workspace/' + abs[1] : slashed;
  }
  function fileLink(escapedPath) {
    const clean = workspaceRelative(unesc(escapedPath).replace(/^\.\//, ''));
    const ws = clean.match(/^workspace\/(.+)$/i);
    const fileName = clean.split('/').pop();
    return `<a href="${attr(filesUrl(ws ? ws[1] : clean))}" target="_blank" rel="noopener noreferrer" class="md-link file-link file-download">${fileIcon(fileName)} ${esc(fileName)}</a>`;
  }
  // Where an image the agent embedded by its place in the workspace loads
  // from: workspace/x.png, a full path into the workspace, a bare relative
  // x.png, or this app's /files/ address all load through /files/. Null for
  // anything else. Live 2026-11-29: three charts create_chart had just saved
  // were embedded as ![Weight](workspace/…/weight.png) and drew as broken
  // images, because only http(s) and data: sources were allowed.
  function workspaceImageSrc(src) {
    const path = workspaceRelative(src.trim().replace(/^file:\/\/\//i, ''));
    const own = path.match(/^https?:\/\/[^/]+(\/files\/.+)$/);
    if (own) {
      try { return new URL(path).origin === location.origin ? agentFilesHref(own[1]) : null; } catch { return null; }
    }
    if (/^\/files\/./.test(path)) return agentFilesHref(path);
    if (!IMAGE_EXT.test(path.replace(/[?#].*$/, ''))) return null;
    const ws = path.match(/^\.?\/?workspace\/(.+)$/i);
    if (ws) return filesUrl(ws[1]);
    if (/^(?![a-z][a-z0-9+.-]*:)(?!\/)/i.test(path)) return filesUrl(path.replace(/^\.\//, ''));
    return null;
  }

  let h = s;

  // 1. Extract code blocks first (protect from further processing).
  // Note: no inline onclick — sanitizeHtml() strips on*= attributes. Button
  // is wired via document-level delegation below (see code-copy-btn handler).
  // A fence opens on a line of its own, with any label that holds no backtick
  // (c++, objective-c, js {1,3}), and closes on a line of at least as many
  // backticks and nothing else. Failing that, a fence written into a line (Run:
  // ```js) still opens a block, with a plain label. The lookahead takes the
  // label's first word in one step, so a long line is never tried twice over.
  // The class holds the name the highlighter knows (cpp, csharp, objectivec).
  h = h.replace(/^([ \t]*)(`{3,})(?=[ \t]*([^\s`]*))[^`\n]*\n([\s\S]*?^[ \t]*)\2`*(?=[ \t]*$)|```(\w*)\n([\s\S]*?)```/gm, (_, indent = '', ticks, label, body, lang = label, code = body) => {
    const name = lang.replace('++', 'pp').replace('#', 'sharp').replace(/\W/g, '');
    return indent + ph(`<div class="code-block-wrapper"><div class="code-block-header"><span class="code-lang">${attr(lang || 'code')}</span><button type="button" class="code-copy-btn" aria-label="Copy code">Copy</button></div><pre class="code-block"><code${name && ` class="language-${attr(name)}"`}>${esc(code)}</code></pre></div>`);
  });

  // 1.5. Extract LaTeX math (after code blocks so ``` wins, before links so
  // \frac{a}{b} etc. never hits the md regexes). Models emit \[..\] / $$..$$
  // for display math and \(..\) for inline. Single-$ is deliberately NOT a
  // delimiter — "$1.10 and $2" would false-positive on money. Rendered with
  // output:'html' (no MathML) because sanitizeHtml drops <math> subtrees;
  // KaTeX's HTML output is span/class/style only, which the allowlist keeps.
  // If katex failed to load (or the TeX is bad) fall back to escaped source.
  function texToHtml(tex, displayMode) {
    if (typeof katex === 'undefined') return null;
    try {
      return katex.renderToString(tex, { displayMode, output: 'html', throwOnError: false });
    } catch { return null; }
  }
  h = h.replace(/\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]/g, (m, dollars, brackets) => {
    const rendered = texToHtml(dollars || brackets, true);
    return rendered === null ? m : ph(`<div class="md-math-block">${rendered}</div>`);
  });
  h = h.replace(/\\\(([\s\S]+?)\\\)/g, (m, tex) => {
    const rendered = texToHtml(tex, false);
    return rendered === null ? m : ph(rendered);
  });

  // 2. Extract inline images and links before escaping
  h = h.replace(new RegExp('!\\[([^\\]]*)\\]\\(' + LINK_ADDRESS + '\\)', 'g'), (_, alt, bracketed, src = bracketed) => {
    const safeSrc = workspaceImageSrc(src) || (/^(https?:\/\/|data:image\/)/.test(src) ? src : '#');
    return ph(`<img src="${attr(safeSrc)}" alt="${attr(alt)}" class="inline-chat-img" onclick="openLightbox(this.src)" />`);
  });
  h = h.replace(new RegExp('\\[([^\\]]+)\\]\\(' + LINK_ADDRESS + '\\)', 'g'), (_, text, bracketed, url = bracketed) => {
    // Strip trailing sentence punctuation that the agent (or markdown
    // emitter) may have included inside the parens by accident. Without
    // this, "open it here: [...](http://.../index.html.)" produces a link
    // whose href ends in `.` — server returns 404 because the route
    // doesn't match. Same hazard for .docx/.pptx/.pdf links generated by
    // file tools when the agent wraps them mid-sentence.
    let normalizedUrl = ownPageAddress(url.replace(/[.,;:!?]+$/, ''));
    // file:///C:/Users/.../workspace/foo.docx → workspace/foo.docx
    const fileProtoMatch = normalizedUrl.match(/^file:\/\/\/.*?[/\\]workspace[/\\](.+)$/i);
    if (fileProtoMatch) normalizedUrl = 'workspace/' + fileProtoMatch[1].replace(/\\/g, '/');
    // C:\Users\...\workspace\foo.docx or /c/Users/.../workspace/foo.docx → workspace/foo.docx
    const absMatch = normalizedUrl.match(/^(?:[A-Za-z]:[/\\]|\/[a-z]\/).*?[/\\]workspace[/\\](.+)$/i);
    if (absMatch) normalizedUrl = 'workspace/' + absMatch[1].replace(/\\/g, '/');

    // Workspace-relative file links → serve via /files/ route
    const wsMatch = normalizedUrl.match(/^\.?\/?workspace\/(.+)$/);
    if (wsMatch) {
      return ph(`<a href="${attr(filesUrl(wsMatch[1]))}" target="_blank" rel="noopener noreferrer" class="md-link file-download">${esc(text)}</a>`);
    }
    // A full path outside the workspace → the desktop opens it in its program.
    const localPath = normalizedUrl.replace(/^file:\/\/\//i, '').replace(/\\/g, '/');
    const local = LOCAL_PATH.test(localPath) && FILE_EXT.test(localPath) ? localFileLink(localPath, text) : null;
    if (local) return ph(local);
    // This app's own /files/ address written out in full (a write or edit hands
    // the agent http://127.0.0.1:<port>/files/<path> to put in its reply) is the
    // same link as the bare path.
    const ownFiles = normalizedUrl.match(/^https?:\/\/[^/]+(\/files\/.+)$/);
    if (ownFiles) {
      try { if (new URL(normalizedUrl).origin === location.origin) normalizedUrl = ownFiles[1]; } catch { /* not a URL: left as written */ }
    }
    // /files/ links (already resolved by LLM or tool output) → add the files-link capability
    if (/^\/files\/./.test(normalizedUrl)) {
      return ph(`<a href="${attr(agentFilesHref(normalizedUrl))}" class="md-link file-download">${esc(text)}</a>`);
    }
    // /videos/<file>  or  /images/<file>  (absolute or relative) — auth-gated
    // static routes. Add the auth token so the link works when clicked from
    // any context (Electron child window, regular browser tab, copy/paste).
    const mediaMatch = normalizedUrl.match(/^(?:https?:\/\/[^/]+)?(\/(?:videos|images)\/[A-Za-z0-9._-]+)(\?[^#]*)?$/);
    if (mediaMatch) {
      const token = AUTH_TOKEN || '';
      const path = mediaMatch[1];
      const existingQS = mediaMatch[2] || '';
      const sep = existingQS ? '&' : '?';
      const url = path + existingQS + (token ? sep + 'token=' + token : '');
      return ph(`<a href="${attr(url)}" target="_blank" rel="noopener noreferrer" class="md-link">${esc(text)}</a>`);
    }
    // Relative paths to document files → convert to /files/ route. Never an
    // address with a scheme: http://…/report.pdf became /files/http://…, a file
    // that cannot exist (2026-10-24).
    const docMatch = normalizedUrl.match(/^(?![a-z][a-z0-9+.-]*:)[^\/].*\.(docx?|xlsx?|pptx?|pdf|csv)$/i);
    if (docMatch) {
      return ph(`<a href="${attr(filesUrl(normalizedUrl.replace(/^\.\//, '')))}" class="md-link file-download">${esc(text)}</a>`);
    }
    const safeUrl = sanitizeUrl(normalizedUrl);
    return ph(`<a href="${attr(safeUrl)}" target="_blank" rel="noopener noreferrer" class="md-link">${esc(text)}</a>`);
  });

  // 2.5. Auto-linkify bare URLs (http/https). Grok in particular tends to
  // emit raw URLs without markdown brackets and trailing-punctuation patterns
  // ("see https://x.com.") that the legacy post-escape autolinker swallowed
  // into the href. Doing it BEFORE escape keeps the URL intact and lets us
  // strip trailing sentence punctuation cleanly. Image URLs are wrapped as
  // inline images, everything else as plain links. Stop at `)`, `]`, and `*`
  // so markdown-wrapped URLs (`[..](..)`, and crucially `**http://app/**` —
  // agents love bolding the app URL) don't get the closing emphasis markers
  // eaten into the href, which produced a 404'ing link ending in `**`. A `)`
  // that closes a `(` inside the URL (…/Alien_(film)) belongs to it.
  h = h.replace(new RegExp('\\bhttps?://(?:\\(' + balancedParens('[^\\s<>"\'`()\\]*]', 3) + '\\)|[^\\s<>"\'`)\\]*])+', 'g'), (found) => {
    const [, url, trailing] = found.match(/^(.*?)([.,;:!?]*)$/);
    const safeUrl = sanitizeUrl(url);
    if (/\.(?:png|jpe?g|gif|webp|svg)(?:\?|#|$)/i.test(url)) {
      return ph(`<img src="${attr(safeUrl)}" alt="image" class="inline-chat-img" onclick="openLightbox(this.src)" />`) + trailing;
    }
    return ph(`<a href="${attr(safeUrl)}" target="_blank" rel="noopener noreferrer" class="md-link">${esc(url)}</a>`) + trailing;
  });

  // 3. Escape HTML
  h = esc(h);

  // 3.5. Auto-linkify bare workspace file paths (e.g., workspace/report.md)
  h = h.replace(new RegExp('(?:^|\\s)((?:\\./)?workspace/[^\\s<>"]+\\.(?:' + FILE_EXTS + '))', 'gi'), (match, filePath) => {
    return match.replace(filePath, ph(fileLink(filePath)));
  });

  // 4. Inline formatting. A backtick-wrapped workspace path becomes a clickable
  // file link instead of plain code — agents report "written to
  // `workspace/foo.md`", and users expect to click straight through to open it.
  // A file named alone (`bf-post.png`) after the reply named its folder is that
  // folder's file. Live 2026-11-26: a reply said the images were in
  // `workspace/black-friday-sale/`, then listed six by name, none a link.
  const folders = workspaceFoldersIn(h, placeholders);
  h = h.replace(/`([^`]+)`/g, (_, c, at) => {
    const named = workspaceRelative(unesc(c));
    if (/^(?:\.\/)?workspace\/\S+/i.test(named) && FILE_EXT.test(named)) return ph(fileLink(c));
    const local = LOCAL_PATH.test(named) && FILE_EXT.test(named) ? localFileLink(named) : null;
    if (local) return ph(local);
    const folder = /^[^\s/\\]+$/.test(named) && FILE_EXT.test(named) ? folderNamedBefore(folders, at) : null;
    if (folder) return ph(fileLink(folder + c));
    return ph(`<code class="inline-code">${c}</code>`);
  });
  h = h.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
  h = h.replace(/\*(.+?)\*/g, '<em>$1</em>');
  h = h.replace(/~~(.+?)~~/g, '<del>$1</del>');

  // 5. Horizontal rules
  h = h.replace(/^(-{3,}|\*{3,}|_{3,})$/gm, '<hr style="border:none;border-top:1px solid var(--border);margin:12px 0">');

  // 6. Headers
  h = h.replace(/^#### (.+)$/gm, '<h5 class="md-h" style="font-size:.82rem">$1</h5>');
  h = h.replace(/^### (.+)$/gm, '<h4 class="md-h">$1</h4>');
  h = h.replace(/^## (.+)$/gm, '<h3 class="md-h">$1</h3>');
  h = h.replace(/^# (.+)$/gm, '<h2 class="md-h">$1</h2>');

  // 7. Blockquotes
  h = h.replace(/^&gt; (.+)$/gm, '<blockquote style="border-left:3px solid var(--md-quote-bar);padding-left:12px;margin:8px 0;color:var(--md-quote)">$1</blockquote>');

  // 8. Tables
  h = h.replace(/^(\|.+\|)\n(\|[-| :]+\|)\n((?:\|.+\|\n?)+)/gm, (_, header, sep, body) => {
    // A cell keeps its place when it is empty: only the row's outer pipes are
    // dropped. An escaped pipe is text, not an edge. The header sets the width: a
    // long row is cut to it. A short row gets no cells it did not write: filling
    // each one out would make the page rows times columns, not the text's size.
    const cellsOf = (row) => row.slice(1).replace(/\\\|/g, '&#124;').replace(/\|$/, '').split('|').map(c => c.trim());
    const names = cellsOf(header);
    const heads = names.map(c => `<th style="padding:6px 10px;border-bottom:2px solid var(--border);text-align:left;font-size:.78rem">${c}</th>`).join('');
    const rows = body.trim().split('\n').map(cellsOf).map(cells =>
      `<tr>${cells.slice(0, names.length).map(c => `<td style="padding:5px 10px;border-bottom:1px solid var(--border);font-size:.78rem">${c}</td>`).join('')}</tr>`).join('');
    return ph(`<table style="border-collapse:collapse;margin:8px 0;width:100%;font-family:var(--mono)"><thead><tr>${heads}</tr></thead><tbody>${rows}</tbody></table>`);
  });

  // 9. Lists — process line by line for proper grouping
  // Nesting: 2 spaces of indent = one level (models emit 2; tolerate 3-4 per
  // level via floor). A frame's <li> stays open until its next sibling or the
  // frame closes, so a deeper list nests INSIDE the item above it.
  const lines = h.split('\n');
  const result = [];
  const frames = []; // stack of {type:'ul'|'ol', liOpen:boolean}
  const LIST_STYLE = 'style="margin:4px 0;padding-left:20px"';
  function closeFrame() {
    const f = frames.pop();
    if (f.liOpen) result.push('</li>');
    result.push(`</${f.type}>`);
    // The parent's li (that this list nested inside) closes via its own flow.
  }
  function closeAllFrames() { while (frames.length) closeFrame(); }
  function itemHtml(content) {
    // Task-list items: "- [ ] foo" / "- [x] foo" → ☐/☑ (unicode, not
    // <input> — the sanitizer allowlist has no input tag).
    const task = content.match(/^\[( |x|X)\] (.+)$/);
    if (!task) return `<li>${content}`;
    const done = task[1].toLowerCase() === 'x';
    return `<li style="list-style:none;margin-left:-16px">${done ? '☑' : '☐'} ${done ? `<del>${task[2]}</del>` : task[2]}`;
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const ulMatch = line.match(/^(\s*)[-*] (.+)$/);
    const olMatch = line.match(/^(\s*)\d+\. (.+)$/);

    // Detect "1. **Bold header**" pattern — render as section header, not list item
    if (olMatch && olMatch[2].match(/^<strong>.+<\/strong>$/) && olMatch[1] === '') {
      closeAllFrames();
      result.push(`<h4 class="md-h" style="font-size:.88rem;margin-top:14px">${olMatch[2]}</h4>`);
    } else if (ulMatch || olMatch) {
      const m = ulMatch || olMatch;
      const type = ulMatch ? 'ul' : 'ol';
      const depth = Math.min(Math.floor(m[1].length / 2), 3);
      while (frames.length > depth + 1) closeFrame();
      if (frames.length === depth + 1 && frames[frames.length - 1].type !== type) closeFrame();
      while (frames.length < depth + 1) {
        result.push(`<${type} ${LIST_STYLE}>`);
        frames.push({ type, liOpen: false });
      }
      const f = frames[frames.length - 1];
      if (f.liOpen) result.push('</li>');
      result.push(itemHtml(m[2]));
      f.liOpen = true;
    } else if (line.trim() === '' && frames.length) {
      // Blank line inside a list: peek ahead. If the next non-blank line is
      // another list item, keep the list open so the renderer doesn't
      // close+reopen (which restarts <ol> numbering at 1).
      let j = i + 1;
      while (j < lines.length && lines[j].trim() === '') j++;
      const nextLine = j < lines.length ? lines[j] : '';
      if (/^(\s*)[-*] (.+)$/.test(nextLine) || /^(\s*)\d+\. (.+)$/.test(nextLine)) {
        continue; // swallow the blank, keep list open
      }
      closeAllFrames();
      result.push(line);
    } else {
      closeAllFrames();
      result.push(line);
    }
  }
  closeAllFrames();
  h = result.join('\n');

  // 10. Auto-link bare URLs
  h = h.replace(/(https?:\/\/[^\s<"']+\.(?:png|jpg|jpeg|gif|webp|svg))(\s|$)/gi, (_, url, after) => {
    return ph(`<img src="${attr(sanitizeUrl(unesc(url)))}" alt="image" class="inline-chat-img" onclick="openLightbox(this.src)" />`) + after;
  });
  h = h.replace(/(https?:\/\/[^\s<"'\x00*]+)/g, (match) => {
    return ph(`<a href="${attr(sanitizeUrl(unesc(match)))}" target="_blank" rel="noopener noreferrer" class="md-link">${match}</a>`);
  });

  // 11. Paragraphs — double newlines become paragraph breaks, single become <br>
  h = h.replace(/\n{2,}/g, '</p><p>');
  h = h.replace(/\n/g, '<br>');
  h = '<p>' + h + '</p>';
  // Clean up empty paragraphs and paragraphs wrapping block elements
  h = h.replace(/<p><\/p>/g, '');
  h = h.replace(/<p>(<(?:h[2-5]|ul|ol|table|div|blockquote|hr|pre))/g, '$1');
  h = h.replace(/(<\/(?:h[2-5]|ul|ol|table|div|blockquote|hr|pre)>)<\/p>/g, '$1');

  // 12. Restore placeholders — HIGHEST INDEX FIRST, because they nest.
  // Step 2.5 turns a bare URL into PH0; step 4 then finds that sentinel inside
  // backticks and wraps it in a code span of its own, PH1, whose CONTENT is the
  // text "\x00PH0\x00". Ascending, i=0 matched nothing (PH0 was not in the
  // document yet, only inside placeholder 1) and i=1 put it there after the
  // loop had passed — so the reader saw the literal "PH0" where the URL should
  // be. A placeholder can only ever contain sentinels created BEFORE it, so
  // descending restores every inner one before its own index comes up.
  // The placeholder is returned by a function, not passed as the replacement
  // string: there, a $` in the agent's URL would splice the document before it
  // into the href, whose quotes then close the attribute.
  for (let i = placeholders.length - 1; i >= 0; i--) {
    h = h.replace('\x00PH' + i + '\x00', () => placeholders[i]);
  }

  return labelProgramLinks(sanitizeHtml(h));
}
