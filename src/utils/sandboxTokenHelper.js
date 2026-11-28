import dbWrapper from './dbWrapper.js';

export const SANDBOX_BASE = 'https://api-sandbox.upstox.com';

export const sandboxHeaders = (token) => ({
  Authorization: token.startsWith('Bearer ') ? token : `Bearer ${token}`,
  'Content-Type': 'application/json',
  Accept: 'application/json',
});

export const normalizeSandboxToken = (rawToken) => {
  if (typeof rawToken !== 'string') return '';
  return rawToken.trim().replace(/^Bearer\s+/i, '').trim();
};

export const parseSandboxToken = (rawToken) => {
  const token = normalizeSandboxToken(rawToken);
  if (!token) {
    return { valid: false, error: 'Access token is required' };
  }

  const parts = token.split('.');
  if (parts.length !== 3) {
    return { valid: false, error: 'Invalid sandbox token format (expected a JWT)' };
  }

  try {
    const payloadJson = Buffer.from(parts[1], 'base64url').toString('utf8');
    const payload = JSON.parse(payloadJson);
    const issuedAt = typeof payload.iat === 'number' ? new Date(payload.iat * 1000) : null;
    const expiresAt = typeof payload.exp === 'number' ? new Date(payload.exp * 1000) : null;
    const upstoxUserId = payload.sub ? String(payload.sub) : null;
    const isExpired = expiresAt ? expiresAt.getTime() <= Date.now() : false;

    return {
      valid: true,
      token,
      issuedAt,
      expiresAt,
      upstoxUserId,
      isExpired,
    };
  } catch {
    return { valid: false, error: 'Invalid sandbox token: unable to decode JWT payload' };
  }
};

export const maskToken = (token) => {
  if (!token) return null;
  if (token.length <= 16) return `${token.slice(0, 4)}...`;
  return `${token.slice(0, 10)}...${token.slice(-6)}`;
};

const formatMetadata = (parsed, source) => ({
  configured: Boolean(parsed?.token),
  source,
  isExpired: Boolean(parsed?.isExpired),
  issuedAt: parsed?.issuedAt || null,
  expiresAt: parsed?.expiresAt || null,
  upstoxUserId: parsed?.upstoxUserId || null,
  maskedToken: maskToken(parsed?.token),
});

export const resolveSandboxToken = async (userId) => {
  let dbCandidate = null;
  if (userId) {
    const record = await dbWrapper.getSandboxToken(userId);
    if (record?.accessToken) {
      const parsedDb = parseSandboxToken(record.accessToken);
      if (parsedDb.valid) {
        dbCandidate = { ...parsedDb, source: 'db' };
      } else {
        dbCandidate = {
          valid: true,
          token: record.accessToken,
          issuedAt: record.issuedAt || null,
          expiresAt: record.expiresAt || null,
          upstoxUserId: record.upstoxUserId || null,
          isExpired: record.expiresAt ? new Date(record.expiresAt).getTime() <= Date.now() : false,
          source: 'db',
        };
      }
    }
  }

  const envRaw = normalizeSandboxToken(process.env.UPSTOX_SANDBOX_ACCESS_TOKEN || '');
  const envParsed = envRaw ? parseSandboxToken(envRaw) : null;
  const envCandidate = envRaw
    ? (envParsed?.valid
      ? { ...envParsed, source: 'env' }
      : { valid: true, token: envRaw, issuedAt: null, expiresAt: null, upstoxUserId: null, isExpired: false, source: 'env' })
    : null;

  // Prefer active (non-expired) DB token; fall back to active env token if DB is missing or expired.
  let chosen = null;
  if (dbCandidate && !dbCandidate.isExpired) {
    chosen = dbCandidate;
  } else if (envCandidate && !envCandidate.isExpired) {
    chosen = envCandidate;
  } else {
    chosen = dbCandidate || envCandidate;
  }

  if (!chosen) {
    return {
      token: null,
      ...formatMetadata(null, null),
    };
  }

  return {
    token: chosen.token,
    ...formatMetadata(chosen, chosen.source),
  };
};

export const getValidSandboxToken = async (userId) => {
  const resolved = await resolveSandboxToken(userId);
  if (!resolved.token) {
    return {
      error: 'Upstox sandbox token is not configured. Update it in Settings → Sandbox.',
      status: 400,
    };
  }
  if (resolved.isExpired) {
    return {
      error: 'Upstox sandbox token has expired. Generate a new 30-day token in the Upstox Developer Console and update it in Settings → Sandbox.',
      status: 401,
    };
  }
  return { token: resolved.token, meta: resolved };
};
