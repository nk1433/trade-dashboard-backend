import axios from 'axios';
import dbWrapper from './dbWrapper.js';
import { maskToken, normalizeSandboxToken, parseSandboxToken } from './sandboxTokenHelper.js';

export const EXPIRY_WARNING_DAYS = 15;
const CACHE_TTL_MS = 30 * 1000;
const DEFAULT_COOLDOWN_MS = 35 * 1000;

let cachedSlots = null; // { fetchedAt, slots: [slot1, slot2] }
const cooldownUntil = { 1: 0, 2: 0 };
let roundRobinCursor = 0;

export const invalidateAnalyticsTokenCache = (slot = null) => {
  cachedSlots = null;
  if (slot === 1 || slot === 2) {
    cooldownUntil[slot] = 0;
  } else {
    cooldownUntil[1] = 0;
    cooldownUntil[2] = 0;
  }
};

export const parseAnalyticsToken = (rawToken) => {
  const parsed = parseSandboxToken(rawToken);
  if (!parsed.valid) {
    return {
      ...parsed,
      error: parsed.error?.replace(/sandbox/gi, 'analytics') || 'Invalid analytics token',
    };
  }
  return parsed;
};

const getDaysLeft = (expiresAt) => {
  if (!expiresAt) return null;
  const diff = new Date(expiresAt).getTime() - Date.now();
  return Math.ceil(diff / (1000 * 60 * 60 * 24));
};

const buildCandidate = (slot, rawToken, source, dbRecord = null) => {
  const token = normalizeSandboxToken(rawToken);
  if (!token) {
    return {
      slot,
      configured: false,
      source: null,
      token: null,
      valid: false,
      isExpired: false,
      expiringSoon: false,
      daysLeft: null,
      issuedAt: null,
      expiresAt: null,
      upstoxUserId: null,
      maskedToken: null,
    };
  }

  const parsed = parseAnalyticsToken(token);
  const issuedAt = parsed.valid ? parsed.issuedAt : (dbRecord?.issuedAt || null);
  const expiresAt = parsed.valid ? parsed.expiresAt : (dbRecord?.expiresAt || null);
  const upstoxUserId = parsed.valid ? parsed.upstoxUserId : (dbRecord?.upstoxUserId || null);
  const isExpired = expiresAt ? new Date(expiresAt).getTime() <= Date.now() : false;
  const daysLeft = getDaysLeft(expiresAt);
  const expiringSoon = !isExpired && daysLeft !== null && daysLeft <= EXPIRY_WARNING_DAYS;

  return {
    slot,
    configured: true,
    source,
    token,
    valid: true,
    isExpired,
    expiringSoon,
    daysLeft,
    issuedAt,
    expiresAt,
    upstoxUserId,
    maskedToken: maskToken(token),
  };
};

const resolveEnvTokenForSlot = (slot) => {
  if (slot === 1) return normalizeSandboxToken(process.env.UPSTOXS_ANALYTICS_TOKEN || '');
  if (slot === 2) return normalizeSandboxToken(process.env.UPSTOXS_ANALYTICS_TOKEN_2 || '');
  return '';
};

export const resolveAnalyticsTokens = async (forceRefresh = false) => {
  if (!forceRefresh && cachedSlots && Date.now() - cachedSlots.fetchedAt < CACHE_TTL_MS) {
    return cachedSlots.slots;
  }

  const dbRecords = await dbWrapper.getAnalyticsTokens();
  const bySlot = new Map((dbRecords || []).map((r) => [Number(r.slot), r]));

  const slots = [1, 2].map((slot) => {
    const dbRec = bySlot.get(slot);
    const envRaw = resolveEnvTokenForSlot(slot);

    const dbCand = dbRec?.accessToken ? buildCandidate(slot, dbRec.accessToken, 'db', dbRec) : null;
    const envCand = envRaw ? buildCandidate(slot, envRaw, 'env', null) : null;

    if (dbCand && !dbCand.isExpired) return dbCand;
    if (envCand && !envCand.isExpired) return envCand;
    return dbCand || envCand || buildCandidate(slot, '', null, null);
  });

  cachedSlots = { fetchedAt: Date.now(), slots };
  return slots;
};

