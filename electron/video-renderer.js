/* global orbit, VideoDecoder, EncodedVideoChunk, AudioDecoder, EncodedAudioChunk */
// Decode directly into Orbit's existing canvas; never buffer a movie-sized queue.
class OrbitVideo {
 constructor(canvas, callbacks, codec) {
  this.selectedCodec=codec;this.visible=false;
  this.canvas=canvas;this.ctx=canvas.getContext('2d',{alpha:false,desynchronized:true});this.callbacks=callbacks;
  this.pending=new Map();
  this.unsubscribe=orbit.onVideoPacket((meta,data)=>this.packet(meta,data));
  this.unstatus=orbit.onVideoStatus(status=>{this.network=status;});
 }
 startAudio(){
  this.audioContext=new AudioContext({sampleRate:48000,latencyHint:'interactive'});
  this.audioContext.resume().catch(()=>{});
  this.audioDecoder=new AudioDecoder({output:frame=>this.playAudio(frame),error:error=>this.callbacks.error(error.message)});
  this.audioDecoder.configure({codec:'opus',sampleRate:48000,numberOfChannels:2});
 }
 codec(bytes){
  // Moonlight supplies Annex B including SPS/PPS with every IDR.
  for(let i=0;i<bytes.length-7;i++){
   let start=-1;
   if(bytes[i]===0&&bytes[i+1]===0&&bytes[i+2]===1)start=i+3;
   else if(bytes[i]===0&&bytes[i+1]===0&&bytes[i+2]===0&&bytes[i+3]===1)start=i+4;
   if(start>=0&&(bytes[start]&31)===7)return 'avc1.'+[bytes[start+1],bytes[start+2],bytes[start+3]].map(n=>n.toString(16).padStart(2,'0')).join('');
  }
  throw new Error('The video keyframe is missing its H.264 configuration.');
 }
 packet(meta,data){
  if(this.closed)return;
  if(!this.visible){if(meta.kind===1)orbit.ackVideo(meta.id);return;}
  if(meta.kind===2){
   if(!this.audioDecoder)this.startAudio();
   if(this.audioDecoder.state==='configured'&&this.audioDecoder.decodeQueueSize<15)this.audioDecoder.decode(new EncodedAudioChunk({type:'key',timestamp:meta.timestamp,data}));
   return;
  }
  if(meta.kind!==1)return;
  if(!this.decoder&&!meta.key){orbit.ackVideo(meta.id);return;}
  // The transport already limits unacknowledged video to eight frames. Resetting
  // a healthy decoder during a short burst loses references and stalls until IDR.
  this.pending.set(meta.timestamp,{id:meta.id,hostLatency:meta.hostLatency,arrived:performance.now()});
  try {
   if(!this.decoder){
    const codec=this.selectedCodec==='hevc'?'hev1.1.6.L153.B0':this.codec(data);
    this.decoder=new VideoDecoder({output:frame=>this.draw(frame),error:error=>this.recover(error)});
    this.decoder.configure({codec,hardwareAcceleration:'prefer-hardware',optimizeForLatency:true});
   }
   this.decoder.decode(new EncodedVideoChunk({type:meta.key?'key':'delta',timestamp:meta.timestamp,data}));
  }catch(error){this.recover(error);}
 }
 draw(frame){
  const meta=this.pending.get(frame.timestamp);this.pending.delete(frame.timestamp);
  try{
   if(this.closed||!this.visible||!meta)return;
   if(this.canvas.width!==frame.displayWidth||this.canvas.height!==frame.displayHeight){this.canvas.width=frame.displayWidth;this.canvas.height=frame.displayHeight;}
   this.ctx.drawImage(frame,0,0);this.rendered++;this.hasFrame=true;
   this.decodeTime=performance.now()-meta.arrived;this.hostLatency=meta.hostLatency;
   this.callbacks.frame();
  }finally{frame.close();if(meta)orbit.ackVideo(meta.id);}
 }
 resetDecoder(){
  for(const meta of this.pending.values())orbit.ackVideo(meta.id);this.pending.clear();
  if(this.decoder&&this.decoder.state!=='closed')this.decoder.close();this.decoder=null;
 }
 recover(error){
  this.resetDecoder();
  orbit.requestVideoKeyframe();
  this.callbacks.error(error.message||'Video decoding failed');
 }
 playAudio(frame){
  try{
   if(this.closed||!this.visible||this.audioContext.state!=='running')return;
   const now=this.audioContext.currentTime;
   if(!this.audioAt||this.audioAt<now||this.audioAt>now+.15)this.audioAt=now+.025;
   const buffer=this.audioContext.createBuffer(frame.numberOfChannels,frame.numberOfFrames,frame.sampleRate);
   for(let channel=0;channel<frame.numberOfChannels;channel++)frame.copyTo(buffer.getChannelData(channel),{planeIndex:channel,format:'f32-planar'});
   const source=this.audioContext.createBufferSource();source.buffer=buffer;source.connect(this.audioContext.destination);source.start(this.audioAt);this.audioAt+=buffer.duration;
  }finally{frame.close();}
 }
 stats(){
  const now=performance.now(),seconds=(now-this.started)/1000;
  const stats={renderedFps:Math.round(this.rendered/seconds),networkMs:this.network?.rtt,jitterMs:this.network?.variance,decodeMs:Math.round((this.decodeTime||0)*10)/10,hostMs:this.hostLatency};
  this.callbacks.stats(stats);this.started=now;this.rendered=0;
 }
 setVisible(visible){
  if(this.visible===visible)return;
  this.visible=visible;
  if(!visible){
   clearInterval(this.timer);
   this.resetDecoder();
   this.audioContext?.suspend().catch(()=>{});
  }else{
   // SpaceSession requests the first keyframe after the monitor switch settles.
   this.started=performance.now();this.rendered=0;
   this.timer=setInterval(()=>this.stats(),2000);
   this.audioAt=0;this.audioContext?.resume().catch(()=>{});
  }
 }
 close(){
  this.closed=true;clearInterval(this.timer);this.unsubscribe();this.unstatus();
  this.resetDecoder();
  if(this.audioDecoder&&this.audioDecoder.state!=='closed')this.audioDecoder.close();
  this.audioContext?.close();
 }
}
window.OrbitVideo=OrbitVideo;
