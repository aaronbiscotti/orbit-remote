const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {VideoSession,xml}=require('../electron/video-session');
function make(){const v=new VideoSession({helper:'unused',identityPath:'unused',profile:{monitorMap:{0:1,1:0}}});v.commands=[];v.command=line=>v.commands.push(line);return v;}
function packet(id,key=false){const b=Buffer.alloc(36);b.writeUInt32LE(1);b.writeUInt32LE(4,4);b.writeUInt32LE(id,8);b.writeUInt32LE(key?1:0,12);b.writeBigUInt64LE(BigInt(id*8333),16);b.writeUInt32LE(25,24);b.set([0,0,1,65],32);return b;}
test('framing survives arbitrary pipe chunk boundaries and concatenated frames',()=>{const v=make(),out=[];v.on('packet',(meta,data)=>out.push({meta,data:Buffer.from(data)}));const buf=Buffer.concat([packet(1,true),packet(2)]);for(let i=0;i<buf.length;i+=7)v.consume(buf.subarray(i,i+7));assert.equal(out.length,2);assert.equal(out[1].meta.timestamp,16666);assert.equal(out[0].meta.hostLatency,2.5);assert.deepEqual([...out[1].data],[0,0,1,65]);});
test('backpressure requests one keyframe and never decodes dependent frames after a drop',()=>{const v=make(),ids=[];v.on('packet',m=>ids.push(m.id));for(let i=1;i<=11;i++)v.consume(packet(i,i===1));assert.deepEqual(ids,[1,2,3,4,5,6,7,8]);assert.deepEqual(v.commands,['I']);[1,2,3,4,5,6,7,8].forEach(id=>v.ack(id));v.consume(packet(12));v.consume(packet(13,true));assert.deepEqual(ids,[1,2,3,4,5,6,7,8,13]);});
test('malformed huge payload is rejected before unbounded accumulation',()=>{const v=make();let failed=false;v.on('failure',()=>failed=true);const b=packet(1);b.writeUInt32LE(0xffffffff,4);v.consume(b);assert.ok(failed);assert.ok(v.closed);});
test('input is numeric, clamped, and monitor switching releases all modifiers',()=>{const v=make();v.input({type:'mouse',action:'move',x:2,y:-1});assert.equal(v.commands[0],'M 32766 0 32767 32767');v.input({type:'key',vk:'13\nQ',action:'down',modifiers:100});assert.equal(v.commands[1],'K 0 1 7');v.selectMonitor(0);assert.deepEqual(v.commands.slice(-4),['K 113 0 7','K 18 0 3','K 17 0 1','K 16 0 0']);assert.throws(()=>v.selectMonitor(100));});
test('XML extraction handles escaped session URLs without expanding external entities',()=>{assert.equal(xml('<sessionUrl0>rtspenc://host:49010?a=1&amp;b=2</sessionUrl0>','sessionUrl0'),'rtspenc://host:49010?a=1&b=2');assert.equal(xml('<other>anything</other>','sessionUrl0'),'');});
test('away from home the session skips the silent home address and asks the fallback',async()=>{
 const identityPath=path.join(os.tmpdir(),`orbit-video-identity-${process.pid}.json`);fs.writeFileSync(identityPath,'{}');
 const asked=[],probed=[];const send=async host=>{asked.push(host);throw new Error('stop');};
 const session=answers=>new VideoSession({helper:process.execPath,identityPath,profile:{host:'home',fallbackHost:'away',port:1005},probe:async(host,port)=>{probed.push(`${host}:${port}`);return answers;},send});
 try{await assert.rejects(session(false).start(),/stop/);await assert.rejects(session(true).start(),/stop/);}finally{fs.rmSync(identityPath);}
 assert.deepEqual(probed,['home:1000','home:1000']);assert.deepEqual(asked,['away','home','away']);
});
