import test from 'node:test';
import assert from 'node:assert/strict';
import { processPrivateSummary, validSummary } from '../../packages/private-summaries/worker.js';

const sentence = '把零散的笔记整理成清晰的会议纪要。';
const description = 'Organize notes into concise meeting minutes.';
async function run(text, { allowBody = false, lease = true, output = sentence, policy = {}, noJob = false } = {}) {
  const job = { authority:'https://issuer.example', owner_bot_id:'42', skill_id:'private/example',
    version:'v1', id:'version1', content_hash:'a', allow_body:allowBody };
  const config = { botAuth:{ catsCoBaseUrl:job.authority }, privateSkills:{ readEnabled:true, allowedBotIds:['42'], ...policy },
    recommendedDetails:{ url:'https://model.example/v1/responses', model:'sample', apiKey:'fake' } };
  const inputs = [];
  let result;
  let claimed = false;
  const store = {
    async claimPrivateSummary(authority, bots) {
      assert.equal(authority, job.authority);
      assert.deepEqual(bots, ['42']);
      claimed = true;
      return noJob ? null : job;
    },
    async findPrivateSkillVersion() { return { id:job.id, contentHash:job.content_hash }; },
    async summaryLeaseValid() { return lease; },
    async finishPrivateSummary(_, summary, retry) { result = { summary, retry }; }
  };
  await processPrivateSummary(config,store,{
    readPackage:async () => ({files:[{ path:'SKILL.md', contentBase64:Buffer.from(text).toString('base64') }]}),
    generate:async (_, messages) => {
      inputs.push(JSON.parse(messages[1].content));
      return { summary:output };
    }
  });
  return { inputs, result, claimed };
}

const entry = d => '---\nname: private-name\ndescription: ' + JSON.stringify(d) + '\n---\nPrivate body not for transmission.';
test('no grant, disabled reads or an empty allowlist do not call the provider',async () => {
  assert.equal((await run(entry(description),{ noJob:true })).result,undefined);
  assert.equal((await run(entry(description),{ policy:{ readEnabled:false } })).claimed,false);
  assert.equal((await run(entry(description),{ policy:{ allowedBotIds:[] } })).claimed,false);
});
test('reuse compliant prose; send only a standalone description to the provider',async () => {
  const direct = await run(entry(sentence));
  assert.deepEqual(direct.inputs, []);
  assert.equal(direct.result.summary, sentence);
  const rewrite = await run(entry(description));
  assert.deepEqual(rewrite.inputs,[{text:description}]);
  assert.equal(rewrite.result.summary,sentence);
});
test('body fallback needs independent permission and a valid grant at dispatch',async () => {
  assert.deepEqual((await run(entry(''))).inputs, []);
  assert.deepEqual((await run(entry(''),{allowBody:true})).inputs,[{text:'Private body not for transmission.'}]);
  assert.deepEqual((await run(entry(description),{lease:false})).inputs,[]);
});
test('hold unsafe input and do not fall back to raw source on unsafe output',async () => {
  const sanitized = await run(entry(description+' client/hint'));
  assert.deepEqual(sanitized.inputs, [{text:description}]);
  for (const unsafe of ['contact admin@example.org','export /root/file','token: secret-test','访问内部专用客户名单','https://example.org']) {
    const { inputs, result } = await run(entry(unsafe),{allowBody:true});
    assert.deepEqual(inputs,[]);
    assert.equal(result.summary,null);
  }
  for (const output of [sentence+'\n',sentence+'地址：10.0.0.1','这里是内部专用的客户名单。','短','字'.repeat(49),null]) {
    assert.equal(validSummary(output),false);
    assert.equal((await run(entry(description),{output})).result.summary,null);
  }
});
