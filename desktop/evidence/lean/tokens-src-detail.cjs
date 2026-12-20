const fs=require('fs');
const d=JSON.parse(fs.readFileSync('evidence/lean/maps-tokens.json','utf8'));
const m=d[Object.keys(d)[0]];
const src=m.bySource.filter(([s])=>s.includes('/src/'));
const byGroup=new Map();
for(const [s,b] of src){
  const p=s.split('/src/')[1]||s;
  const parts=p.split('/');
  let g = parts.length>2 && parts[0]==='features' ? 'features/'+parts[1] : parts[0]==='app' ? 'app' : parts[0];
  byGroup.set(g,(byGroup.get(g)||0)+b);
}
console.log('SRC GROUPS (raw bytes in tokens.js):');
for(const [g,b] of [...byGroup.entries()].sort((a,b)=>b[1]-a[1])) console.log(String(b).padStart(8), g);
console.log('\nALL SRC FILES > 1.5KB:');
for(const [s,b] of src.filter(([,b])=>b>=1500).sort((a,b)=>b[1]-a[1])) console.log(String(b).padStart(8), s.split('/src/')[1]);
console.log('\nsettings files:');
for(const [s,b] of src.filter(([s])=>s.includes('features/settings')||s.includes('app/settings'))) console.log(String(b).padStart(8), s.split('/src/')[1]);
