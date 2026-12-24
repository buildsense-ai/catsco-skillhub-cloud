import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { createApiServer } from "../../apps/api/server.js";
import { loadConfig } from "../../packages/config/index.js";
import { closePools, createStore, getPool } from "../../packages/database/store.js";
import { refreshScopes } from "../../packages/private-summaries/consent.js";
import { processPrivateSummary } from "../../packages/private-summaries/worker.js";
import { sha256 } from "../../packages/domain/index.js";
import { computePrivateSkillContentHash } from "../../packages/private-skills/index.js";

const databaseUrl = process.env.SKILLHUB_TEST_DATABASE_URL;
const mutationWriterSecret = "test-private-mutation-writer-secret-20260822";
const suffix = `${Date.now().toString(36)}-${process.pid}`;
let root;
let upstream;
let server;
let baseUrl;
let upstreamBaseUrl;
let summaryConfig;
let mounted = [];

before(async () => {
  if (!databaseUrl) return;
  root = await fs.mkdtemp(path.join(os.tmpdir(), "skillhub-private-flow-"));
  upstream = http.createServer((req, res) => {
    if (req.url.startsWith('/api/bots/skill-summary-owner?uid=42001') && req.headers.authorization === 'Bearer owner') {
      res.end(JSON.stringify({ botId: '42001', ownerId: '91', ticket: 'read-only' }));
      return;
    }
    if (req.url === '/api/bots/skill-summary-scope' && req.headers.authorization === 'Summary read-only') {
      res.end(JSON.stringify({ botId: '42001', ownerId: '91', references: mounted }));
      return;
    }
    const key = String(req.headers.authorization ?? "").replace(/^ApiKey /, "");
    const uid = key === "bot-key-a" ? "42001" : key === "bot-key-b" ? "42002" : "";
    if (!uid) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ uid }));
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamAddress = upstream.address();
  upstreamBaseUrl = `http://127.0.0.1:${upstreamAddress.port}`;
  const config = loadConfig({
    root,
    storageRoot: path.join(root, "storage"),
    logsRoot: path.join(root, "logs"),
    sharedRoot: path.join(root, "shared"),
    databaseUrl,
    sessionSecret: "test-session-secret-that-is-long-enough-for-tests",
    catsCoBaseUrl: upstreamBaseUrl,
    privateSkillMaxConcurrentUploads: 16,
    mutationWriterEnabled: true,
    mutationWriterSecret,
    nodeEnv: "test"
  });
  summaryConfig = config;
  server = createApiServer(config);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  baseUrl = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (upstream) await new Promise((resolve) => upstream.close(resolve));
  if (root) await fs.rm(root, { recursive: true, force: true });
  await closePools();
});

