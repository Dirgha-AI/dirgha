const fs=require('fs'),zlib=require('zlib'),path=require('path');
// exact gzip sizes from dist for key assets and small language chunks
const names=['LocalMonacoEditor','tokens','editor.worker','ManagementWorkspace','xterm','SidePane'];
const all=fs.readdirSync('dist/assets').filter(f=>/\.(js|css)$/.test(f));
let sum=0;
for(const f of all){ const b=fs.readFileSync(path.join('dist/assets',f)); sum+=zlib.gzipSync(b,{level:9}).length; }
console.log('js+css gz bytes',sum);
for(const n of names){ const f=all.find(x=>x.startsWith(n+'-')&&x.endsWith('.js')); const b=fs.readFileSync(path.join('dist/assets',f)); const gz=zlib.gzipSync(b,{level:9}).length; console.log(n,f,b.length,gz,(gz/1024).toFixed(1)+' KB',(100*gz/1552032).toFixed(1)+'% total'); }
const langs=all.filter(f=>/^(typescript|yaml|python|rust|markdown|html|css|ini|javascript)-/.test(f));
let lr=0,lg=0; for(const f of langs){ const b=fs.readFileSync(path.join('dist/assets',f)); lr+=b.length; lg+=zlib.gzipSync(b,{level:9}).length; }
console.log('monaco basic-language split chunks:',langs.length,'raw',lr,'gz',lg,(lg/1024).toFixed(2)+' KB');
