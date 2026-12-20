const fs=require('fs'),path=require('path');
const dir='evidence/lean/tmp-map/assets';
function norm(s){return s.replace(/^(\.\.\/)+/,'');}
function decodeVLQ(str){const chars='ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';const out=[];let i=0;while(i<str.length){let result=0,shift=0,cont,digit;do{digit=chars.indexOf(str[i++]);cont=digit&32;result+=(digit&31)<<shift;shift+=5;}while(cont);const neg=result&1;result>>=1;out.push(neg?-result:result);}return out;}
function attribute(f){
  const code=fs.readFileSync(path.join(dir,f),'utf8'); const lines=code.split('\n');
  const map=JSON.parse(fs.readFileSync(path.join(dir,f+'.map'),'utf8')); const sources=map.sources.map(norm);
  const bytes=new Map(); const mappings=map.mappings.split(';'); let src=0;
  for(let li=0; li<lines.length&&li<mappings.length; li++){
    const segs=mappings[li].split(',').filter(Boolean).map(decodeVLQ); let genCol=0; const line=lines[li];
    for(let k=0;k<segs.length;k++){ const seg=segs[k]; genCol+=seg[0]; if(seg.length>=4) src+=seg[1];
      const nextCol=(k+1<segs.length)?genCol+segs[k+1][0]:line.length; if(seg.length<4)continue; let end=Math.min(nextCol,line.length); if(genCol>=line.length||end<=genCol)continue;
      const b=Buffer.byteLength(line.slice(genCol,end),'utf8'); const s=sources[src]||'?'; bytes.set(s,(bytes.get(s)||0)+b); }
  }
  return bytes;
}
const files=fs.readdirSync(dir).filter(f=>f.endsWith('.js'));
const all=new Map(); for(const f of files) all.set(f,attribute(f));
let found=false;
for(let i=0;i<files.length;i++) for(let j=i+1;j<files.length;j++){
  const a=all.get(files[i]), b=all.get(files[j]); let sharedN=0,bytesA=0,bytesB=0,list=[];
  for(const [s,v] of a){ if(b.has(s)){ sharedN++; bytesA+=v; bytesB+=b.get(s); list.push([s,v,b.get(s)]); } }
  if(sharedN>0){ found=true; console.log(`${files[i]} <-> ${files[j]}: shared sources=${sharedN} bytesA=${bytesA} bytesB=${bytesB}`);
    list.sort((x,y)=>y[1]-x[1]); console.log('  top:',list.slice(0,8).map(([s,a,b])=>s.split('node_modules/')[1]?.split('/').slice(-2).join('/')+`(${a}/${b})`).join(', ')); }
}
if(!found) console.log('no source module appears in more than one JS chunk');
// gzip of duplicated worker subset estimate: gzip of worker file vs whole
const zlib=require('zlib');
const wfile=files.find(f=>f.startsWith('editor.worker'));
const wb=fs.readFileSync(path.join(dir,wfile));
console.log('worker file raw',wb.length,'gz',zlib.gzipSync(wb,{level:9}).length);
