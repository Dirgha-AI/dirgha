const fs=require('fs'),zlib=require('zlib');
const s=fs.readFileSync('src/app/i18n.ts','utf8');
const a=s.indexOf('export const ZH_CN'), b=s.indexOf('\n};',a)+3;
const block=Buffer.from(s.slice(a,b),'utf8');
console.log('ZH_CN TS source bytes',block.length,'gzip9',zlib.gzipSync(block,{level:9}).length);
const tbl=s.slice(s.indexOf('{',a)+1,b-3);
console.log('ZH_CN body bytes',Buffer.byteLength(tbl,'utf8'),'gz body',zlib.gzipSync(Buffer.from(tbl),{level:9}).length);
