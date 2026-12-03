import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadTs } from './_jiti.mjs';
const factory=(await loadTs('../index.ts')).default;
const {registerRequestSession}=await loadTs('../../shared/request-runtime.ts');
const {source,sse}=await import('./_sse.mjs');

function deferred(){let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};}
async function harness(directory){
 const handlers=new Map(),commands=new Map(),entries=[],notices=[];
 const manager={},run=new AbortController(),onPayload=()=>{};
 const runtime={streamSimple(model,context,options){
  const done=deferred();
  const stream={result:()=>done.promise};
  stream.options=options;
  stream.finish=done.resolve;
  return stream;
 }};
 const base=runtime.streamSimple;
 registerRequestSession({sessionManager:manager,modelRuntime:runtime,agent:{signal:run.signal,onPayload}});
 await factory({on:(name,fn)=>handlers.set(name,fn),registerCommand:(name,command)=>commands.set(name,command),
  registerProvider(){throw Error('must not register providers');},unregisterProvider(){throw Error('must not unregister providers');},
  appendEntry:(name,entry)=>entries.push({name,entry})});
 const ctx={sessionManager:manager,ui:{notify:(text)=>notices.push(text)}};
 await handlers.get('session_start')({},ctx);
 return {handlers,commands,entries,notices,runtime,base,ctx,run,onPayload,
  start:()=>runtime.streamSimple({id:'test',provider:'test',api:'openai-completions'}, {},{signal:run.signal,onPayload,fetch:async()=>new Response(source([sse(null,{choices:[{finish_reason:'stop',delta:{content:'sensitive-answer'}}]}),'data: [DONE]\n\n']),{headers:{'content-type':'text/event-stream'}})}),
  command:args=>commands.get('stream-guard').handler(args,ctx),
  shutdown:()=>handlers.get('session_shutdown')({},ctx),
 };
}
async function isolated(run){
 const directory=mkdtempSync(join(tmpdir(),'stream-guard-command-')),previous=process.env.PI_CODING_AGENT_DIR;
 process.env.PI_CODING_AGENT_DIR=directory;
 try {await run(directory);}finally{
  if(previous===undefined)delete process.env.PI_CODING_AGENT_DIR;else process.env.PI_CODING_AGENT_DIR=previous;
  rmSync(directory,{recursive:true,force:true});
 }
}

test('commands update future policy without provider registration or message repair',()=>isolated(async directory=>{
 const h=await harness(directory);
 try{
  assert.equal(h.handlers.has('message_end'),false);
  const wrapper=h.runtime.streamSimple;
  await h.command('status');assert.match(h.notices.at(-1),/bound/);
  await h.command('off');assert.equal(h.runtime.streamSimple,wrapper);
  const disabled=h.start();
  const response=await disabled.options.fetch('https://offline.invalid');await response.body.cancel();
  disabled.finish({stopReason:'stop'});await Promise.resolve();
  assert.equal(h.entries.length,0);
  await h.command('on');await h.command('tail test 15 100');
  const config=JSON.parse(readFileSync(join(directory,'stream-tail-guard.config.json'),'utf8'));
  assert.deepEqual(config.tailProviders.test,{idleMs:15,maxMs:100});
  await h.command('tail test off');
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(directory,'stream-tail-guard.config.json'),'utf8')).tailProviders),[]);
  await h.command('reload');assert.equal(h.runtime.streamSimple,wrapper);
 }finally{await h.shutdown();assert.equal(h.runtime.streamSimple,h.base);}
}));
test('request config is frozen and diagnostics exclude response contents',()=>isolated(async directory=>{
 const h=await harness(directory);
 try{
  const stream=h.start();
  await h.command('off');
  const result=await stream.options.fetch('https://offline.invalid');
  assert.match(await result.text(),/\[DONE\]/);
  stream.finish({stopReason:'stop',rawStopReason:'stop',content:[{type:'text',text:'sensitive-answer'}],errorMessage:'secret upstream failure'});
  await Promise.resolve();
  assert.equal(h.entries.length,1);
  assert.equal(h.entries[0].entry.transport.reason,'terminal');
  assert.doesNotMatch(JSON.stringify(h.entries),/sensitive-answer|secret upstream failure/);
  await h.command('trace');assert.match(h.notices.at(-1),/terminal/);
  await h.command('trace clear');await h.command('trace');assert.match(h.notices.at(-1),/no completed requests/);
 }finally{await h.shutdown();}
}));
test('invalid config disables startup protection visibly, reload failure retains last valid policy',()=>isolated(async directory=>{
 const path=join(directory,'stream-tail-guard.config.json');writeFileSync(path,'{"enabled":"false"}');
 const h=await harness(directory);
 try{
  await h.command('status');assert.match(h.notices.at(-1),/off/);assert.match(h.notices.at(-1),/configuration error/);
  writeFileSync(path,'{"enabled":true}');await h.command('reload');
  writeFileSync(path,'broken');await h.command('reload');
  await h.command('status');assert.match(h.notices.at(-1),/stream-tail-guard: on/);
  await h.command('tail test -1');assert.match(h.notices.at(-1),/integer/);
 }finally{await h.shutdown();}
}));
test('late completion after shutdown does not write into replacement session',()=>isolated(async directory=>{
 const h=await harness(directory),stream=h.start();
 await h.shutdown();
 stream.finish({stopReason:'stop'});await Promise.resolve();
 assert.equal(h.entries.length,0);
}));
