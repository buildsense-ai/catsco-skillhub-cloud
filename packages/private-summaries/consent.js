import { normalizeCatsCoBaseUrl, readTextLimited } from '../bot-auth/index.js';
import { ValidationError } from '../domain/index.js';

const uid = value => typeof value === 'string' && /^[1-9]\d{0,18}$/.test(value);
const unavailable = () => new ValidationError('Summary authorization unavailable.', 'SUMMARY_UNAVAILABLE', 503);

async function catsCo(config, path, authorization) {
  const origin = normalizeCatsCoBaseUrl(config.botAuth.catsCoBaseUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6000);
  try {
    const response = await fetch(origin + path, {
      headers: { Authorization: authorization }, redirect: 'error', signal: controller.signal
    });
    if (response.status === 403 || response.status === 401) {
      await response.body?.cancel();
      return null;
    }
    const text = await readTextLimited(response, controller, 1024 * 1024);
    if (!response.ok) throw unavailable();
    return JSON.parse(text);
  } catch {
    throw unavailable();
  } finally {
    clearTimeout(timer);
  }
}

export async function ownerSetting(config, store, req, bot, change) {
  const token = req.headers.authorization;
  if (!uid(bot) || !/^Bearer [^\s]+$/.test(token ?? '')) {
    throw new ValidationError('Owner login required.', 'SUMMARY_OWNER_REQUIRED', 401);
  }
  if (change !== undefined && (typeof change?.enabled !== 'boolean'
    || typeof change.revision !== 'string' || change.revision.length > 36)) {
    throw new ValidationError('Invalid summary setting.', 'SUMMARY_INVALID', 400);
  }
  const authority = normalizeCatsCoBaseUrl(config.botAuth.catsCoBaseUrl);
  const action = change?.enabled ? '&issue=1' : '';
  const proof = await catsCo(config, '/api/bots/skill-summary-owner?uid=' + bot + action, token);
  if (!proof || proof.botId !== bot || !uid(proof.ownerId)) {
    throw new ValidationError('Bot owner required.', 'SUMMARY_FORBIDDEN', 403);
  }
  if (!change) return store.summarySetting(authority, bot, proof.ownerId);
  if (change.enabled && (typeof proof.ticket !== 'string' || !proof.ticket || proof.ticket.length > 2048)) throw unavailable();
  const result = await store.setSummarySetting(authority, bot, proof.ownerId, change.revision,
    change.enabled ? proof.ticket : null);
  if (!result) throw new ValidationError('Reload summary setting.', 'SUMMARY_CHANGED', 409);
  return result;
}

export async function mountedSkills(config, grant) {
  const data = await catsCo(config, '/api/bots/skill-summary-scope', 'Summary ' + grant.scope_ticket);
  if (data === null) return null;
  if (data?.botId !== grant.owner_bot_id || data.ownerId !== grant.owner_uid
    || !Array.isArray(data.references) || data.references.length > 1024
    || !data.references.every(r => typeof r?.skillId === 'string' && /^(priv_|private\/)/.test(r.skillId)
      && typeof r.version === 'string' && typeof r.contentHash === 'string' && /^[a-f0-9]{64}$/.test(r.contentHash))) {
    throw unavailable();
  }
  return data.references;
}

export async function refreshScopes(config, store) {
  const policy = config.privateSkills;
  if (!policy.readEnabled || !config.botAuth?.catsCoBaseUrl) return;
  const grants = await store.takeSummaryRefresh(normalizeCatsCoBaseUrl(config.botAuth.catsCoBaseUrl),
    policy.allowAllBots ? null : policy.allowedBotIds ?? []);
  await Promise.all(grants.map(async grant => {
    try {
      await store.updateSummaryScope(grant.setting_id, await mountedSkills(config, grant));
    } catch {
      // An outage must not revoke consent or renew stale scope.
    }
  }));
  return grants.length;
}
