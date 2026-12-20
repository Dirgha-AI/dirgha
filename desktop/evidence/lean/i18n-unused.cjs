const fs=require('fs'),path=require('path');
const src=fs.readFileSync('src/app/i18n.ts','utf8');
const start=src.indexOf('export const ZH_CN'), end=src.indexOf('\n};',start);
const block=src.slice(start,end+3);
const entries=[]; for(const line of block.split('\n')){ const m=line.match(/^\s*"([^"]+)":\s*"(.*)",?\s*$/); if(m) entries.push({key:m[1],bytes:Buffer.byteLength(line,'utf8')}); }
function walk(dir,out){ for(const e of fs.readdirSync(dir,{withFileTypes:true})){ const p=path.join(dir,e.name); if(e.isDirectory()){ if(e.name==='node_modules') continue; walk(p,out);} else if(/\.(ts|tsx|js|jsx|html)$/.test(e.name) && !/\.test\./.test(e.name)) out.push(p);} }
const files=[]; walk('src',files);
const corpus=files.filter(f=>!f.endsWith('i18n.ts')).map(f=>fs.readFileSync(f,'utf8')).join('\n');
const unused=entries.filter(e=>!corpus.includes('"'+e.key+'"') && !corpus.includes("'"+e.key+"'"));
console.log('ZH_CN entries',entries.length,'unused (not found as string literal in src excl i18n.ts/tests)',unused.length,'source bytes',unused.reduce((a,e)=>a+e.bytes,0));
console.log('unused keys:',unused.map(e=>e.key).join(', '));