test("private Bot packages are idempotent, immutable, and isolated by Bot", { skip: !databaseUrl }, async () => {
  const firstBody = packageBody(`private-${suffix}`, "# Private v1\n");
  const concurrent = await Promise.all(
    Array.from({ length: 8 }, () => request("PUT", "/api/bot/private-skill-packages", "bot-key-a", "42001", firstBody))
  );
  assert.ok(concurrent.every((item) => [200, 201].includes(item.status)));
  const references = new Set(concurrent.map((item) => JSON.stringify(item.data.reference)));
  assert.equal(references.size, 1);
  const first = concurrent[0].data;

  const downloaded = await request(
    "GET",
    packagePath(first.reference),
    "bot-key-a",
    "42001"
  );
  assert.equal(downloaded.status, 200);
  assert.equal(downloaded.data.contentHash, firstBody.contentHash);
  assert.equal(downloaded.data.files[0].contentBase64, firstBody.files[0].contentBase64);

  const metadata = await request(
    "POST",
    "/api/bot/private-skill-metadata",
    "bot-key-a",
    "42001",
    { references: [first.reference, { skillId: `priv_${"f".repeat(40)}`, version: "missing" }] }
  );
  assert.equal(metadata.status, 200);
  assert.deepEqual(metadata.data.skills, [{
    source: "skillhub",
    skillId: first.reference.skillId,
    version: first.reference.version,
    displayName: firstBody.name,
    revisionNumber: 1,
    changeSource: "runtime_backup",
    lastChangedAt: metadata.data.skills[0].lastChangedAt
  }]);
  assert.match(metadata.data.skills[0].lastChangedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(Object.hasOwn(metadata.data.skills[0], "lastChangedByUserUid"), false);
  assert.deepEqual(Object.keys(metadata.data.skills[0]).sort(), [
    "changeSource", "displayName", "lastChangedAt", "revisionNumber", "skillId", "source", "version"
  ]);

  const metadataHiddenFromOtherBot = await request(
    "POST",
    "/api/bot/private-skill-metadata",
    "bot-key-b",
    "42002",
    { references: [first.reference] }
  );
  assert.equal(metadataHiddenFromOtherBot.status, 200);
  assert.deepEqual(metadataHiddenFromOtherBot.data.skills, []);

  const hiddenFromOtherBot = await request(
    "GET",
    packagePath(first.reference),
    "bot-key-b",
    "42002"
  );
  assert.equal(hiddenFromOtherBot.status, 404);
  assert.equal(hiddenFromOtherBot.data.error.code, "PRIVATE_SKILL_NOT_FOUND");

  const mismatchedHeader = await request(
    "GET",
    packagePath(first.reference),
    "bot-key-a",
    "42002"
  );
  assert.equal(mismatchedHeader.status, 403);
  assert.equal(mismatchedHeader.data.error.code, "BOT_BINDING_MISMATCH");

  const secondBody = packageBody(firstBody.localSkillId, "# Private v2\n");
  const second = await request("PUT", "/api/bot/private-skill-packages", "bot-key-a", "42001", secondBody);
  assert.equal(second.status, 201);
  assert.equal(second.data.reference.skillId, first.reference.skillId);
  assert.notEqual(second.data.reference.version, first.reference.version);

  const secondMetadata = await request(
    "POST",
    "/api/bot/private-skill-metadata",
    "bot-key-a",
    "42001",
    { references: [second.data.reference] }
  );
  assert.equal(secondMetadata.status, 200, JSON.stringify(secondMetadata.data));
  assert.equal(secondMetadata.data.skills[0].revisionNumber, 2);
  assert.equal(secondMetadata.data.skills[0].changeSource, "runtime_backup");

  const changedBackToFirst = await mutationRequest({
    mutationId: Date.now() + process.pid,
    grantId: `grant-${suffix}`,
    botUid: "42001",
    localSkillId: firstBody.localSkillId,
    name: firstBody.name,
    actorUserUid: 7,
    sourceTopicId: `topic-${suffix}`,
    sourceMessageId: 1001,
    runtimeBodyId: `runtime-${suffix}`,
    clientRequestId: `request-${suffix}`,
    operation: "replace",
    candidateContentHash: firstBody.contentHash,
    candidateSizeBytes: firstBody.files.reduce((total, file) => total + file.size, 0),
    expectedPreviousHash: secondBody.contentHash,
    beforeReference: {
      source: "skillhub",
      skillId: second.data.reference.skillId,
      version: second.data.reference.version,
      contentHash: secondBody.contentHash
    },
    files: firstBody.files
  });
  assert.equal(changedBackToFirst.status, 201);

  const changedMetadata = await request(
    "POST",
    "/api/bot/private-skill-metadata",
    "bot-key-a",
    "42001",
    { references: [first.reference] }
  );
  assert.equal(changedMetadata.data.skills[0].revisionNumber, 1);
  assert.equal(changedMetadata.data.skills[0].changeSource, "conversation_mutation");
  assert.equal(Object.hasOwn(changedMetadata.data.skills[0], "lastChangedByUserUid"), false);
  assert.ok(
    Date.parse(changedMetadata.data.skills[0].lastChangedAt)
      >= Date.parse(metadata.data.skills[0].lastChangedAt)
  );

  const history = await request(
    "POST",
    "/api/bot/private-skill-history",
    "bot-key-a",
    "42001",
    { skillId: first.reference.skillId }
  );
  assert.equal(history.status, 200, JSON.stringify(history.data));
  assert.deepEqual(history.data.versions.map((item) => ({
    version: item.version,
    revisionNumber: item.revisionNumber,
    changeSource: item.changeSource
  })), [{
    version: second.data.reference.version,
    revisionNumber: 2,
    changeSource: "runtime_backup"
  }, {
    version: first.reference.version,
    revisionNumber: 1,
    changeSource: "conversation_mutation"
  }]);
  assert.equal(history.data.nextBeforeRevisionNumber, null);
  assert.ok(history.data.versions.every((item) => /^\d{4}-\d{2}-\d{2}T/.test(item.lastChangedAt)));
  assert.ok(history.data.versions.every((item) => item.displayName === firstBody.name));
  assert.deepEqual(Object.keys(history.data.versions[0]).sort(), [
    "changeSource", "displayName", "lastChangedAt", "revisionNumber", "skillId", "source", "version"
  ]);

  const firstPage = await request(
    "POST",
    "/api/bot/private-skill-history",
    "bot-key-a",
    "42001",
    { skillId: first.reference.skillId, limit: 1 }
  );
  assert.equal(firstPage.status, 200);
  assert.equal(firstPage.data.versions.length, 1);
  assert.equal(firstPage.data.versions[0].revisionNumber, 2);
  assert.equal(firstPage.data.nextBeforeRevisionNumber, 2);
  const secondPage = await request(
    "POST",
    "/api/bot/private-skill-history",
    "bot-key-a",
    "42001",
    {
      skillId: first.reference.skillId,
      limit: 1,
      beforeRevisionNumber: firstPage.data.nextBeforeRevisionNumber
    }
  );
  assert.equal(secondPage.status, 200);
  assert.equal(secondPage.data.versions.length, 1);
  assert.equal(secondPage.data.versions[0].revisionNumber, 1);
  assert.equal(secondPage.data.nextBeforeRevisionNumber, null);

  const historyHiddenFromOtherBot = await request(
    "POST",
    "/api/bot/private-skill-history",
    "bot-key-b",
    "42002",
    { skillId: first.reference.skillId }
  );
  assert.equal(historyHiddenFromOtherBot.status, 200);
  assert.deepEqual(historyHiddenFromOtherBot.data, {
    skillId: first.reference.skillId,
    versions: [],
    nextBeforeRevisionNumber: null
  });

  const oldStillExists = await request("GET", packagePath(first.reference), "bot-key-a", "42001");
  assert.equal(oldStillExists.status, 200);
  assert.equal(oldStillExists.data.contentHash, firstBody.contentHash);
});

test("active idempotent private packages do not consume upload write quota", { skip: !databaseUrl }, async (t) => {
  const limitedRoot = path.join(root, "limited-upload-rate");
  const limitedConfig = loadConfig({
    root: limitedRoot,
    storageRoot: path.join(limitedRoot, "storage"),
    logsRoot: path.join(limitedRoot, "logs"),
    sharedRoot: path.join(limitedRoot, "shared"),
    databaseUrl,
    sessionSecret: "test-session-secret-that-is-long-enough-for-tests",
    catsCoBaseUrl: upstreamBaseUrl,
    privateSkillMaxConcurrentUploads: 16,
    privateSkillMaxUploadsPerMinute: 2,
    nodeEnv: "test"
  });
  const limitedServer = createApiServer(limitedConfig);
  await new Promise((resolve) => limitedServer.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => limitedServer.close(resolve)));
  const address = limitedServer.address();
  const limitedBaseUrl = `http://127.0.0.1:${address.port}`;

  const firstBody = packageBody(`rate-first-${suffix}`, "# Rate first\n");
  const first = await requestAt(limitedBaseUrl, "PUT", "/api/bot/private-skill-packages", "bot-key-a", "42001", firstBody);
  assert.equal(first.status, 201);

  for (let index = 0; index < 5; index += 1) {
    const repeated = await requestAt(limitedBaseUrl, "PUT", "/api/bot/private-skill-packages", "bot-key-a", "42001", firstBody);
    assert.equal(repeated.status, 200);
    assert.deepEqual(repeated.data.reference, first.data.reference);
  }

  const secondBody = packageBody(`rate-second-${suffix}`, "# Rate second\n");
  const second = await requestAt(limitedBaseUrl, "PUT", "/api/bot/private-skill-packages", "bot-key-a", "42001", secondBody);
  assert.equal(second.status, 201);

  const secondRepeated = await requestAt(limitedBaseUrl, "PUT", "/api/bot/private-skill-packages", "bot-key-a", "42001", secondBody);
  assert.equal(secondRepeated.status, 200);

  const thirdBody = packageBody(`rate-third-${suffix}`, "# Rate third\n");
  const limited = await requestAt(limitedBaseUrl, "PUT", "/api/bot/private-skill-packages", "bot-key-a", "42001", thirdBody);
  assert.equal(limited.status, 429);
  assert.equal(limited.data.error.code, "PRIVATE_SKILL_RATE_LIMITED");
});

