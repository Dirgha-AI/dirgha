const fs=require('fs'),path=require('path');
const dir='dist/assets';
const keys=['react.development','react.production','Download the React DevTools','__DEV__','NODE_ENV','import.meta.env','localhost:1420','127.0.0.1','vite/client','@vite/client','sourceMappingURL','//# source','hot.accept','import.meta.hot','Warning: ','act(...)','WARNING:','componentStack','data:application/json;base64'];
const hits={};
for(const f of fs.readdirSync(dir)){
  const p=path.join(dir,f); if(!fs.statSync(p).isFile()) continue;
  if(!/\.(js|css|html)$/.test(f)) continue;
  const s=fs.readFileSync(p,'utf8');
  for(const k of keys){ if(s.includes(k)){ (hits[k]=hits[k]||[]).push(f); } }
}
for(const [k,v] of Object.entries(hits)) console.log(JSON.stringify(k),v.length,v.slice(0,5).join(', '));
if(Object.keys(hits).length===0) console.log('no dev markers found');
const all=[]; function walk(d){for(const e of fs.readdirSync(d,{withFileTypes:true})){const p=path.join(d,e.name); if(e.isDirectory())walk(p); else all.push(p);}} walk('dist');
console.log('\nall dist files:',all.length);
console.log('map files:',all.filter(p=>p.endsWith('.map')).length,'ts/tsx:',all.filter(p=>/\.(ts|tsx)$/.test(p)).length,'json:',all.filter(p=>p.endsWith('.json')).length);
console.log('non-asset files:',all.filter(p=>!p.replace(/\\/g,'/').startsWith('dist/assets/')).map(p=>p.replace(/\\/g,'/')));
// tokens module marker duplication
const toks=fs.readFileSync('dist/assets/tokens-BFX1f7TU.js','utf8');
for(const needle of ['ZH_CN','prism-react-renderer','react-stack-bottom-frame','functions are not valid as a React child']){
  const others=fs.readdirSync(dir).filter(f=>f.endsWith('.js')&&f!=='tokens-BFX1f7TU.js'&&fs.readFileSync(path.join(dir,f),'utf8').includes(needle));
  console.log('marker',JSON.stringify(needle),'in tokens:',toks.includes(needle),'also in:',others.join(', ')||'(no other chunk)');
}