export const getAnalyticsTokensStatus = async () => {
  const slots = await resolveAnalyticsTokens(true);
  const now = Date.now();

  const formatted = slots.map((s) => {
    const cd = cooldownUntil[s.slot] || 0;
    const inCooldown = cd > now;
    return {
      slot: s.slot,
      label: s.slot === 1 ? 'Primary Analytics Token' : 'Secondary Analytics Token (Failover)',
      configured: s.configured,
      source: s.source,
      isExpired: s.isExpired,
      expiringSoon: s.expiringSoon,
      daysLeft: s.daysLeft,
      issuedAt: s.issuedAt,
      expiresAt: s.expiresAt,
      upstoxUserId: s.upstoxUserId,
      maskedToken: s.maskedToken,
      inCooldown,
      cooldownRemainingSec: inCooldown ? Math.ceil((cd - now) / 1000) : 0,
    };
  });

  const activeSlots = formatted.filter((s) => s.configured && !s.isExpired);
  const daysList = activeSlots.map((s) => s.daysLeft).filter((d) => d !== null);

  return {
    tokens: formatted,
    summary: {
      activeCount: activeSlots.length,
      configuredCount: formatted.filter((s) => s.configured).length,
      hasExpired: formatted.some((s) => s.configured && s.isExpired),
      hasExpiringSoon: formatted.some((s) => s.configured && !s.isExpired && s.expiringSoon),
      earliestDaysLeft: daysList.length > 0 ? Math.min(...daysList) : null,
      warningThresholdDays: EXPIRY_WARNING_DAYS,
    },
  };
};

export const getOrderedActiveTokens = async () => {
  const slots = await resolveAnalyticsTokens();
  const now = Date.now();
  const active = slots.filter((s) => s.configured && !s.isExpired && s.token);
  if (active.length === 0) return [];

  const healthy = active.filter((s) => (cooldownUntil[s.slot] || 0) <= now);
  if (healthy.length >= 2) {
    // Alternate across healthy tokens for even load distribution
    const idx = roundRobinCursor % healthy.length;
    roundRobinCursor = (roundRobinCursor + 1) % 100000;
    return idx === 0 ? healthy : [healthy[1], healthy[0]];
  }
  if (healthy.length === 1) {
    const cooled = active.filter((s) => (cooldownUntil[s.slot] || 0) > now);
    return [...healthy, ...cooled];
  }
  // Both in cooldown: try the one whose cooldown expires soonest
  return [...active].sort((a, b) => (cooldownUntil[a.slot] || 0) - (cooldownUntil[b.slot] || 0));
};

export const getPrimaryAnalyticsToken = async () => {
  const ordered = await getOrderedActiveTokens();
  if (ordered.length > 0) return ordered[0].token;
  return await dbWrapper.getTokenFromDB();
};

const markSlotCooldown = (slot, retryAfterHeader) => {
  const retrySec = Number(retryAfterHeader);
  const ms = Number.isFinite(retrySec) && retrySec > 0 ? Math.min(retrySec * 1000, 120000) : DEFAULT_COOLDOWN_MS;
  cooldownUntil[slot] = Date.now() + ms;
  console.warn(`[AnalyticsToken] Slot #${slot} rate-limited (429). Cooling down for ${Math.round(ms / 1000)}s and failing over.`);
};

/**
 * Executes an Upstox GET request with dual-token rotation & automatic 429 failover.
 */
export const fetchWithAnalyticsToken = async (url, { timeout = 15000, retries = 2, requireAuth = false, headers: extraHeaders = {} } = {}) => {
  const candidates = await getOrderedActiveTokens();

  if (candidates.length === 0) {
    const fallbackToken = await dbWrapper.getTokenFromDB();
    if (fallbackToken) {
      candidates.push({ slot: 0, token: fallbackToken });
    }
  }

  let lastError = null;
  // Build attempt list: try each configured slot once, plus unauthenticated retry if allowed & needed
  const attempts = candidates.length > 0 ? [...candidates] : (!requireAuth ? [{ slot: null, token: null }] : []);

  for (let round = 0; round <= retries; round++) {
    for (const cand of attempts) {
      const headers = {
        Accept: 'application/json',
        ...extraHeaders,
        ...(cand.token ? { Authorization: `Bearer ${cand.token}` } : {}),
      };

      try {
        return await axios.get(url, { headers, timeout });
      } catch (err) {
        lastError = err;
        const status = err?.response?.status;

        if (status === 429) {
          if (cand.slot) {
            const retryAfter = err?.response?.headers?.['retry-after'] || err?.response?.data?.retry_after;
            markSlotCooldown(cand.slot, retryAfter);
          }
          // Immediately fail over to the next candidate token without waiting!
          continue;
        }

        if (status === 401 && cand.slot) {
          cooldownUntil[cand.slot] = Date.now() + 5 * 60 * 1000; // pause expired slot
          continue;
        }

        // Non-auth/non-429 error (e.g. 400 bad instrument) -> bubble immediately
        throw err;
      }
    }

    // If all configured tokens hit 429 in this round, pause briefly before next round
    if (round < retries) {
      await new Promise((r) => setTimeout(r, 1000 * (round + 1)));
    }
  }

  throw lastError;
};
