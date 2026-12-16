// Extra, NOT part of the 15: queries with deliberately zero lexical overlap with the target note.
import { buildIndex, search } from './retrieval.mjs';
const db = buildIndex('vault', 'infaix.db');
const P = [
 ['n04','planet-0','roblox-studio','game progress is not persisting when lots of people quit simultaneously'],
 ['n17','shatter-wild','coder','bullet skips over thin barrier at speed'],
 ['n19','shatter-wild','coder','cannot build a standalone executable for my game'],
 ['n29','planet-0','roblox-studio','every file shows as fully changed after pulling on another operating system'],
 ['n39','planet-0','roblox-studio','customer billed duplicate after network hiccup'],
 ['n35','shatter-wild','coder','malicious text hidden in fetched content hijacks the assistant'],
];
let h=0;
for (const [e,p,pr,t] of P){const top=search(db,t,{project:p,profile:pr}).map(r=>'n'+r.id.slice(-2));const ok=top.includes(e);h+=ok;console.log(ok?'HIT ':'MISS',e,'<-',t,'=>',top.join(' ')||'(no candidates)');}
console.log(`probe recall@5 = ${h}/${P.length}`);
