const FPL='https://fantasy.premierleague.com/api/';
const SNAP='https://raw.githubusercontent.com/porgville92-ops/kiwi-hjemseng-fpl/main/latest.json';
async function get(url){const r=await fetch(url,{signal:AbortSignal.timeout(9000),headers:{Accept:'application/json'}});if(!r.ok)throw Error('HTTP '+r.status);return r.json()}
const f=p=>get(FPL+p);
module.exports=async(req,res)=>{
try{
const s=await get(SNAP),id=Number(req.query.id);
if(req.query.mode==='transfers'){
if(!s.standings.some(x=>x.entry_id===id))return res.status(400).json({error:'Ukjent manager'});
const [b,t]=await Promise.all([f('bootstrap-static/'),f('entry/'+id+'/transfers/')]);
const names=Object.fromEntries(b.elements.map(x=>[x.id,x.web_name]));
return res.json(t.map(x=>({gw:x.event,in:names[x.element_in],out:names[x.element_out]})));
}
const [b,h]=await Promise.all([f('bootstrap-static/').catch(()=>null),Promise.all(s.standings.map(async x=>[x.entry_id,await f('entry/'+x.entry_id+'/history/').catch(()=>null)]))]);
const histories=Object.fromEntries(h),e=b?.events.find(x=>x.is_current)||s.gameweek;
let rows=s.standings,live=false;
if(b&&!e.finished){
const [l,ps,fs]=await Promise.all([f('event/'+e.id+'/live/').catch(()=>null),Promise.all(rows.map(x=>f('entry/'+x.entry_id+'/event/'+e.id+'/picks/').catch(()=>null))),f('fixtures/?event='+e.id).catch(()=>null)]);
if(l&&ps.every((p,i)=>p?.picks&&histories[rows[i].entry_id]?.current?.some(z=>z.event===e.id-1))){
const n=Object.fromEntries(b.elements.map(x=>[x.id,x])),pnts=Object.fromEntries(l.elements.map(x=>[x.id,x.stats.total_points]));
rows=rows.map((x,i)=>{const p=ps[i],prev=histories[x.entry_id].current.find(z=>z.event===e.id-1),z=p.picks.map(q=>({name:n[q.element]?.web_name,live_points:pnts[q.element]??0,multiplier:q.multiplier,captain:q.is_captain,remaining:fs?.some(v=>!v.finished&&(v.team_h===n[q.element]?.team||v.team_a===n[q.element]?.team))})),gross=z.reduce((a,v)=>a+v.live_points*v.multiplier,0),cost=p.entry_history.event_transfers_cost||0;return {...x,net_gw_points:gross-cost,projected_total_points:prev.total_points+gross-cost,starting_xi:z.slice(0,11),bench:z.slice(11),active_chip:p.active_chip,captain:z.find(v=>v.captain),transfers:p.entry_history.event_transfers,transfer_cost:cost}});
live=true;
}}
rows=rows.slice().sort((a,b)=>b.projected_total_points-a.projected_total_points);
res.setHeader('Cache-Control','s-maxage=90, stale-while-revalidate=60');
res.json({s,rows,histories,events:b?.events||[],e,live,complete:!!b&&h.every(x=>x[1]),now:new Date().toISOString()});
}catch(e){res.status(502).json({error:'Datakilden er utilgjengelig'})}
};