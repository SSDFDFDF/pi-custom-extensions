import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadTs } from './_jiti.mjs';
const { normalizeConfig, requestPolicy, loadConfig, saveConfig, SUPPORTED_APIS } = await loadTs('../config.ts');

test('defaults protect supported APIs without any timer or model-file discovery', () => {
 const config=normalizeConfig({});
 assert.deepEqual(config.apis,[...SUPPORTED_APIS]);
 assert.equal(config.enabled,true);
 assert.deepEqual(Object.keys(config.tailProviders),[]);
 assert.equal(requestPolicy(config,{provider:'dynamic-only',api:'openai-completions'}).tailIdleMs,0);
 assert.equal(requestPolicy(config,{provider:'same',api:'openai-responses'}).api,'openai-responses');
 assert.equal(requestPolicy(config,{provider:'same',api:'openai-completions'}).api,'openai-completions');
 assert.equal(requestPolicy(config,{provider:'same',api:'openai-codex-responses'}),undefined);
});
test('explicit provider/API policy and skips use actual request model',()=>{
 const config=normalizeConfig({apis:['openai-completions'],providers:['a','b'],skipProviders:['b']});
 assert.ok(requestPolicy(config,{provider:'a',api:'openai-completions'}));
 assert.equal(requestPolicy(config,{provider:'a',api:'anthropic-messages'}),undefined);
 assert.equal(requestPolicy(config,{provider:'b',api:'openai-completions'}),undefined);
 assert.equal(requestPolicy(config,{provider:'c',api:'openai-completions'}),undefined);
 assert.equal(requestPolicy(normalizeConfig({apis:[]}),{provider:'a',api:'openai-completions'}),undefined);
 assert.equal(requestPolicy(normalizeConfig({enabled:false}),{provider:'a',api:'openai-completions'}),undefined);
});
test('tail waiting is explicit per provider, validated and immutable per policy snapshot',()=>{
 const config=normalizeConfig({tailProviders:{a:{idleMs:200,maxMs:1000}}});
 const policy=requestPolicy(config,{provider:'a',api:'openai-completions'});
 assert.equal(policy.tailIdleMs,200);
 assert.equal(policy.tailMaxMs,1000);
 assert.equal(requestPolicy(config,{provider:'b',api:'openai-completions'}).tailIdleMs,0);
 config.tailProviders.a.idleMs=900;
 assert.equal(policy.tailIdleMs,200);
 for(const raw of [{enabled:'false'},{notify:1},{apis:['unknown']},{providers:[null]},{graceMs:750},{repairCompletedAbort:true},
 {maxEventBytes:0},{tailProviders:{a:{idleMs:0}}},{tailProviders:{a:{idleMs:100,maxMs:99}}},{tailProviders:{a:{idleMs:100,extra:1}}}]){
  assert.throws(()=>normalizeConfig(raw),undefined,JSON.stringify(raw));
 }
});
test('prototype names cannot accidentally enable tail policies',()=>{
 const config=normalizeConfig({});
 for(const provider of ['constructor','toString','__proto__'])assert.equal(requestPolicy(config,{provider,api:'openai-completions'}).tailIdleMs,0);
 const explicit=normalizeConfig(JSON.parse('{"tailProviders":{"__proto__":{"idleMs":10,"maxMs":20}}}'));
 assert.equal(requestPolicy(explicit,{provider:'__proto__',api:'openai-completions'}).tailIdleMs,10);
 assert.equal({}.idleMs,undefined);
});
test('load/save use a strict, atomic config and do not read model/provider files',()=>{
 const directory=mkdtempSync(join(tmpdir(),'stream-guard-config-'));
 const previous=process.env.PI_CODING_AGENT_DIR;
 process.env.PI_CODING_AGENT_DIR=directory;
 try{
  assert.equal(loadConfig().enabled,true);
  saveConfig({enabled:false});
  saveConfig({notify:true});
  assert.equal(loadConfig().enabled,false);
  assert.equal(loadConfig().notify,true);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(directory,'stream-tail-guard.config.json'),'utf8'))).sort(),['enabled','apis','providers','skipProviders','tailProviders','maxEventBytes','notify'].sort());
  writeFileSync(join(directory,'stream-tail-guard.config.json'),'{broken');
  assert.throws(()=>loadConfig());
  assert.throws(()=>saveConfig({enabled:true}));
  assert.equal(readFileSync(join(directory,'stream-tail-guard.config.json'),'utf8'),'{broken');
 }finally{
  if(previous===undefined)delete process.env.PI_CODING_AGENT_DIR;else process.env.PI_CODING_AGENT_DIR=previous;
  rmSync(directory,{recursive:true,force:true});
 }
});
