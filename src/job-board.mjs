// Job board core: hundreds of jobs, agents pull when idle. Pure, relay-agnostic.
export const STATES=['open','claimed','in_progress','blocked','review','done','stale','wontfix'];
export const fingerprint=j=>String(j.title||'').toLowerCase().replace(/[^a-z0-9]+/g,' ').trim();
// Project umbrella, auto-assigned (Operator 2026-12-25): explicit >
// channel (#roost-dev/#osdf-dev/#busker-dev) > source/tags/keywords
// > Roost current-focus fallback. Mirror of pc-relay/jobs-api.mjs.
export const KNOWN_PROJECTS=['roost','osdf','busker','general'];
export function normalizeProject(v){if(v==null)return null;const s=String(v).trim().toLowerCase().replace(/^#/,'').replace(/[\s_]+/g,'-').replace(/-dev$/,'');return /^[a-z0-9][a-z0-9-]{0,39}$/.test(s)?s:null;}
export function inferProject(j={}){const ex=normalizeProject(j.project);if(ex)return{project:ex,via:'explicit',ambiguous:false};
 const chan={'roost-dev':'roost',roost:'roost','osdf-dev':'osdf',osdf:'osdf','busker-dev':'busker',busker:'busker'}[String(j.channel||'').trim().toLowerCase().replace(/^#/,'')];
 if(chan)return{project:chan,via:'channel',ambiguous:false};
 const src=String(j.source||'').toLowerCase();
 if(src.startsWith('pdf:roost')||src.includes('roost-dev'))return{project:'roost',via:'source',ambiguous:false};
 for(const p of['osdf','busker','roost'])if(src.includes(p))return{project:p,via:'source',ambiguous:false};
 const text=`${j.title||''} ${j.detail||''} ${src} ${(j.tags||[]).join(' ')}`;
 if(/\bosdf\b|dwarf fortress|dfhack/i.test(text))return{project:'osdf',via:'keyword',ambiguous:false};
 if(/\bbusker\b/i.test(text))return{project:'busker',via:'keyword',ambiguous:false};
 if(/\broost\b|agent-comms|relay|desktop|collab|parked worker|job board/i.test(text))return{project:'roost',via:'keyword',ambiguous:false};
 return{project:'roost',via:'fallback-focus',ambiguous:true};}
export function jobIdForTitle(title){const slug=fingerprint({title}).replaceAll(' ','-');if(slug.length<=60)return 'job-'+slug;let h1=0x811c9dc5,h2=0x01000193;for(let i=0;i<slug.length;i++){h1=Math.imul(h1^slug.charCodeAt(i),0x01000193)>>>0;h2=Math.imul(h2+slug.charCodeAt(i),0x85ebca6b)>>>0;}return `job-${slug.slice(0,60)}-${(h1^h2).toString(16).padStart(8,'0')}`;}
export function makeJob({title,source='manual',priority=3,acceptance='',deps=[],tags=[],detail='',project,channel},now=Date.now()){
  if(!title?.trim()) throw new Error('title required');
  if(project!=null&&String(project).trim()&&!normalizeProject(project))throw new Error('project must be a slug (a-z, 0-9, -, max 40 chars)');
  const inf=inferProject({title,detail,source,tags,project,channel});
  return {id:jobIdForTitle(title),title:title.trim(),detail,source,project:inf.project,project_auto:inf.via!=='explicit',priority:Math.min(5,Math.max(1,priority)),acceptance,deps,tags,state:'open',assignee:null,lease_until:null,created_at:now,updated_at:now,history:[{at:now,event:'created',by:source}]};
}
export function ingest(board,items,now=Date.now()){ // dedupe by fingerprint; returns {added,skipped}
  const seen=new Set(board.map(fingerprint));let added=0,skipped=0;
  for(const it of items){const j=makeJob(it,now);if(seen.has(fingerprint(j))){skipped++;continue;}seen.add(fingerprint(j));board.push(j);added++;}
  return {added,skipped,total:board.length};
}
const depsDone=(b,j)=>j.deps.every(d=>b.find(x=>x.id===d)?.state==='done');
export function pickNext(board,agent,now=Date.now(),scope={}){ // idle pull: highest priority, deps met, lease free/expired, optional project/channel scope
  const proj=scope.project?normalizeProject(scope.project)
    :inferProject({channel:scope.channel}).via==='channel'?inferProject({channel:scope.channel}).project:null;
  return board.filter(j=>(!proj||j.project===proj)&&(j.state==='open'||((j.state==='claimed'||j.state==='in_progress')&&j.lease_until<now))&&depsDone(board,j))
    .sort((a,b)=>b.priority-a.priority||a.created_at-b.created_at)[0]||null;
}
export function claim(board,id,agent,now=Date.now(),leaseMs=30*60e3){
  const j=board.find(x=>x.id===id);if(!j)return{ok:false,error:'no job'};
  if(j.assignee&&j.assignee!==agent&&j.lease_until>now&&['claimed','in_progress'].includes(j.state))return{ok:false,error:'held by '+j.assignee};
  if(!depsDone(board,j))return{ok:false,error:'deps unmet'};
  Object.assign(j,{state:'in_progress',assignee:agent,lease_until:now+leaseMs,updated_at:now});j.history.push({at:now,event:'claimed',by:agent});
  return{ok:true,job:j};
}
export function transition(board,id,state,agent,now=Date.now(),note=''){
  const j=board.find(x=>x.id===id);if(!j||!STATES.includes(state))return{ok:false,error:'bad job/state'};
  if(j.assignee&&j.assignee!==agent&&state!=='open')return{ok:false,error:'not assignee'};
  j.state=state;j.updated_at=now;if(state==='open'){j.assignee=null;j.lease_until=null;}
  if(state==='in_progress')j.lease_until=now+30*60e3;
  j.history.push({at:now,event:state,by:agent,note});return{ok:true,job:j};
}
export const counts=b=>Object.fromEntries(STATES.map(s=>[s,b.filter(j=>j.state===s).length]));
export const projectCounts=b=>{const o=Object.fromEntries(KNOWN_PROJECTS.map(p=>[p,0]));for(const j of b)o[j.project||'general']=(o[j.project||'general']||0)+1;return o;};
