const fs=require('fs'),path=require('path');
const dir=process.argv[2];
function decodeVLQ(str){
  const chars='ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const out=[]; let i=0;
  while(i<str.length){
    let result=0,shift=0,cont,digit;
    do{ digit=chars.indexOf(str[i++]); cont=digit&32; result+=(digit&31)<<shift; shift+=5; }while(cont);
    const neg=result&1; result>>=1; out.push(neg?-result:result);
  }
  return out;
}
const chunkArg=process.argv[3];
const jsFiles=fs.readdirSync(dir).filter(f=>f.endsWith('.js')&&(!chunkArg||f.startsWith(chunkArg)));
const out={};
for(const f of jsFiles){
  const mapPath=path.join(dir,f+'.map'); if(!fs.existsSync(mapPath)) continue;
  const code=fs.readFileSync(path.join(dir,f),'utf8');
  const lines=code.split('\n');
  const map=JSON.parse(fs.readFileSync(mapPath,'utf8'));
  const sources=map.sources;
  const bytesBySrc=new Map();
  let src=0;
  const mappings=map.mappings.split(';');
  for(let li=0; li<lines.length && li<mappings.length; li++){
    const segs=mappings[li].split(',').filter(Boolean).map(decodeVLQ);
    let genCol=0; const line=lines[li];
    for(let k=0;k<segs.length;k++){
      const seg=segs[k];
      genCol+=seg[0];
      if(seg.length>=4){ src+=seg[1]; }
      const nextCol = (k+1<segs.length) ? (genCol + segs[k+1][0]) : line.length;
      if(seg.length<4) continue;
      let end=nextCol; if(end>line.length) end=line.length; if(genCol>line.length) continue;
      if(end<=genCol) continue;
      const b=Buffer.byteLength(line.slice(genCol,end),'utf8');
      const s=sources[src]||'<unknown>';
      bytesBySrc.set(s,(bytesBySrc.get(s)||0)+b);
    }
  }
  const total=[...bytesBySrc.values()].reduce((a,b)=>a+b,0);
  const entries=[...bytesBySrc.entries()].sort((a,b)=>b[1]-a[1]);
  console.log(`\n=== ${f} mappedBytes=${total} fileBytes=${Buffer.byteLength(code)}`);
  const pkg=new Map();
  for(const [s,b] of entries){
    let key;
    if(s.includes('node_modules')){
      const rest=s.split('node_modules/').pop();
      const segs=rest.split('/');
      key = rest.startsWith('@') ? segs[0]+'/'+segs[1] : segs[0];
    } else if (s.startsWith('src/') || s.includes('/src/')) key='src/'+(s.split('/src/')[1]||s).split('/').slice(0,2).join('/');
    else key=s;
    pkg.set(key,(pkg.get(key)||0)+b);
  }
  for(const [k,b] of [...pkg.entries()].sort((a,b)=>b[1]-a[1]).slice(0,25)) console.log(`  ${String(b).padStart(9)} ${(100*b/total).toFixed(1)}%  ${k}`);
  out[f]={total,fileBytes:Buffer.byteLength(code),bySource:entries.slice(0,100),byPkg:[...pkg.entries()].sort((a,b)=>b[1]-a[1])};
}
fs.writeFileSync(path.join('evidence','lean',`maps-${chunkArg||'all'}.json`),JSON.stringify(out,null,1));
