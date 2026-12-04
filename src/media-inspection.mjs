import {createHash} from 'node:crypto';
const deny=code=>{throw Error(code);};
const MAX=1048576;
const exact=(v,keys)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
function bytes(input){
 if(!exact(input,['format','base64'])||!['bmp24','wav16'].includes(input.format)||typeof input.base64!=='string'||input.base64.length>Math.ceil(MAX/3)*4||!/^[A-Za-z0-9+/]+={0,2}$/.test(input.base64))deny('INVALID_MEDIA');
 const b=Buffer.from(input.base64,'base64');
 if(!b.length||b.length>MAX||b.toString('base64')!==input.base64)deny('INVALID_MEDIA');
 return b;
}
// Deliberately narrow canonical uncompressed BMP subset. No codecs or file access.
function bitmap(b){
 if(b.length<54||b.toString('ascii',0,2)!=='BM'||b.readUInt32LE(2)!==b.length||b.readUInt32LE(6)!==0||b.readUInt32LE(10)!==54||b.readUInt32LE(14)!==40||b.readUInt16LE(26)!==1||b.readUInt16LE(28)!==24||b.readUInt32LE(30)!==0||b.readUInt32LE(46)!==0||b.readUInt32LE(50)!==0)deny('UNSUPPORTED_BMP');
 const width=b.readInt32LE(18),signedHeight=b.readInt32LE(22),height=Math.abs(signedHeight);
 if(width<1||width>512||height<1||height>512)deny('MEDIA_DIMENSIONS');
 const stride=Math.ceil(width*3/4)*4,size=stride*height;
 if(b.length!==54+size||![0,size].includes(b.readUInt32LE(34)))deny('INVALID_BMP_SIZE');
 let red=0,green=0,blue=0,dark=0,bright=0;
 for(let y=0;y<height;y++)for(let x=0;x<width;x++){
  const i=54+y*stride+x*3,bl=b[i],g=b[i+1],r=b[i+2];
  red+=r;green+=g;blue+=bl;const l=299*r+587*g+114*bl;
  if(l<64000)dark++;if(l>=192000)bright++;
 }
 const n=width*height;
 return {kind:'image',width,height,pixels:n,meanRgb:[red,green,blue].map(v=>Math.round(v/n)),darkPixels:dark,brightPixels:bright,semanticUnderstanding:false};
}
// Canonical 44-byte PCM WAV header only; reject compressed and extra chunks.
function waveform(b){
 if(b.length<44||b.toString('ascii',0,4)!=='RIFF'||b.readUInt32LE(4)!==b.length-8||b.toString('ascii',8,16)!=='WAVEfmt '||b.readUInt32LE(16)!==16||b.readUInt16LE(20)!==1||b.readUInt16LE(34)!==16||b.toString('ascii',36,40)!=='data')deny('UNSUPPORTED_WAV');
 const channels=b.readUInt16LE(22),rate=b.readUInt32LE(24),align=b.readUInt16LE(32),size=b.readUInt32LE(40);
 if(![1,2].includes(channels)||rate<8000||rate>48000||align!==channels*2||b.readUInt32LE(28)!==rate*align||size!==b.length-44||!size||size%align)deny('INVALID_WAV_SIZE');
 const frames=size/align;if(frames>rate*10)deny('MEDIA_DURATION');
 const stats=Array.from({length:channels},()=>({peak:0,sumSquares:0,zeroSamples:0,clippedSamples:0}));
 for(let f=0;f<frames;f++)for(let ch=0;ch<channels;ch++){
  const v=b.readInt16LE(44+f*align+ch*2),s=stats[ch];s.peak=Math.max(s.peak,Math.abs(v));s.sumSquares+=v*v;if(v===0)s.zeroSamples++;if(v===32767||v===-32768)s.clippedSamples++;
 }
 return {kind:'audio',channels,sampleRate:rate,frames,durationMs:Math.round(frames*1000/rate),channelStats:stats.map(({sumSquares,...s})=>({...s,rms:Math.round(Math.sqrt(sumSquares/frames))})),speechRecognized:false};
}
export function inspectMedia(input){
 const b=bytes(input),metrics=input.format==='bmp24'?bitmap(b):waveform(b);
 return {schema:'eternyx-media-inspection-v1',format:input.format,byteLength:b.length,contentHash:createHash('sha256').update(b).digest('hex'),metrics,networkUsed:false,externalActions:false};
}