test("private summary cache is Bot scoped, deduplicated, version bound and revocable", { skip: !databaseUrl }, async () => {
  const pool = await getPool(summaryConfig);
  const store = createStore(summaryConfig);
  const authority = upstreamBaseUrl;
  const id = `summary-${suffix}`;
  const sentence = "把零散的笔记整理成清晰的会议纪要。";
  const body = packageBody(id, `---\ndescription: ${sentence}\n---\n${suffix}`);
  async function upload(bot, payload) {
    const key = bot === '42001' ? 'bot-key-a' : 'bot-key-b';
    const result = await request('PUT', '/api/bot/private-skill-packages', key, bot, payload);
    assert.ok([200,201].includes(result.status));
    return result.data.reference;
  }
  async function metadata(ref, bot = '42001') {
    const key = bot === '42001' ? 'bot-key-a' : 'bot-key-b';
    const result = await request('POST', '/api/bot/private-skill-metadata', key, bot, { references: [ref] });
    assert.equal(result.status, 200);
    return result.data.skills[0];
  }
  const first = await upload('42001', body);
  const second = await upload('42002', body);
  assert.equal(await store.claimPrivateSummary(authority, null), undefined);
  await pool.query("INSERT INTO private_summary_grants(authority,owner_bot_id,approval_ref,include_future) VALUES ($1,'42001','test',true)", [authority]);
  try {
    assert.equal((await metadata(first)).viewerSummary, undefined);
    for (let i = 0; i < 30 && await processPrivateSummary(summaryConfig, store); i++) { /* drain fixture */ }
    assert.equal((await metadata(first)).viewerSummary, sentence);
    assert.equal((await metadata(second, '42002')).viewerSummary, undefined);
    assert.equal(await store.claimPrivateSummary(authority, null), undefined);
    const next = await upload('42001', packageBody(id, "---\ndescription: 修改后的能力简介不会继承旧版本。\n---\n"));
    assert.equal((await metadata(next)).viewerSummary, undefined);
    const job = await store.claimPrivateSummary(authority, null);
    assert.equal(await store.summaryLeaseValid(job), true);
    await pool.query("DELETE FROM private_summary_grants WHERE authority=$1", [authority]);
    assert.equal(await store.summaryLeaseValid(job), false);
    assert.equal((await store.finishPrivateSummary(job, sentence)).rowCount, 0);
    assert.equal((await metadata(first)).viewerSummary, undefined);
  } finally {
    await pool.query("DELETE FROM private_summary_grants WHERE authority=$1", [authority]);
  }
});

