// JWT-based single-user auth for the management dashboard.
// Uses Web Crypto API (no npm dependencies).

const JWT_HEADER = btoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
  .replace(/=/g, '')
  .replace(/\+/g, '-')
  .replace(/\//g, '_');

async function sign(payload: object, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const data = `${JWT_HEADER}.${btoa(JSON.stringify(payload))
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')}`;
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data));
  const sigB64 = btoa(String.fromCharCode(...new Uint8Array(sig)))
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
  return `${data}.${sigB64}`;
}

async function verify(token: string, secret: string): Promise<boolean> {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return false;
    const [header, payload, sig] = parts;
    const key = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['verify']
    );
    const sigBytes = Uint8Array.from(
      atob(sig.replace(/-/g, '+').replace(/_/g, '/')),
      (c) => c.charCodeAt(0)
    );
    const valid = await crypto.subtle.verify(
      'HMAC',
      key,
      sigBytes,
      new TextEncoder().encode(`${header}.${payload}`)
    );
    if (!valid) return false;
    const { exp } = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/'))) as { exp: number };
    return Date.now() / 1000 < exp;
  } catch {
    return false;
  }
}

export async function createToken(jwtSecret: string): Promise<string> {
  const exp = Math.floor(Date.now() / 1000) + 86400; // 24h
  return sign({ sub: 'admin', exp }, jwtSecret);
}

export async function verifyToken(request: Request, jwtSecret: string): Promise<boolean> {
  const cookie = request.headers.get('Cookie') ?? '';
  const match = cookie.match(/(?:^|;\s*)jwt=([^\s;]+)/);
  if (!match?.[1]) return false;
  return verify(match[1], jwtSecret);
}

export function tokenCookie(token: string): string {
  return `jwt=${token}; HttpOnly; SameSite=Strict; Max-Age=86400; Path=/`;
}

export function clearCookie(): string {
  return `jwt=; HttpOnly; SameSite=Strict; Max-Age=0; Path=/`;
}

// Simple constant-time password check against a stored SHA-256 hex hash.
// Use: echo -n "yourpassword" | sha256sum to generate the hash.
export async function checkPassword(
  password: string,
  storedHash: string
): Promise<boolean> {
  const hash = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(password)
  );
  const hex = Array.from(new Uint8Array(hash))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  // Constant-time compare
  let diff = 0;
  const a = hex.padEnd(storedHash.length, '0');
  const b = storedHash.padEnd(hex.length, '0');
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    diff |= (a.charCodeAt(i) ?? 0) ^ (b.charCodeAt(i) ?? 0);
  }
  return diff === 0;
}
