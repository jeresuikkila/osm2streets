// Signing in to OpenStreetMap from the browser: OAuth 2 with PKCE in a popup (what iD does), no server and no client
// secret. The host registers an OAuth 2 app on the OSM server (openstreetmap.org/oauth2/applications, "confidential"
// off, scopes read_prefs + write_api) and serves the redirect page (oauth-callback.html in this package), which hands
// the code back to this window. The token is kept in localStorage per API server.

export interface OsmConfig {
  /** API root: https://api.openstreetmap.org, or the dev server https://master.apis.dev.openstreetmap.org */
  api: string;
  /** the website (authorize page, changeset links); derived from `api` when left out */
  web?: string;
  /** the OAuth 2 app's client id on that server; no id: uploading is off */
  clientId?: string;
  /** the redirect page registered with the app (absolute URL) */
  redirectUri?: string;
  /** shown next to the upload button ("dev server", "openstreetmap.org") */
  label?: string;
}

export interface OsmUser {
  id: number;
  name: string;
  changesets: number;
}

export function webOf(cfg: OsmConfig): string {
  if (cfg.web) return cfg.web.replace(/\/$/, "");
  return cfg.api.replace(/\/$/, "").replace("://api.openstreetmap.org", "://www.openstreetmap.org");
}

const tokenKey = (cfg: OsmConfig) => `lanework:osm-token:${cfg.api}`;

export function storedToken(cfg: OsmConfig): string | null {
  try {
    return localStorage.getItem(tokenKey(cfg));
  } catch {
    return null;
  }
}

export function logout(cfg: OsmConfig) {
  try {
    localStorage.removeItem(tokenKey(cfg));
  } catch {
    /* ignore */
  }
}

const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

function randomString(n = 48): string {
  const a = new Uint8Array(n);
  crypto.getRandomValues(a);
  return b64url(a);
}

async function challengeOf(verifier: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return b64url(new Uint8Array(d));
}

/** Opens the OSM sign-in popup and resolves with an access token once the user allowed Lanework. */
export async function login(cfg: OsmConfig): Promise<string> {
  if (!cfg.clientId || !cfg.redirectUri) throw new Error("No OSM OAuth app configured");
  const web = webOf(cfg);
  const verifier = randomString();
  const state = randomString(16);
  const q = new URLSearchParams({
    response_type: "code",
    client_id: cfg.clientId,
    redirect_uri: cfg.redirectUri,
    scope: "read_prefs write_api",
    state,
    code_challenge: await challengeOf(verifier),
    code_challenge_method: "S256",
  });
  const popup = window.open(`${web}/oauth2/authorize?${q}`, "lanework-osm-login", "width=560,height=720");
  if (!popup) throw new Error("The sign-in window was blocked: allow popups for this site");
  const code = await new Promise<string>((resolve, reject) => {
    const origin = new URL(cfg.redirectUri!).origin;
    const done = (fn: () => void) => {
      window.removeEventListener("message", onMessage);
      clearInterval(timer);
      fn();
    };
    const onMessage = (e: MessageEvent) => {
      const d = e.data as { type?: string; search?: string } | null;
      if (e.origin !== origin || d?.type !== "lanework-oauth") return;
      const p = new URLSearchParams(d.search ?? "");
      if (p.get("state") !== state) return done(() => reject(new Error("Sign-in answer did not match (state)")));
      const c = p.get("code");
      done(() => (c ? resolve(c) : reject(new Error(p.get("error_description") ?? p.get("error") ?? "Sign-in was cancelled"))));
    };
    const timer = setInterval(() => {
      if (popup.closed) done(() => reject(new Error("Sign-in window closed")));
    }, 500);
    window.addEventListener("message", onMessage);
  });
  const res = await fetch(`${web}/oauth2/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: cfg.redirectUri, client_id: cfg.clientId, code_verifier: verifier }),
  });
  if (!res.ok) throw new Error(`OSM token exchange failed (${res.status})`);
  const token = ((await res.json()) as { access_token?: string }).access_token;
  if (!token) throw new Error("OSM sent no access token");
  try {
    localStorage.setItem(tokenKey(cfg), token);
  } catch {
    /* the session still has it */
  }
  return token;
}

/** The signed-in user; null when the token is no longer valid (revoked, expired). */
export async function userDetails(cfg: OsmConfig, token: string): Promise<OsmUser | null> {
  const res = await fetch(`${cfg.api}/api/0.6/user/details.json`, { headers: { Authorization: `Bearer ${token}` } });
  if (res.status === 401 || res.status === 403) return null;
  if (!res.ok) throw new Error(`OSM API ${res.status}`);
  const u = ((await res.json()) as { user?: { id: number; display_name: string; changesets?: { count: number } } }).user;
  return u ? { id: u.id, name: u.display_name, changesets: u.changesets?.count ?? 0 } : null;
}
