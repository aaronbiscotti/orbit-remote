// GPL-3.0-only. Sunshine HTTPS session control + Moonlight native transport.
const fs = require('fs');
const https = require('https');
const crypto = require('crypto');
const childProcess = require('node:child_process');
const { EventEmitter } = require('events');
const { chooseRoute, checkVideoRoute, failureMessage } = require('./video-route');
function xml(text, tag) {
 const value = text.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`))?.[1] || '';
 return value.replace(/&amp;/g,'&').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"');
}
function request(host, port, identity, serverCertificate, endpoint, { params, onPeer, connectTimeout } = {}) {
 return new Promise((resolve,reject) => {
  const expected = new crypto.X509Certificate(serverCertificate).fingerprint256;
  const query = new URLSearchParams({uniqueid:identity.uniqueid,uuid:crypto.randomUUID().replaceAll('-',''),...params});
  const req = https.request({host,port,method:'GET',path:`/${endpoint}?${query}`,cert:identity.certificate,key:identity.key,rejectUnauthorized:false,agent:false,timeout:7000},res=>{
   let body='';res.on('error',reject);res.setEncoding('utf8');res.on('data',c=>{body+=c;if(body.length>2e6)req.destroy(new Error('Oversized Sunshine response'));});
   res.on('end',()=>{const status=body.match(/status_code="(\d+)"/)?.[1];if(res.statusCode!==200||(status&&status!=='200'))reject(new Error(`Sunshine ${endpoint} failed (${status||res.statusCode})`));else resolve(body);});
  });
  req.once('socket', socket => {
   if (connectTimeout && socket.connecting) {
    // Reuse the HTTPS connection for reachability. Slow TLS or response data
    // after TCP connects must not cause a switch to the fallback address.
    const timer = setTimeout(() => req.destroy(new Error('Home address did not answer')), connectTimeout);
    const clear = () => clearTimeout(timer);
    socket.once('connect', clear);
    socket.once('close', clear);
   }
   socket.once('secureConnect', () => {
    if (req.destroyed) return;
    if (socket.getPeerCertificate().fingerprint256 !== expected) {
     req.destroy(new Error('Video host certificate changed. Pair this PC again.'));
     return;
    }
    onPeer?.(socket.remoteAddress);
    req.end();
   });
  });
  // The timeout option above also counts time spent connecting; req.setTimeout only starts once connected.
  req.on('timeout',()=>req.destroy(new Error('Video host connection timed out')));req.on('error',reject);
 });
}
class VideoSession extends EventEmitter {
 constructor({helper,identityPath,profile,send=request,check=checkVideoRoute}) {
  super();this.check=check;this.helper=helper;this.identityPath=identityPath;this.profile=profile;this.send=send;this.pending=new Set();this.closed=false;this.waitingKey=false;
  this.header=Buffer.alloc(32);this.headerBytes=0;this.partial=null;
 }
 async prepare(){
  if(!fs.existsSync(this.helper))throw new Error('Orbit video engine is missing. Reinstall Orbit.');
  const identity=JSON.parse(fs.readFileSync(this.identityPath,'utf8'));
  const route=await chooseRoute({
   profile:this.profile,identity,helper:this.helper,
   send:this.send,check:this.check,closed:()=>this.closed
  });
  if(route&&!this.closed)this.prepared={...route,identity};
 }
 async start(){
  if(!this.prepared)await this.prepare();
  if(this.closed)return;
  const {address:host,info,httpsPort,identity,alternate}=this.prepared;
  this.prepared=null;
  const p=this.profile;
  const key=crypto.randomBytes(16),iv=Buffer.alloc(16);crypto.randomBytes(4).copy(iv);
  const {width,height,fps,bitrate}=p;
  const active=Number(xml(info,'currentgame'));
  const params={appid:String(p.appId),mode:`${width}x${height}x${fps}`,additionalStates:'1',sops:'0',rikey:key.toString('hex'),rikeyid:String(iv.readInt32BE()),localAudioPlayMode:'1',surroundAudioInfo:'196610',remoteControllersBitmap:'0',gcmap:'0',gcpersist:'0',corever:'1'};
  const response=await this.send(host,httpsPort,identity,p.serverCertificate,active?'resume':'launch',{params});
  const url=xml(response,'sessionUrl0');if(!url)throw new Error('Sunshine did not return a video session.');
  if(this.closed)return;
  const lines=[host,xml(info,'appversion'),xml(info,'GfeVersion'),url,key.toString('hex'),iv.toString('hex'),`${width} ${height} ${fps} ${bitrate} ${Number(xml(info,'ServerCodecModeSupport'))||1} ${p.codec==='hevc'?256:1}`];
  if(lines.some(x=>/[\r\n]/.test(x)))throw new Error('Invalid video session response');
  const child=this.child=childProcess.spawn(this.helper,[],{stdio:['pipe','pipe','pipe']});
  this.exited = new Promise(resolve => child.once('close', resolve));
  child.on('error',err=>this.emit('failure',err.message));
  child.on('exit',code=>{clearInterval(this.timer);if(!this.closed)this.emit('failure',`Video engine stopped (${code}). Reconnect to try again.`);});
  child.stdin.on('error',()=>{});
  child.stdout.on('data',chunk=>{if(!this.closed)this.consume(chunk);});
  let stderr='';child.stderr.setEncoding('utf8');child.stderr.on('data',chunk=>{
   stderr+=chunk;let n;while((n=stderr.indexOf('\n'))>=0){const line=stderr.slice(0,n);stderr=stderr.slice(n+1);if(line.startsWith('{')){try{const msg=JSON.parse(line);this.emit('status',msg);if(msg.type==='terminated'||msg.type==='error'){this.emit('failure',failureMessage(msg));this.stop();}}catch{}}}
   if(stderr.length>8192)stderr='';
  });
  child.stdin.write(lines.join('\n')+'\n');
  this.timer=setInterval(()=>this.command('T'),1000);
  return {width,height,fps,bitrate,alternate,codec:p.codec==='hevc'?'HEVC':'H.264'};
 }
 consume(chunk){
  const b=this.header;
  let offset=0;
  while(offset<chunk.length&&!this.closed){
   if(this.headerBytes<b.length){
    const count=chunk.copy(b,this.headerBytes,offset);
    this.headerBytes+=count;offset+=count;
    if(this.headerBytes<b.length)return;
   }
   const length=b.readUInt32LE(4);
   if(length>16*1024*1024){this.emit('failure','Invalid video frame size');this.stop();return;}
   if(length&&offset===chunk.length)return;

   // Forward contiguous payloads directly. For split frames, copy each byte
   // into its final position once, even when the pipe returns tiny chunks.
   let data;
   if(!this.partial&&offset+length<=chunk.length){
    data=chunk.subarray(offset,offset+length);offset+=length;
   }else{
    const part=this.partial??={data:Buffer.allocUnsafeSlow(length),used:0};
    const count=chunk.copy(part.data,part.used,offset);
    part.used+=count;offset+=count;
    if(part.used<length)return;
    data=part.data;this.partial=null;
   }
   this.headerBytes=0;
   const kind=b.readUInt32LE(0),id=b.readUInt32LE(8),key=Boolean(b.readUInt32LE(12));
   const meta={kind,id,key,timestamp:Number(b.readBigUInt64LE(16)),hostLatency:b.readUInt32LE(24)/10};
   if(kind===1){
    if(this.pending.size>=8){this.waitingKey=true;this.requestKey();continue;}
    if(this.waitingKey&&!key){this.requestKey();continue;}
    this.waitingKey=false;this.pending.add(id);
   }
   this.emit('packet',meta,data);
  }
 }
 requestKey(){if(!this.lastKeyRequest||Date.now()-this.lastKeyRequest>200){this.command('I');this.lastKeyRequest=Date.now();}}
 ack(id){this.pending.delete(id);if(this.waitingKey)this.requestKey();}
 discardPending(){this.pending.clear();this.waitingKey=false;}
 selectMonitor(output){
  // Sunshine consumes Ctrl+Alt+Shift+Fn to switch its capture output.
  for(const line of ['K 16 1 1','K 17 1 3','K 18 1 7',`K ${112+output} 1 7`,`K ${112+output} 0 7`,'K 18 0 3','K 17 0 1','K 16 0 0'])this.command(line);
 }
 command(line){if(this.child&&!this.closed&&this.child.stdin.writable)this.child.stdin.write(line+'\n');}
 input(p){
  const n=(v,min,max)=>Math.round(Math.max(min,Math.min(max,Number(v)||0)));
  if(p.type==='mouse'){
   // A captured mouse sends button changes without an absolute position.
   if((p.action==='move'||p.action==='down'||p.action==='up') && Number.isFinite(p.x) && Number.isFinite(p.y))this.command(`M ${n(p.x*32766,0,32766)} ${n(p.y*32766,0,32766)} 32767 32767`);
   if(p.action==='down'||p.action==='up'||p.action==='release')this.command(`B ${p.action==='down'?1:0} ${{left:1,middle:2,right:3}[p.button]||1}`);
   if(p.action==='wheel')this.command(`W ${n(p.deltaY,-32768,32767)} ${n(p.deltaX,-32768,32767)}`);
   if(p.action==='relative')this.command(`R ${n(p.dx,-32768,32767)} ${n(p.dy,-32768,32767)}`);
  }else if(p.type==='key')this.command(`K ${n(p.vk,0,255)} ${p.action==='down'?1:0} ${n(p.modifiers,0,7)}`);
 }
 async stop(){
  this.closed=true;this.prepared=null;this.partial=null;clearInterval(this.timer);this.pending.clear();
  const child=this.child;
  if(!child)return this.exited;
  this.child=null;
  if(child.stdin.writable)child.stdin.end('Q\n');
  const timer=setTimeout(()=>child.kill('SIGKILL'),2000);
  try{await this.exited;}finally{clearTimeout(timer);}
 }
}
module.exports={VideoSession,xml};
