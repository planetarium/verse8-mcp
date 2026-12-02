import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { invokeA2A } from '../../dist/a2a/client.js';
import { clearExchangeTokenCache } from '../../dist/auth/tokenExchange.js';
import { runIpAssets } from '../../dist/tools/ipAssets.js';
import { placeDownloaded } from '../../dist/util/ipAssetDownload.js';
const originalFetch = globalThis.fetch;
const exchangeUrl = 'https://vicoop-router.fly.dev/oauth/token';
const poolBase = 'https://assets.verse8.io/services/pools';
const settings = ['VERSE8_TOKEN_EXCHANGE_URL', 'VERSE8_A2A_BASE_URL', 'VERSE8_ACCESS_TOKEN', 'VERSE8_IP_ASSET_DOWNLOAD_ORIGINS'];
const previous = new Map(settings.map(key => [key, process.env[key]]));
let dir;
beforeEach(async () => {
 clearExchangeTokenCache();
 process.env.VERSE8_TOKEN_EXCHANGE_URL = exchangeUrl;
 process.env.VERSE8_A2A_BASE_URL = poolBase + '/';
 process.env.VERSE8_ACCESS_TOKEN = 'source-secret';
 delete process.env.VERSE8_IP_ASSET_DOWNLOAD_ORIGINS;
 dir = await fs.mkdtemp(path.join(os.tmpdir(), 'v8-ip-assets-'));
});
afterEach(async () => {
 globalThis.fetch = originalFetch;
 for (const [key, value] of previous) {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
 }
 await fs.rm(dir, { recursive: true, force: true });
});
function token(scope, expires = 300) { return Response.json({ access_token: 'opaque.Token~123', token_type: 'Bearer', issued_token_type: 'urn:ietf:params:oauth:token-type:access_token', expires_in: expires, scope }); }
function mock(taskResult, options = {}) {
 const calls = [];
 globalThis.fetch = async (url, init) => {
  calls.push({url, init}); assert.equal(init.redirect, 'error');
  if (url === exchangeUrl) { const form = new URLSearchParams(init.body); assert.equal(form.get('subject_token'), 'source-secret'); return token(form.get('scope'), options.expires ?? 300); }
  assert.equal(init.headers.authorization, 'Bearer opaque.Token~123'); assert.ok(!init.body.includes('source-secret'));
  const request = JSON.parse(init.body); return Response.json({ jsonrpc: '2.0', id: request.id, result: taskResult });
 };
 return calls;
}
const task = { kind: 'task', id: 'task-a', contextId: 'context-a', status: {state: 'completed'}, artifacts: [{ artifactId: 'asset', parts: [{kind: 'file', file: {name: '../private.txt', bytes: Buffer.from('actual asset bytes').toString('base64')}}]}] };
// INV-3: Reject untrusted hosts before either endpoint receives a credential.
test('each endpoint requires explicit trusted HTTPS configuration before dispatch', async () => {
 let calls = 0;
 globalThis.fetch = async () => { calls++; throw new Error(); };
 for (const [setting, error] of [[settings[0], /token_exchange_not_configured/], [settings[1], /a2a_not_configured/]]) {
  const valid = process.env[setting];
  for (const invalid of ['', 'http://localhost', 'https://other.fly.dev', 'https://verse8.io.example.org', 'https://vicoop-router.fly.dev.example.org', 'https://user@verse8.io', 'https://verse8.io?x', 'https://verse8.io#x']) {
   process.env[setting] = invalid;
   await assert.rejects(invokeA2A('maple', 'tasks/get', {id:'t'}, 'source-secret'), error);
  }
  process.env[setting] = valid;
 }
 assert.equal(calls, 0);
});
test('exchange sends source only to fixed endpoint, least scope and saves actual inline bytes', async () => {
 const calls = mock(task);
 const result = await runIpAssets({pool: 'maple', method: 'message/send', text: 'asset', projectDir: dir});
 assert.equal(result.ok, true); assert.equal(result.taskId, 'task-a'); assert.equal(result.files.length, 1);
 assert.equal(await fs.readFile(result.files[0].path, 'utf8'), 'actual asset bytes');
 assert.equal(result.files[0].name, 'private.txt'); assert.ok(result.files[0].path.startsWith(path.join(await fs.realpath(dir), '.verse8/ip-assets')));
 assert.equal(calls[0].url, exchangeUrl); assert.equal(calls[1].url, poolBase + '/maple');
 assert.equal(new URLSearchParams(calls[0].init.body).get('scope'), 'a2a:message.send');
 assert.equal(new URLSearchParams(calls[0].init.body).get('resource'), poolBase + '/maple');
 assert.ok(!JSON.stringify(result).includes('source-secret')); assert.ok(!JSON.stringify(result).includes('opaque.Token~123'));
});
test('checkpoint staging excludes newly received assets in existing projects', async () => {
 const git = (...args) => execFileSync('git', args, {cwd: dir, encoding: 'utf8'});
 git('init', '--quiet');
 await fs.mkdir(path.join(dir, '.verse8'));
 await fs.writeFile(path.join(dir, '.verse8', '.gitignore'), 'preview.log\n');
 await fs.writeFile(path.join(dir, 'scene.txt'), 'tracked by checkpoint');
 mock(task);
 const result = await runIpAssets({pool:'maple', method:'tasks/get', taskId:'task-a', projectDir:dir});
 assert.equal(result.ok, true);
 assert.equal(await fs.readFile(result.files[0].path, 'utf8'), 'actual asset bytes');
 git('add', '-A', '--', '.');
 assert.equal(git('ls-files', '--', '.verse8/ip-assets'), '');
 assert.equal(git('ls-files', '--', 'scene.txt').trim(), 'scene.txt');
});
test('an ineffective existing ignore file stops artifact writes', async () => {
 const output = path.join(dir, '.verse8', 'ip-assets');
 await fs.mkdir(output, {recursive:true});
 await fs.writeFile(path.join(output, '.gitignore'), ' *\n');
 mock(task);
 const result = await runIpAssets({pool:'maple', method:'tasks/get', taskId:'task-a', projectDir:dir});
 assert.equal(result.error, 'artifact_invalid');
 assert.deepEqual(await fs.readdir(output), ['.gitignore']);
});
test('cache is separated by source identity, pool and operation and renews near expiry', async () => {
 let exchanges = 0;
 globalThis.fetch = async (url, init) => {
  if (url.endsWith('/token')) { exchanges++; return token(new URLSearchParams(init.body).get('scope')); }
  return Response.json({jsonrpc: '2.0', id: JSON.parse(init.body).id, result: task});
 };
 await invokeA2A('maple', 'tasks/get', {id:'t'}, 'a'); await invokeA2A('maple', 'tasks/get', {id:'t'}, 'a'); assert.equal(exchanges, 1);
 await invokeA2A('maple', 'tasks/get', {id:'t'}, 'b'); await invokeA2A('other', 'tasks/get', {id:'t'}, 'a'); await invokeA2A('maple', 'tasks/cancel', {id:'t'}, 'a'); assert.equal(exchanges, 4);
 process.env.VERSE8_TOKEN_EXCHANGE_URL = 'https://second.verse8.io/token';
 await invokeA2A('maple', 'tasks/get', {id:'t'}, 'a'); assert.equal(exchanges, 5);
 const now = Date.now; Date.now = () => now() + 301000;
 try { await invokeA2A('maple', 'tasks/get', {id:'t'}, 'a'); assert.equal(exchanges, 6); } finally { Date.now = now; }
});
test('URI artifacts are rejected without download or exposing URL', async () => {
 const calls = mock({...task, artifacts:[{artifactId:'uri',parts:[{kind:'file',file:{uri:'https://provider.example/private?secret=x'}}]}]});
 const result = await runIpAssets({pool:'maple',method:'tasks/get',taskId:'task-a',projectDir:dir});
 assert.equal(result.ok,false); assert.equal(result.error,'artifact_invalid'); assert.equal(calls.length,2); assert.ok(!JSON.stringify(result).includes('provider.example'));
});
test('symlink output directories cannot write outside project', async () => {
 await fs.symlink(os.tmpdir(), path.join(dir,'.verse8'));
 mock(task); const result = await runIpAssets({pool:'maple',method:'tasks/get',taskId:'task-a',projectDir:dir});
 assert.equal(result.ok,false); assert.equal(result.error,'artifact_invalid');
});
test('exchange errors redact upstream tokens and response bodies without resource fallback', async () => {
 let calls=0; globalThis.fetch=async () => {calls++; return new Response('source-secret opaque.Token~123', {status:403});};
 const result=await runIpAssets({pool:'maple',method:'message/send',text:'asset',projectDir:dir});
 assert.equal(result.error,'token_exchange_access_denied'); assert.equal(calls,1); assert.ok(!JSON.stringify(result).includes('source-secret'));
});
test('interrupted streaming preserves observed task and never retries dispatch', async () => {
 let calls=0;
 globalThis.fetch=async (url,init) => {
  calls++; if(url.endsWith('/token')) return token(new URLSearchParams(init.body).get('scope'));
  const id=JSON.parse(init.body).id;
  let pull=0; return new Response(new ReadableStream({pull(c){ if(pull++===0)c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({jsonrpc:'2.0',id,result:{kind:'task',id:'task-live',contextId:'ctx',status:{state:'working'}}})}\n\n`)); else c.error(new Error('network source-secret')); }}),{headers:{'content-type':'text/event-stream'}});
 };
 const result=await runIpAssets({pool:'maple',method:'message/stream',text:'asset',projectDir:dir});
 assert.equal(result.error,'a2a_interrupted'); assert.equal(result.taskId,'task-live'); assert.equal(calls,2); assert.ok(result.messageId); assert.ok(!JSON.stringify(result).includes('source-secret'));
});
test('SSE parses chunked CRLF data and saves completed file artifact', async () => {
 globalThis.fetch=async (url,init) => {
  if(url.endsWith('/token')) return token(new URLSearchParams(init.body).get('scope'));
  const id=JSON.parse(init.body).id;
  const wire=`: keepalive\r\n\r\ndata: ${JSON.stringify({jsonrpc:'2.0',id,result:task})}\r\n\r\n`;
  return new Response(new ReadableStream({start(c){for(let i=0;i<wire.length;i+=7)c.enqueue(new TextEncoder().encode(wire.slice(i,i+7)));c.close();}}),{headers:{'content-type':'text/event-stream'}});
 };
 const result=await runIpAssets({pool:'maple',method:'message/stream',text:'asset',projectDir:dir}); assert.equal(result.ok,true); assert.equal(result.files.length,1);
});
test('invalid scopes, expiry and wrong RPC ids fail closed', async () => {
 for(const response of [{scope:'a2a:task.cancel',expires_in:300},{scope:'a2a:task.read',expires_in:301}]) {
  clearExchangeTokenCache(); globalThis.fetch=async()=>token(response.scope,response.expires_in);
  await assert.rejects(invokeA2A('maple','tasks/get',{id:'t'},'source-secret'),/token_exchange_invalid_response/);
 }
 globalThis.fetch=async(url,init)=>url.endsWith('/token')?token(new URLSearchParams(init.body).get('scope')):Response.json({jsonrpc:'2.0',id:'wrong',result:task});
 await assert.rejects(invokeA2A('maple','tasks/get',{id:'t'},'source-secret'),/a2a_invalid_response/);
});
test('MCP dispatcher exposes file paths without source credentials in output or audit', async () => {
 const {createServer} = await import('../../dist/server.js');
 const before = process.env.VERSE8_AUDIT_LOG_PATH;
 const log = path.join(dir,'audit.log'); process.env.VERSE8_AUDIT_LOG_PATH = log;
 try {
  mock(task); const server = createServer();
  const result = await server._requestHandlers.get('tools/call')({method:'tools/call',params:{name:'verse8_ip_assets',arguments:{pool:'maple',method:'message/send',text:'asset',projectDir:dir}}},{});
  assert.equal(result.isError,false); const output = JSON.parse(result.content[0].text);
  assert.equal(output.files.length,1); assert.equal(await fs.readFile(output.files[0].path,'utf8'),'actual asset bytes');
  const logs = await fs.readFile(log,'utf8'); assert.ok(!logs.includes('source-secret')); assert.ok(!logs.includes('opaque.Token~123'));
 } finally { if(before===undefined)delete process.env.VERSE8_AUDIT_LOG_PATH;else process.env.VERSE8_AUDIT_LOG_PATH=before; }
});
test('incomplete streamed artifacts are not written', async () => {
 globalThis.fetch=async(url,init)=> {
  if(url.endsWith('/token'))return token(new URLSearchParams(init.body).get('scope'));
  const id=JSON.parse(init.body).id;
  return new Response(`data: ${JSON.stringify({jsonrpc:'2.0',id,result:{kind:'artifact-update',taskId:'task-a',contextId:'ctx',artifact:task.artifacts[0],lastChunk:false}})}\n\n`,{headers:{'content-type':'text/event-stream'}});
 };
 const result=await runIpAssets({pool:'maple',method:'tasks/resubscribe',taskId:'task-a',projectDir:dir});
 assert.equal(result.ok,true); assert.deepEqual(result.files,[]); assert.deepEqual(result.incompleteArtifacts,['asset']);
});
test('oversized token responses are rejected before resource dispatch', async () => {
 let calls = 0; globalThis.fetch=async()=>{calls++;return new Response('x'.repeat(65537));};
 await assert.rejects(invokeA2A('maple','tasks/get',{id:'t'},'source-secret'),/token_exchange_response_too_large/); assert.equal(calls,1);
});
test('resource authentication failure is never retried and clears cached tokens', async () => {
 let exchanges=0, resources=0;
 globalThis.fetch=async(url,init)=>{if(url.endsWith('/token')){exchanges++;return token(new URLSearchParams(init.body).get('scope'));} resources++;return new Response('',{status:401});};
 for(let i=0;i<2;i++)await assert.rejects(invokeA2A('maple','tasks/get',{id:'t'},'source-secret'),/a2a_access_denied/);
 assert.equal(exchanges,2);assert.equal(resources,2);
});
test('repeated task snapshots reuse content-addressed files without overwriting', async () => {
 mock(task);
 const input={pool:'maple',method:'tasks/get',taskId:'task-a',projectDir:dir};
 const first=await runIpAssets(input);const second=await runIpAssets(input);
 assert.equal(first.files[0].path,second.files[0].path); assert.equal((await fs.readdir(path.dirname(first.files[0].path))).length,1);
 await fs.writeFile(first.files[0].path,'tampered');
 const third=await runIpAssets(input); assert.equal(third.error,'artifact_invalid');assert.equal(await fs.readFile(first.files[0].path,'utf8'),'tampered');
});
test('stream append adds parts and writes only after lastChunk', async () => {
 globalThis.fetch=async(url,init)=> {
  if(url.endsWith('/token'))return token(new URLSearchParams(init.body).get('scope'));
  const id=JSON.parse(init.body).id;
  const events=[{kind:'artifact-update',taskId:'t',artifact:{artifactId:'a',parts:[{kind:'file',file:{bytes:'YQ==',name:'a'}}]},lastChunk:false},
   {kind:'artifact-update',taskId:'t',artifact:{artifactId:'a',parts:[{kind:'file',file:{bytes:'Yg==',name:'b'}}]},append:true,lastChunk:true}];
  return new Response(events.map(result=>`data: ${JSON.stringify({jsonrpc:'2.0',id,result})}\n\n`).join(''),{headers:{'content-type':'text/event-stream'}});
 };
 const result=await runIpAssets({pool:'maple',method:'tasks/resubscribe',taskId:'t',projectDir:dir});
 assert.equal(result.ok,true);assert.equal(result.files.length,2);assert.equal(await fs.readFile(result.files[0].path,'utf8'),'a');assert.equal(await fs.readFile(result.files[1].path,'utf8'),'b');
});
test('resubscribe tail without base artifact is not saved as complete', async () => {
 globalThis.fetch=async(url,init)=> {
  if(url.endsWith('/token'))return token(new URLSearchParams(init.body).get('scope'));
  return new Response(`data: ${JSON.stringify({jsonrpc:'2.0',id:JSON.parse(init.body).id,result:{kind:'artifact-update',taskId:'t',artifact:task.artifacts[0],append:true,lastChunk:true}})}\n\n`,{headers:{'content-type':'text/event-stream'}});
 };
 const result=await runIpAssets({pool:'maple',method:'tasks/resubscribe',taskId:'t',projectDir:dir});assert.equal(result.ok,true);assert.deepEqual(result.files,[]);assert.deepEqual(result.incompleteArtifacts,['asset']);
});
test('multi-MiB inline base64 saves actual bytes without regex stack exhaustion', async () => {
 const bytes = Buffer.alloc(6 * 1024 * 1024, 1);
 mock({...task, artifacts:[{artifactId:'large',parts:[{kind:'file',file:{name:'large.bin',bytes:bytes.toString('base64')}}]}]});
 const result=await runIpAssets({pool:'maple',method:'tasks/get',taskId:'task-a',projectDir:dir});
 assert.equal(result.ok,true);assert.equal(result.files[0].sizeBytes,bytes.length);
 assert.deepEqual(await fs.readFile(result.files[0].path),bytes);
});
test('base64 validator rejects invalid alphabet and malformed padding', async () => {
 for(const bytes of ['A===','====','YQ=','YQ===','Y=Q=','=YQ=','YQ==YQ==','YQ==\n','YQ_=', 'YQ-=', 'éQ==']) {
  mock({...task, artifacts:[{artifactId:'invalid',parts:[{kind:'file',file:{bytes}}]}]});
  const result=await runIpAssets({pool:'maple',method:'tasks/get',taskId:'task-a',projectDir:dir});
  assert.equal(result.error,'artifact_invalid',JSON.stringify(bytes));
 }
 for(const bytes of ['','YQ==','YWI=','YWJj']) {
  mock({...task, artifacts:[{artifactId:'valid',parts:[{kind:'file',file:{bytes}}]}]});
  const result=await runIpAssets({pool:'maple',method:'tasks/get',taskId:'task-a',projectDir:dir});
  assert.equal(result.ok,true,JSON.stringify(bytes));assert.deepEqual(await fs.readFile(result.files[0].path),Buffer.from(bytes,'base64'));
 }
});
test('provider artifact IDs cannot collide with status messages in either stream order', async () => {
 const artifact={...task.artifacts[0],artifactId:'message-0'};
 const fileEvent={kind:'artifact-update',taskId:'t',contextId:'ctx',artifact,lastChunk:true};
 const statusEvent={kind:'status-update',taskId:'t',contextId:'ctx',final:true,status:{state:'completed',message:{kind:'message',role:'agent',parts:[{kind:'text',text:'Done'}]}}};
 for(const events of [[fileEvent,statusEvent],[statusEvent,fileEvent]]) {
  globalThis.fetch=async(url,init)=> {
   if(url.endsWith('/token'))return token(new URLSearchParams(init.body).get('scope'));
   const id=JSON.parse(init.body).id;
   return new Response(events.map(result=>`data: ${JSON.stringify({jsonrpc:'2.0',id,result})}\n\n`).join(''),{headers:{'content-type':'text/event-stream'}});
  };
  const result=await runIpAssets({pool:'maple',method:'tasks/resubscribe',taskId:'t',projectDir:dir});
  assert.equal(result.ok,true);assert.equal(result.files.length,1);assert.equal(result.files[0].artifactId,'message-0');
  assert.equal(await fs.readFile(result.files[0].path,'utf8'),'actual asset bytes');assert.deepEqual(result.messages,['Done']);
 }
});
test('repeated full task snapshots preserve colliding artifact IDs and status text', async () => {
 mock({...task,artifacts:[{...task.artifacts[0],artifactId:'message-0'}],status:{state:'completed',message:{kind:'message',role:'agent',parts:[{kind:'text',text:'Done'}]}}});
 const input={pool:'maple',method:'tasks/get',taskId:'task-a',projectDir:dir};
 const first=await runIpAssets(input);const second=await runIpAssets(input);
 for(const result of [first,second]) {assert.equal(result.ok,true);assert.equal(result.files.length,1);assert.equal(result.files[0].artifactId,'message-0');assert.deepEqual(result.messages,['Done']);}
 assert.equal(first.files[0].path,second.files[0].path);assert.equal(await fs.readFile(second.files[0].path,'utf8'),'actual asset bytes');
});

test('unary send requests early receipt and retrieves completed bytes by public task ID', async () => {
 const calls = mock({kind: 'task', id: task.id, contextId: task.contextId, status: {state: 'working'}});
 const receipt = await runIpAssets({pool: 'maple', method: 'message/send', text: 'asset', projectDir: dir});
 assert.deepEqual(JSON.parse(calls[1].init.body).params.configuration, {blocking: false});
 assert.equal(receipt.state, 'working');
 assert.equal(receipt.contextId, task.contextId);
 assert.equal(receipt.taskId, task.id);
 assert.deepEqual(receipt.files, []);
 const reads = mock(task);
 const result = await runIpAssets({pool: 'maple', method: 'tasks/get', taskId: receipt.taskId, projectDir: dir});
 assert.deepEqual(JSON.parse(reads[1].init.body).params, {id: receipt.taskId});
 assert.equal(await fs.readFile(result.files[0].path, 'utf8'), 'actual asset bytes');
});

test('lost unary receipt retains correlation and avoids task lookup advice or redispatch', async () => {
 let sends = 0;
 globalThis.fetch = async (url, init) => {
  if (url === exchangeUrl) return token(new URLSearchParams(init.body).get('scope'));
  sends++;
  throw new Error('connection lost');
 };
 const result = await runIpAssets({pool: 'maple', method: 'message/send', text: 'asset', messageId: 'original'});
 assert.equal(result.error, 'a2a_interrupted');
 assert.equal(result.messageId, 'original');
 assert.equal(result.taskId, undefined);
 assert.match(result.hint, /operator dispatch lookup/);
 assert.doesNotMatch(result.hint, /tasks\/get/);
 assert.equal(sends, 1);
});

test('duplicate router errors expose only the dispatch outcome and known public ID', async () => {
 const taskId = 'ef663b77-6d58-4a60-b145-6bd3620fe7a1';
 for (const data of [{outcome: 'accepted', taskId}, {outcome: 'unknown'}, {outcome: 'unknown', taskId: 'source-secret'}]) {
  globalThis.fetch = async (url, init) => url === exchangeUrl ? token(new URLSearchParams(init.body).get('scope')) :
   Response.json({jsonrpc: '2.0', id: JSON.parse(init.body).id, error: {code: -32050, message: 'source-secret', data}});
  for (const method of ['message/send', 'message/stream']) {
   const result = await runIpAssets({pool: 'maple', method, text: 'asset', messageId: 'original', contextId: 'different-context'});
   assert.equal(result.error, 'a2a_message_already_submitted');
   assert.equal(result.outcome, data.outcome);
   assert.equal(result.contextId, undefined);
   assert.equal(result.taskId, data.outcome === 'accepted' ? taskId : undefined);
   assert.equal(result.hint.includes('tasks/get'), data.outcome === 'accepted');
   assert.ok(!JSON.stringify(result).includes('source-secret'));
  }
 }
});

for (const [method, outcome] of [['message/send', 'unrecognized'], ['tasks/get', 'accepted']]) {
 test(`duplicate error with ${outcome} outcome on ${method} returns a generic failure`, async () => {
  const errorTaskId = 'ae2c1bde-bd50-4130-ae9e-9130038775fc';
  globalThis.fetch = async (url, init) => url === exchangeUrl ? token(new URLSearchParams(init.body).get('scope')) :
   Response.json({jsonrpc: '2.0', id: JSON.parse(init.body).id, error: {
    code: -32050, message: 'private error text', data: {outcome, taskId: errorTaskId, detail: 'private error data'}
   }});
  const input = method === 'tasks/get' ? {taskId: 'requested-task'} : {text: 'asset'};
  const result = await runIpAssets({pool: 'maple', method, ...input});
  assert.equal(result.ok, false);
  assert.equal(result.error, 'a2a_request_failed');
  assert.equal(result.taskId, input.taskId);
  assert.equal(result.outcome, undefined);
  assert.ok(!JSON.stringify(result).includes(errorTaskId));
  assert.doesNotMatch(JSON.stringify(result), /private error/);
 });
}

// ── Files delivered by URL (A2A v0.3 `file.uri`) ──────────────────────────
const storageOrigin = 'https://storage.example';
const fileUrl = storageOrigin + '/bucket/task/sprite.png?X-Amz-Signature=sig-secret';
const uriTask = (uri = fileUrl, file = {}) => ({...task, artifacts: [{artifactId: 'remote', parts: [{kind: 'file', file: {name: '../sprite.png', mimeType: 'image/png', uri, ...file}}]}]});
const stored = (body, headers = {}) => new Response(body, {headers: {'content-length': String(Buffer.byteLength(body)), ...headers}});
/** Routes the exchange and pool like `mock`; every other URL goes to `storage`. */
function mockStorage(taskResult, storage) {
 const calls = [];
 globalThis.fetch = async (url, init) => {
  assert.equal(init.redirect, 'error');
  if (url === exchangeUrl) return token(new URLSearchParams(init.body).get('scope'));
  if (String(url).startsWith(poolBase)) return Response.json({jsonrpc: '2.0', id: JSON.parse(init.body).id, result: taskResult});
  calls.push({url: String(url), init});
  return storage(String(url), init);
 };
 return calls;
}
async function savedFiles() {
 const root = path.join(dir, '.verse8', 'ip-assets');
 const entries = await fs.readdir(root, {recursive: true, withFileTypes: true}).catch(() => []);
 return entries.filter(entry => entry.isFile() && entry.name !== '.gitignore').map(entry => entry.name);
}
const get = () => runIpAssets({pool: 'maple', method: 'tasks/get', taskId: 'task-a', projectDir: dir});
function assertNoUrl(value) {
 const text = typeof value === 'string' ? value : JSON.stringify(value);
 for (const secret of ['storage.example', 'sig-secret', 'X-Amz', 'bucket/task']) assert.ok(!text.includes(secret), secret);
}

// INV-18: File URLs are fetched only from operator-listed origins
test('a file URL on a listed origin is downloaded and saved byte-for-byte', async () => {
 process.env.VERSE8_IP_ASSET_DOWNLOAD_ORIGINS = ' https://other.example , ' + storageOrigin + '/ ';
 const bytes = Buffer.from([0, 255, 1, 254, 13, 10, 0, 128]);
 const calls = mockStorage(uriTask(), () => stored(bytes));
 const result = await get();
 assert.equal(result.ok, true); assert.equal(calls.length, 1); assert.equal(calls[0].url, fileUrl);
 assert.deepEqual(result.files.map(({artifactId, name, sizeBytes, mimeType}) => ({artifactId, name, sizeBytes, mimeType})),
  [{artifactId: 'remote', name: 'sprite.png', sizeBytes: bytes.length, mimeType: 'image/png'}]);
 assert.deepEqual(Object.keys(result.files[0]).sort(), ['artifactId', 'mimeType', 'name', 'path', 'sizeBytes']);
 assert.deepEqual(await fs.readFile(result.files[0].path), bytes);
 const digest = (await import('node:crypto')).createHash('sha256').update(bytes).digest('hex');
 assert.equal(path.basename(result.files[0].path), `${digest}-sprite.png`);
 assert.ok(result.files[0].path.startsWith(path.join(await fs.realpath(dir), '.verse8/ip-assets')));
 assert.equal((await fs.stat(result.files[0].path)).mode & 0o777, 0o600);
 assert.deepEqual(await savedFiles(), [`${digest}-sprite.png`]);
 assertNoUrl(result);
});

// INV-18: Storage downloads carry no credential and follow no redirect
test('the storage request carries no credential of any kind', async () => {
 process.env.VERSE8_IP_ASSET_DOWNLOAD_ORIGINS = storageOrigin;
 const calls = mockStorage(uriTask(), () => stored('png'));
 assert.equal((await get()).ok, true);
 const {init} = calls[0];
 assert.equal(init.method, 'GET'); assert.equal(init.body, undefined); assert.equal(init.redirect, 'error'); assert.equal(init.credentials, 'omit');
 assert.deepEqual([...new Headers(init.headers).keys()], ['accept-encoding']);
 const wire = JSON.stringify([calls[0].url, init.headers]);
 assert.ok(!wire.includes('source-secret')); assert.ok(!wire.includes('opaque.Token~123'));
});

test('without configured download origins a file URL is rejected as before and nothing is fetched', async () => {
 for (const value of [undefined, '', '  ', ' , ,']) {
  if (value === undefined) delete process.env.VERSE8_IP_ASSET_DOWNLOAD_ORIGINS; else process.env.VERSE8_IP_ASSET_DOWNLOAD_ORIGINS = value;
  const calls = mockStorage(uriTask(), () => stored('png'));
  const result = await get();
  assert.equal(result.ok, false); assert.equal(result.error, 'artifact_invalid'); assert.equal(calls.length, 0);
  assert.equal(result.hint, 'Check the artifact data and local output directory before retrieving the task again.');
  assertNoUrl(result);
 }
 assert.deepEqual(await savedFiles(), []);
});

// INV-18: File URLs are fetched only from operator-listed origins
test('file URLs off the listed origins or not HTTPS are never fetched', async () => {
 process.env.VERSE8_IP_ASSET_DOWNLOAD_ORIGINS = storageOrigin;
 const rejected = ['https://other.example/bucket/key', 'http://storage.example/bucket/key', 'https://storage.example.evil.test/key',
  'https://evil.test/https://storage.example/', 'https://storage.example:8443/key', 'https://user:pw@storage.example/key', 'https://storage.example@evil.test/key',
  'http://127.0.0.1/key', 'http://localhost/key', 'https://169.254.169.254/latest', 'file:///etc/passwd', 'urn:vicoop:attachment:abc', '//storage.example/key', '/bucket/key', '', 'not a url'];
 for (const uri of rejected) {
  const calls = mockStorage(uriTask(uri), () => stored('png'));
  const result = await get();
  assert.equal(result.error, 'artifact_download_not_allowed', uri); assert.equal(calls.length, 0, uri);
  assert.equal(result.taskId, 'task-a'); assert.match(result.hint, /VERSE8_IP_ASSET_DOWNLOAD_ORIGINS/);
  if (uri) assert.ok(!JSON.stringify(result).includes(uri), uri);
 }
 // One refused URL stops the whole result before any allowed file is requested.
 const calls = mockStorage({...task, artifacts: [...uriTask().artifacts, ...uriTask('https://other.example/x').artifacts.map(a => ({...a, artifactId: 'second'}))]}, () => stored('png'));
 assert.equal((await get()).error, 'artifact_download_not_allowed'); assert.equal(calls.length, 0);
 for (const file of [{uri: 7}, {uri: null}, {uri: fileUrl, bytes: 'YQ=='}]) {
  const calls = mockStorage({...task, artifacts: [{artifactId: 'odd', parts: [{kind: 'file', file}]}]}, () => stored('png'));
  assert.equal((await get()).error, 'artifact_invalid', JSON.stringify(file)); assert.equal(calls.length, 0);
 }
 assert.deepEqual(await savedFiles(), []);
});

// INV-18: File URLs are fetched only from operator-listed origins
test('a malformed download origin list allows nothing', async () => {
 for (const value of ['http://storage.example', storageOrigin + '/bucket', storageOrigin + '?x=1', storageOrigin + '#x', 'https://user:pw@storage.example',
  'https://*.example', 'storage.example', storageOrigin + ',not-an-origin', storageOrigin + '//', 'http://localhost', 'http://127.0.0.1:9000']) {
  process.env.VERSE8_IP_ASSET_DOWNLOAD_ORIGINS = value;
  const calls = mockStorage(uriTask(), () => stored('png'));
  const result = await get();
  assert.equal(result.error, 'artifact_download_not_allowed', value); assert.equal(calls.length, 0, value);
 }
 // Inline delivery does not depend on the setting.
 mock(task);
 const inline = await get();
 assert.equal(inline.ok, true); assert.equal(await fs.readFile(inline.files[0].path, 'utf8'), 'actual asset bytes');
});

// INV-18: Storage downloads carry no credential and follow no redirect
test('redirects and storage errors fail with a fixed code, a fresh-link hint and no storage detail', async () => {
 process.env.VERSE8_IP_ASSET_DOWNLOAD_ORIGINS = storageOrigin;
 const responses = [
  () => { throw new TypeError(`redirect mode is set to error: ${fileUrl}`); },
  () => new Response(null, {status: 302, headers: {location: 'https://evil.test/sig-secret', 'content-length': '0'}}),
  () => new Response('<Error><Code>AccessDenied</Code><Message>Request has expired sig-secret storage.example</Message></Error>', {status: 403, headers: {'content-length': '99'}}),
  () => new Response('partial', {status: 206, headers: {'content-length': '7'}}),
  () => new Response(null, {status: 204, headers: {'content-length': '0'}}),
  () => stored('gzipped', {'content-encoding': 'gzip'}),
  () => { throw new Error(`connect ECONNREFUSED storage.example sig-secret`); },
 ];
 for (const [index, storage] of responses.entries()) {
  const calls = mockStorage(uriTask(), storage);
  const result = await get();
  assert.equal(result.ok, false, String(index)); assert.equal(result.error, 'artifact_download_failed', String(index));
  assert.equal(calls.length, 1); assert.equal(result.taskId, 'task-a');
  assert.match(result.hint, /tasks\/get with the returned taskId/); assert.match(result.hint, /Do not resend/);
  assertNoUrl(result); assert.doesNotMatch(JSON.stringify(result), /AccessDenied|evil\.test|ECONNREFUSED/);
 }
 assert.deepEqual(await savedFiles(), []);
});

test('Content-Length is required and must equal the bytes received', async () => {
 process.env.VERSE8_IP_ASSET_DOWNLOAD_ORIGINS = storageOrigin;
 const responses = [
  () => new Response('four'),
  () => new Response('four', {headers: {'content-length': 'four'}}),
  () => new Response('four', {headers: {'content-length': '-4'}}),
  () => new Response('four', {headers: {'content-length': '4.0'}}),
  () => new Response('four', {headers: {'content-length': '5'}}),
  () => new Response('four and more', {headers: {'content-length': '4'}}),
  () => new Response('', {headers: {'content-length': '1'}}),
 ];
 for (const [index, storage] of responses.entries()) {
  mockStorage(uriTask(), storage);
  const result = await get();
  assert.equal(result.error, 'artifact_download_failed', String(index)); assertNoUrl(result);
  assert.deepEqual(await savedFiles(), [], String(index));
 }
 mockStorage(uriTask(), () => new Response('', {headers: {'content-length': '0'}}));
 const empty = await get();
 assert.equal(empty.ok, true); assert.equal(empty.files[0].sizeBytes, 0);
});

test('a URL-delivered file over 64 MiB is refused before its body is read', async () => {
 process.env.VERSE8_IP_ASSET_DOWNLOAD_ORIGINS = storageOrigin;
 let pulled = 0;
 const body = () => new ReadableStream({pull(c) { pulled++; c.enqueue(new Uint8Array(1024)); }});
 mockStorage(uriTask(), () => new Response(body(), {headers: {'content-length': String(64 * 1024 * 1024 + 1)}}));
 const result = await get();
 assert.equal(result.ok, false); assert.equal(result.error, 'artifact_too_large'); assert.match(result.hint, /64 MiB/); assertNoUrl(result);
 // Only the stream's own read-ahead may have run; the client read nothing.
 assert.ok(pulled <= 1); assert.deepEqual(await savedFiles(), []);
 // A body that keeps coming past its declared length is cut off while reading.
 pulled = 0;
 mockStorage(uriTask(), () => new Response(body(), {headers: {'content-length': '4096'}}));
 assert.equal((await get()).error, 'artifact_download_failed'); assert.ok(pulled <= 8); assert.deepEqual(await savedFiles(), []);
});

test('a download that breaks mid-stream leaves no partial file and rolls back earlier files', async () => {
 process.env.VERSE8_IP_ASSET_DOWNLOAD_ORIGINS = storageOrigin;
 const broken = () => { let pull = 0; return new Response(new ReadableStream({pull(c) { if (pull++ === 0) c.enqueue(new Uint8Array(4096)); else c.error(new Error(`socket hang up ${fileUrl}`)); }}), {headers: {'content-length': '8192'}}); };
 const second = storageOrigin + '/bucket/task/second.bin?X-Amz-Signature=sig-secret';
 const mixed = {...task, artifacts: [task.artifacts[0], {artifactId: 'ok', parts: [{kind: 'file', file: {name: 'first.bin', uri: fileUrl}}]},
  {artifactId: 'broken', parts: [{kind: 'file', file: {name: 'second.bin', uri: second}}]}]};
 const calls = mockStorage(mixed, url => url === second ? broken() : stored('first file'));
 const result = await get();
 assert.equal(result.error, 'artifact_download_failed'); assert.equal(calls.length, 2); assert.equal(result.files, undefined); assertNoUrl(result);
 assert.deepEqual(await savedFiles(), []);
 // A fresh link on the next task read succeeds; inline and URL parts land together.
 mockStorage(mixed, url => stored(url === second ? 'second file' : 'first file'));
 const retry = await get();
 assert.equal(retry.ok, true); assert.deepEqual(retry.files.map(file => file.name), ['private.txt', 'first.bin', 'second.bin']);
 assert.equal(await fs.readFile(retry.files[0].path, 'utf8'), 'actual asset bytes'); assert.equal(await fs.readFile(retry.files[2].path, 'utf8'), 'second file');
 assert.equal((await savedFiles()).length, 3);
});

test('a failed link removes no file that an overlapping call already saved, and a repeated URL is fetched once', async () => {
 process.env.VERSE8_IP_ASSET_DOWNLOAD_ORIGINS = storageOrigin;
 const second = storageOrigin + '/bucket/task/second.bin?X-Amz-Signature=sig-secret';
 const part = (name, uri) => ({kind: 'file', file: {name, uri}});
 const both = {...task, artifacts: [{artifactId: 'one', parts: [part('one.bin', fileUrl)]}, {artifactId: 'two', parts: [part('two.bin', second)]}]};
 // Call A reaches its second (expired) link only after call B has saved both files.
 let release; const gate = new Promise(resolve => { release = resolve; });
 let slow = true;
 mockStorage(both, async url => { if (url !== second) return stored('one'); if (slow) { slow = false; await gate; return new Response('expired', {status: 403}); } return stored('two'); });
 const a = get();
 await new Promise(resolve => setTimeout(resolve, 20));
 const b = await get();
 release();
 assert.equal((await a).error, 'artifact_download_failed');
 assert.equal(b.ok, true); assert.equal(b.files.length, 2);
 assert.equal(await fs.readFile(b.files[0].path, 'utf8'), 'one'); assert.equal(await fs.readFile(b.files[1].path, 'utf8'), 'two');
 assert.equal((await savedFiles()).length, 2);
 // The same URL in an artifact and in the status message is one request and one file per name.
 const repeated = {...task, artifacts: [{artifactId: 'one', parts: [part('one.bin', fileUrl)]}],
  status: {state: 'completed', message: {kind: 'message', role: 'agent', parts: [part('one.bin', fileUrl), part('copy.bin', fileUrl)]}}};
 const calls = mockStorage(repeated, () => stored('one'));
 const result = await get();
 assert.equal(result.ok, true); assert.equal(calls.length, 1); assert.deepEqual(result.files.map(file => file.name), ['one.bin', 'one.bin', 'copy.bin']);
 assert.equal(result.files[0].path, result.files[1].path); assert.equal(await fs.readFile(result.files[2].path, 'utf8'), 'one');
 // Two names for one URL are two independent files, as two inline parts with equal bytes are.
 const [one, copy] = [await fs.stat(result.files[0].path), await fs.stat(result.files[2].path)];
 assert.notEqual(one.ino, copy.ino); assert.equal(one.nlink, 1); assert.equal(copy.nlink, 1); assert.equal(copy.mode & 0o777, 0o600);
 assert.deepEqual((await savedFiles()).filter(name => name.startsWith('.download-')), []);
});

test('the download time budget stops a stalled transfer without leaving a file', async () => {
 process.env.VERSE8_IP_ASSET_DOWNLOAD_ORIGINS = storageOrigin;
 const timeout = AbortSignal.timeout; const budgets = []; const controller = new AbortController();
 AbortSignal.timeout = ms => { if (ms !== 300_000) return timeout.call(AbortSignal, ms); budgets.push(ms); return controller.signal; };
 try {
  // The mocked body ignores the signal, as a stalled peer would.
  const calls = mockStorage(uriTask(), () => new Response(new ReadableStream({pull(c) { if (!controller.signal.aborted) { c.enqueue(new Uint8Array(16)); setTimeout(() => controller.abort(), 5); } return new Promise(() => {}); }}), {headers: {'content-length': '1024'}}));
  const result = await get();
  assert.equal(result.error, 'artifact_download_failed'); assert.deepEqual(budgets, [300_000]); assert.equal(calls[0].init.signal, controller.signal);
  assert.deepEqual(await savedFiles(), []);
 } finally { AbortSignal.timeout = timeout; }
});

test('repeated task reads reuse a downloaded file and never overwrite a different one', async () => {
 process.env.VERSE8_IP_ASSET_DOWNLOAD_ORIGINS = storageOrigin;
 mockStorage(uriTask(), () => stored('remote bytes'));
 const first = await get(); const second = await get();
 assert.equal(second.ok, true); assert.equal(first.files[0].path, second.files[0].path); assert.equal((await savedFiles()).length, 1);
 await fs.writeFile(first.files[0].path, 'tampered ...');
 const third = await get();
 assert.equal(third.error, 'artifact_invalid'); assert.equal(await fs.readFile(first.files[0].path, 'utf8'), 'tampered ...');
 assert.equal((await savedFiles()).length, 1);
 // A failed later read does not remove a file an earlier read saved.
 await fs.writeFile(first.files[0].path, 'remote bytes');
 mockStorage(uriTask(), () => new Response('expired', {status: 403}));
 assert.equal((await get()).error, 'artifact_download_failed'); assert.equal(await fs.readFile(first.files[0].path, 'utf8'), 'remote bytes');
});

test('a multi-MiB URL file is streamed to disk in chunks and matches the source', async () => {
 process.env.VERSE8_IP_ASSET_DOWNLOAD_ORIGINS = storageOrigin;
 const bytes = Buffer.alloc(9 * 1024 * 1024); for (let i = 0; i < bytes.length; i += 4099) bytes[i] = i % 251;
 mockStorage(uriTask(), () => { let offset = 0; return new Response(new ReadableStream({pull(c) { if (offset >= bytes.length) return c.close(); c.enqueue(bytes.subarray(offset, offset += 65_521)); }}), {headers: {'content-length': String(bytes.length)}}); });
 const result = await get();
 assert.equal(result.ok, true); assert.equal(result.files[0].sizeBytes, bytes.length); assert.ok((await fs.readFile(result.files[0].path)).equals(bytes));
});

test('file URLs of incomplete streamed artifacts are not downloaded', async () => {
 process.env.VERSE8_IP_ASSET_DOWNLOAD_ORIGINS = storageOrigin;
 const calls = [];
 globalThis.fetch = async (url, init) => {
  if (url === exchangeUrl) return token(new URLSearchParams(init.body).get('scope'));
  if (!String(url).startsWith(poolBase)) { calls.push(url); return stored('png'); }
  return new Response(`data: ${JSON.stringify({jsonrpc: '2.0', id: JSON.parse(init.body).id, result: {kind: 'artifact-update', taskId: 'task-a', contextId: 'ctx', artifact: uriTask().artifacts[0], lastChunk: false}})}\n\n`, {headers: {'content-type': 'text/event-stream'}});
 };
 const result = await runIpAssets({pool: 'maple', method: 'tasks/resubscribe', taskId: 'task-a', projectDir: dir});
 assert.equal(result.ok, true); assert.deepEqual(result.files, []); assert.deepEqual(result.incompleteArtifacts, ['remote']);
 assert.equal(calls.length, 0); assert.deepEqual(await savedFiles(), []); assertNoUrl(result);
});

test('the file URL reaches neither the MCP result nor the audit log, on success or failure', async () => {
 process.env.VERSE8_IP_ASSET_DOWNLOAD_ORIGINS = storageOrigin;
 const {createServer} = await import('../../dist/server.js');
 const before = process.env.VERSE8_AUDIT_LOG_PATH;
 const log = path.join(dir, 'audit.log'); process.env.VERSE8_AUDIT_LOG_PATH = log;
 const errors = []; const consoleError = console.error; console.error = (...args) => { errors.push(args.join(' ')); };
 try {
  const call = () => createServer()._requestHandlers.get('tools/call')({method: 'tools/call', params: {name: 'verse8_ip_assets', arguments: {pool: 'maple', method: 'tasks/get', taskId: 'task-a', projectDir: dir}}}, {});
  mockStorage(uriTask(), () => stored('remote bytes'));
  const saved = await call();
  assert.equal(saved.isError, false); assert.equal(await fs.readFile(JSON.parse(saved.content[0].text).files[0].path, 'utf8'), 'remote bytes');
  mockStorage(uriTask(), () => new Response('Request has expired sig-secret', {status: 403}));
  const failed = await call();
  assert.equal(failed.isError, true); assert.equal(JSON.parse(failed.content[0].text).error, 'artifact_download_failed');
  mockStorage(uriTask('https://other.example/key?X-Amz-Signature=sig-secret'), () => stored('x'));
  const refused = await call();
  assert.equal(JSON.parse(refused.content[0].text).error, 'artifact_download_not_allowed');
  for (const text of [JSON.stringify([saved, failed, refused]), await fs.readFile(log, 'utf8'), errors.join('\n')]) { assertNoUrl(text); assert.ok(!text.includes('other.example')); }
 } finally { console.error = consoleError; if (before === undefined) delete process.env.VERSE8_AUDIT_LOG_PATH; else process.env.VERSE8_AUDIT_LOG_PATH = before; }
});

test('placing a download never removes or replaces a file it did not create', async () => {
 const digest = text => createHash('sha256').update(text).digest('hex');
 const target = path.join(dir, 'target.bin'); const temp = path.join(dir, '.download-x.tmp');
 for (const copy of [false, true]) {
  // The temp file vanished: the identical file already saved stays.
  await fs.writeFile(target, 'saved');
  await assert.rejects(placeDownloaded({temp, digest: digest('other'), size: 5}, target, copy), /artifact_invalid/);
  assert.equal(await fs.readFile(target, 'utf8'), 'saved');
  assert.equal(await placeDownloaded({temp, digest: digest('saved'), size: 5}, target, copy), false);
  await fs.rm(target);
  await assert.rejects(placeDownloaded({temp, digest: digest('saved'), size: 5}, target, copy), {code: 'ENOENT'});
  await assert.rejects(fs.lstat(target), {code: 'ENOENT'});
  await fs.writeFile(temp, 'saved');
  assert.equal(await placeDownloaded({temp, digest: digest('saved'), size: 5}, target, copy), true);
  assert.equal(await fs.readFile(target, 'utf8'), 'saved'); assert.equal((await fs.stat(target)).nlink, copy ? 1 : 2);
  await fs.rm(target); await fs.rm(temp);
 }
});