test("owner enrollment follows only mounted versions and revokes outstanding leases", { skip: !databaseUrl }, async () => {
  const store = createStore(summaryConfig);
  const authority = upstreamBaseUrl;
  const key = [authority, '42001'];
  async function setting(body, authorization = 'Bearer owner') {
    const response = await fetch(baseUrl + '/api/bots/skill-summaries?uid=42001', {
      method: body ? 'PUT' : 'GET', headers: { authorization, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined
    });
    return { status: response.status, data: await response.json() };
  }
  const sentence = '帮助整理课堂笔记并提炼学习要点。';
  async function backup(version) {
    const body = packageBody('scope-' + suffix, '---\ndescription: ' + sentence + '\n---\n' + version);
    const result = await request('PUT', '/api/bot/private-skill-packages', 'bot-key-a', '42001', body);
    return { ...result.data.reference, contentHash: body.contentHash };
  }
  const first = await backup('first');
  const second = await backup('second');
  mounted = [first];
  assert.equal((await setting({ enabled: true, revision: 'off' }, 'ApiKey bot-key-a')).status, 401);
  assert.equal((await setting({ enabled: true, revision: 'off' }, 'Bearer friend')).status, 403);
  assert.deepEqual((await setting()).data, { enabled: false, legacy: false, revision: 'off' });
  await store.query("INSERT INTO private_summary_grants(authority,owner_bot_id,approval_ref) VALUES ($1,$2,'snapshot')", key);
  try {
    const old = (await setting()).data;
    assert.equal(old.enabled, false);
    assert.equal(old.legacy, true);
    assert.equal((await setting({ enabled: true, revision: 'off' })).status, 409);
    const active = (await setting({ enabled: true, revision: old.revision })).data;
    assert.deepEqual(active, { enabled: true, legacy: false, revision: active.revision });
    assert.equal(await refreshScopes(summaryConfig, store), 1);
    assert.equal(await processPrivateSummary(summaryConfig, store), true);
    const metadata = () => store.findPrivateSkillMetadata({ authority, ownerBotId: key[1], references: [first] });
    assert.equal((await metadata())[0].viewerSummary, sentence);
    assert.equal(await store.claimPrivateSummary(authority, null), undefined);
    mounted = [second];
    await store.query("UPDATE private_summary_grants SET refresh_at=now() WHERE authority=$1 AND owner_bot_id=$2", key);
    await refreshScopes(summaryConfig, store);
    assert.equal((await metadata())[0].viewerSummary, undefined);
    const job = await store.claimPrivateSummary(authority, null);
    assert.equal(job.version, second.version);
    assert.equal((await setting({ enabled: false, revision: active.revision })).data.enabled, false);
    await store.updateSummaryScope(active.revision, mounted);
    assert.equal(await store.summaryLeaseValid(job), false);
    assert.equal((await store.finishPrivateSummary(job, sentence)).rowCount, 0);
    assert.equal(await store.claimPrivateSummary(authority, null), undefined);
  } finally {
    await store.query('DELETE FROM private_summary_grants WHERE authority=$1 AND owner_bot_id=$2', key);
  }
});

function packageBody(localSkillId, text) {
  const bytes = Buffer.from(text);
  const files = [{
    path: "SKILL.md",
    size: bytes.length,
    sha256: sha256(bytes),
    contentBase64: bytes.toString("base64")
  }];
  return {
    localSkillId,
    name: "private-test",
    contentHash: computePrivateSkillContentHash(files),
    files
  };
}

function packagePath(reference) {
  return `/api/bot/skill-packages/${encodeURIComponent(reference.skillId)}/versions/${encodeURIComponent(reference.version)}`;
}

async function request(method, pathname, apiKey, botId, body) {
  return requestAt(baseUrl, method, pathname, apiKey, botId, body);
}

async function requestAt(requestBaseUrl, method, pathname, apiKey, botId, body) {
  const response = await fetch(`${requestBaseUrl}${pathname}`, {
    method,
    headers: {
      Accept: "application/json",
      Authorization: `ApiKey ${apiKey}`,
      "X-CatsCo-Bot-Id": botId,
      ...(body ? { "Content-Type": "application/json" } : {})
    },
    body: body ? JSON.stringify(body) : undefined
  });
  return { status: response.status, data: await response.json() };
}

async function mutationRequest(body) {
  const response = await fetch(`${baseUrl}/api/internal/bot/private-skill-versions`, {
    method: "PUT",
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${mutationWriterSecret}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(body)
  });
  return { status: response.status, data: await response.json() };
}
