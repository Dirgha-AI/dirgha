const fs=require('fs'),path=require('path');
const dir='evidence/lean/tmp-map/assets';
const files=fs.readdirSync(dir).filter(f=>f.endsWith('.js.map'));
const mods=new Map();
for(const f of files){
  const map=JSON.parse(fs.readFileSync(path.join(dir,f),'utf8'));
  const seen=new Set();
  for(const s of map.sources){
    const clean=s.replace(/^(\.\.\/)+/,'');
    if(seen.has(clean)) continue; seen.add(clean);
    if(!mods.has(clean)) mods.set(clean,[]);
    mods.get(clean).push(f.replace(/\.js\.map$/,''));
  }
}
const byPkg=new Map();
const dup=[];
for(const [m,chunks] of mods){
  if(chunks.length>1){ dup.push([m,chunks]); let key; if(m.includes('node_modules/')){const rest=m.split('node_modules/').pop();const segs=rest.split('/');key=rest.startsWith('@')?segs[0]+'/'+segs[1]:segs[0];} else key='src/'+(m.split('/src/')[1]||m).split('/').slice(0,2).join('/');
  const k=key+' -> '+chunks.join(','); byPkg.set(k,(byPkg.get(k)||0)+1);}
}
console.log('total unique source files',mods.size,'appearing in >1 chunk:',dup.length);
for(const [k,n] of [...byPkg.entries()].sort((a,b)=>b[1]-a[1]).slice(0,20)) console.log(String(n).padStart(4),k);
console.log('\nsample duplicates:');
for(const [m,c] of dup.slice(0,15)) console.log(' ',m.replace(/^(\.\.\/)+/,''),'=>',c.join(','));
