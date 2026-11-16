/* ============================================================================
   delivery.js — Delivery Metrics (Scrum Master performance check-in KPIs)
   Analytics > Delivery Metrics sub-tab for Agile Ally.

   Implements the standardized "Predictability / Sustainability" metrics from the
   Scrum Master Performance Check-In guide:
     • PR Cycle Time p50 & p90 — monthly, trended over N months
     • PR Throughput — merged PRs per month, trended
   plus the paired cycle×throughput read-out, a GitHub live open-PR panel, a
   Bedrock AI narrative + "draft my Quantum check-in", and a Jira JPD outcomes
   snapshot.

   All data goes through the same-origin vibes connector proxy
   (/api/vibes/{owner}/{vibe}/connectors/{id}/...), identical to the Jira
   connector the vibe already uses. Connectors only resolve on the DEPLOYED
   vibe — locally every call fails gracefully with a visible state.

   Shares global scope with index.html + analytics.js (uses q/esc/at/dSave/
   showToast/pGet/pPut). Everything here is dm-prefixed to avoid collisions.
   ============================================================================ */

// ---------- connector plumbing ----------
function dmBase(){ const m=(location.pathname||'').match(/\/v\/([^\/]+)\/([^\/]+)/); return m ? '/api/vibes/'+m[1]+'/'+m[2]+'/connectors/' : null; }
function dmUnavailable(){ return 'Connectors only work on the deployed vibe (vibes.hudltools.com). Deploy and open it there.'; }
async function dmFetch(id, path, opts){
  const base=dmBase(); if(!base) throw new Error(dmUnavailable());
  let r; try{ r=await fetch(base+id+path, opts); }
  catch(e){ throw new Error('Network error calling "'+id+'". Is the connector installed on this vibe?'); }
  const txt=await r.text(); let j=null; try{ j=txt?JSON.parse(txt):{}; }catch(e){ j={_raw:txt}; }
  if(r.status===429) throw new Error('"'+id+'" hit its rate limit. Wait a minute and refresh.');
  if(r.status===404) throw new Error('"'+id+'" connector not found — install it on this vibe (Connectors tab), then refresh.');
  if(r.status===401||r.status===403) throw new Error('"'+id+'" rejected the credentials. Check the token you set at install.');
  if(!r.ok) throw new Error((j&&(j.error||j.message))||('HTTP '+r.status+' from "'+id+'".'));
  return j;
}
function dmDxQuery(sql){ return dmFetch('dx-data','/query',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({sql})}); }
function dmGh(path, body){ return dmFetch('eng-metrics-github',path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body||{})}); }
function dmBedrock(body){ return dmFetch('bedrock','/chat',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}); }
function dmJpd(body){ return dmFetch('jira-jpd-api','/search',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body||{})}); }

// ---------- per-team config ----------
// Built-in defaults so a team's Delivery config auto-fills in any browser (no reliance on
// per-browser storage). Keyed by team name (case-insensitive). Verified values; a team not
// listed here just starts blank and the user fills it in. Extend byName to add squads.
const DM_DEFAULTS = {
  shared: { ghOrgs:'hudl', ghHandle:'parthsarvaiya' },           // org-wide + owner's GitHub handle
  byName: { 'pluto':{dxTeamId:'58'}, 'jupyter':{dxTeamId:'77'} } // DX team id per squad
};
function dmSeed(d, teamName){
  const nm=String(teamName||'').trim().toLowerCase();
  if(!d.ghOrgs)   d.ghOrgs   = DM_DEFAULTS.shared.ghOrgs;
  if(!d.ghHandle) d.ghHandle = DM_DEFAULTS.shared.ghHandle;
  const nd=DM_DEFAULTS.byName[nm];
  if(nd){
    if(!d.dxTeamId) d.dxTeamId = nd.dxTeamId;
    if(!d.jpdJql)   d.jpdJql   = 'project = CVDR AND issuetype = Commitment AND "Squad(s)" = "'+String(teamName).trim()+'"';
  }
}
function dmCfg(){ const t=at(); if(!t) return null; if(!t.delivery) t.delivery={}; const d=t.delivery;
  dmSeed(d, t.name);                      // auto-fill known squads (only empty fields)
  if(d.months==null) d.months=6;
  if(d.dxSqlCustom==null) d.dxSqlCustom=false;
  if(d.dxSql==null) d.dxSql=dmDefaultSql(d);
  return d; }
function dmDefaultSql(d){
  const months=Math.max(1,Math.min(24,parseInt(d&&d.months)||6));
  const team=(d&&String(d.dxTeamId||'').replace(/[^0-9]/g,''))||'';
  const teamFilter = team ? ("  AND vt.team_id = "+team) : "  -- set a DX team id above to scope to your squad";
  // Hudl DX Data Cloud schema (verified live): PR cycle time = merge time (pull_requests.merged)
  // minus the PR's first commit (github_pulls.first_commit_at); team attribution is as-of-merge via
  // the versioned team-member chain. Returns monthly month, p50_days, p90_days, throughput.
  return [
    "SELECT to_char(date_trunc('month', pr.merged),'YYYY-MM') AS month,",
    "       round((percentile_cont(0.5) WITHIN GROUP (",
    "         ORDER BY extract(epoch FROM (pr.merged - g.first_commit_at))/86400.0))::numeric, 2) AS p50_days,",
    "       round((percentile_cont(0.9) WITHIN GROUP (",
    "         ORDER BY extract(epoch FROM (pr.merged - g.first_commit_at))/86400.0))::numeric, 2) AS p90_days,",
    "       count(*) AS throughput",
    "FROM pull_requests pr",
    "JOIN dx_versioned_team_members vtm ON vtm.id = pr.dx_versioned_team_member_id",
    "JOIN dx_versioned_teams vt ON vt.id = vtm.versioned_team_id",
    "LEFT JOIN github_pulls g ON g.merge_commit_sha = pr.merge_commit_sha",
    "WHERE pr.merged >= date_trunc('month', now()) - interval '"+months+" months'",
    "  AND pr.merged IS NOT NULL",
    teamFilter,
    "GROUP BY 1 ORDER BY 1"
  ].join('\n');
}
function dmResetSql(){ const d=dmCfg(); if(!d)return; d.dxSqlCustom=false; d.dxDetected=null; d.dxSql=dmDefaultSql(d); dSave(); renderDelivery(); }

// ---------- DX schema auto-detection (so the query adapts to the real schema) ----------
function dmPick(cols, patterns){ for(const re of patterns){ const hit=cols.find(c=>re.test(c)); if(hit) return hit; } return null; }
async function dmAutoDetect(){
  const sql="SELECT table_name, column_name, data_type FROM information_schema.columns "+
    "WHERE table_schema NOT IN ('pg_catalog','information_schema') AND ("+
    "table_name ILIKE '%pull%request%' OR lower(table_name) IN ('prs','pr','pullrequests','pull_requests','github_pull_requests','pull_request')) "+
    "ORDER BY table_name, ordinal_position";
  const resp=await dmDxQuery(sql);
  const rows=resp.rows||resp.data||resp.results||(Array.isArray(resp)?resp:[]);
  if(!rows.length) return null;
  const byTbl={};
  rows.forEach(r=>{ const t=r.table_name||r.table; if(!t)return; (byTbl[t]=byTbl[t]||[]).push({c:String(r.column_name||r.column||'').toLowerCase(), t:String(r.data_type||'').toLowerCase()}); });
  let best=null, bestScore=-1;
  Object.keys(byTbl).forEach(tbl=>{
    const cols=byTbl[tbl].map(x=>x.c);
    if(!dmPick(cols,[/^merged_at$/,/merge.*time/,/merged.*at/,/merged_date/])) return; // must have a merge timestamp
    let score=1; if(/pull.*request/.test(tbl.toLowerCase())) score+=3;
    if(dmPick(cols,[/first_commit/,/coding/,/opened_at/,/created_at/])) score+=1;
    if(dmPick(cols,[/team/])) score+=1;
    if(score>bestScore){ bestScore=score; best={tbl, cols, types:byTbl[tbl]}; }
  });
  if(!best) return null;
  const cols=best.cols;
  const merge=dmPick(cols,[/^merged_at$/,/merge.*time/,/merged.*at/,/merged_date/]);
  const start=dmPick(cols,[/first_commit.*at/,/first_commit/,/coding_start/,/opened_at/,/created_at/]);
  const team=dmPick(cols,[/^team_id$/,/team_id/,/^team$/]);
  let mergedFlag=null; best.types.forEach(x=>{ if(!mergedFlag && (x.c==='merged'||x.c==='is_merged') && /bool/.test(x.t)) mergedFlag=x.c; });
  return {tbl:best.tbl, merge, start, team, mergedFlag};
}
function dmBuildSqlFrom(det,d){
  const months=Math.max(1,Math.min(24,parseInt(d.months)||6));
  const teamId=String(d.dxTeamId||'').replace(/[^0-9]/g,'');
  const cyc = det.start ? ('extract(epoch FROM ('+det.merge+' - coalesce('+det.start+', '+det.merge+')))/86400.0') : null;
  const p50 = cyc ? ('round((percentile_cont(0.5) WITHIN GROUP (ORDER BY '+cyc+'))::numeric,2)') : 'NULL';
  const p90 = cyc ? ('round((percentile_cont(0.9) WITHIN GROUP (ORDER BY '+cyc+'))::numeric,2)') : 'NULL';
  const mergedFilter = det.mergedFlag ? ('  AND '+det.mergedFlag+' = true') : ('  AND '+det.merge+' IS NOT NULL');
  const teamFilter = (det.team && teamId) ? ('  AND '+det.team+' = '+teamId)
    : (det.team ? '  -- set a DX team id to scope to your squad' : '  -- no team column detected; showing all teams');
  return [
    "SELECT to_char(date_trunc('month', "+det.merge+"),'YYYY-MM') AS month,",
    "       "+p50+" AS p50_days,",
    "       "+p90+" AS p90_days,",
    "       count(*) AS throughput",
    "FROM "+det.tbl,
    "WHERE "+det.merge+" >= date_trunc('month', now()) - interval '"+months+" months'",
    mergedFilter,
    teamFilter,
    "GROUP BY 1 ORDER BY 1"
  ].join('\n');
}

// ---------- result cache (in-memory + persistence) ----------
var dmCache = dmCache || {};
function dmTeamId(){ const t=at(); return t?t.id:'none'; }
function dmCacheKey(){ return 'dmcache.core.'+String(dmTeamId()).replace(/[^a-zA-Z0-9._:-]/g,'-'); }
function dmStore(){ dmCache[dmTeamId()]=dmCache[dmTeamId()]||{}; return dmCache[dmTeamId()]; }

// ---------- small SVG charts ----------
function dmLineSVG(labels, series, opts){
  opts=opts||{}; const W=680,H=230,PL=46,PR=14,PT=14,PB=38,iw=W-PL-PR,ih=H-PT-PB;
  const all=[].concat.apply([],series.map(s=>s.vals.filter(v=>v!=null)));
  if(!all.length) return '<div class="dm-hint">No data in range.</div>';
  const yMax=Math.max(1, Math.max.apply(null,all)*1.1);
  const n=labels.length, xStep=n>1?iw/(n-1):0;
  const xs=i=>PL+(n>1?i*xStep:iw/2), ys=v=>PT+ih-(Math.min(v,yMax)/yMax)*ih;
  let axis='<line x1="'+PL+'" y1="'+(PT+ih)+'" x2="'+(PL+iw)+'" y2="'+(PT+ih)+'" stroke="var(--border-2)"/>'+
           '<line x1="'+PL+'" y1="'+PT+'" x2="'+PL+'" y2="'+(PT+ih)+'" stroke="var(--border-2)"/>';
  for(let g=0;g<=4;g++){ const v=yMax*g/4,y=ys(v); axis+='<line x1="'+PL+'" y1="'+y.toFixed(1)+'" x2="'+(PL+iw)+'" y2="'+y.toFixed(1)+'" stroke="var(--border)" stroke-dasharray="2 3"/><text x="'+(PL-6)+'" y="'+(y+3).toFixed(1)+'" text-anchor="end" font-size="9" fill="var(--muted)">'+(Math.round(v*10)/10)+'</text>'; }
  labels.forEach((lb,i)=>{ axis+='<text x="'+xs(i).toFixed(1)+'" y="'+(PT+ih+14)+'" text-anchor="middle" font-size="9" fill="var(--muted)">'+esc(lb)+'</text>'; });
  let lines='';
  series.forEach(s=>{
    const pts=[]; s.vals.forEach((v,i)=>{ if(v!=null) pts.push(xs(i).toFixed(1)+','+ys(v).toFixed(1)); });
    if(pts.length>1) lines+='<polyline points="'+pts.join(' ')+'" fill="none" stroke="'+s.color+'" stroke-width="2"/>';
    s.vals.forEach((v,i)=>{ if(v!=null) lines+='<circle cx="'+xs(i).toFixed(1)+'" cy="'+ys(v).toFixed(1)+'" r="3" fill="'+s.color+'"><title>'+esc(labels[i])+': '+v+(opts.unit?(' '+opts.unit):'')+'</title></circle>'; });
  });
  const ylab=opts.ylabel?'<text transform="translate(12,'+(PT+ih/2).toFixed(1)+') rotate(-90)" text-anchor="middle" font-size="10" fill="var(--muted)">'+esc(opts.ylabel)+'</text>':'';
  const legend='<div class="dm-legend">'+series.map(s=>'<span><span class="dm-leg" style="background:'+s.color+'"></span>'+esc(s.label)+'</span>').join('')+'</div>';
  return '<div class="dm-chart"><svg viewBox="0 0 '+W+' '+H+'" preserveAspectRatio="xMidYMid meet">'+axis+ylab+lines+'</svg>'+legend+'</div>';
}
function dmBarsSVG(labels, vals, color){
  const W=680,H=200,PL=40,PR=14,PT=14,PB=38,iw=W-PL-PR,ih=H-PT-PB;
  const nonNull=vals.filter(v=>v!=null); if(!nonNull.length) return '<div class="dm-hint">No data in range.</div>';
  const yMax=Math.max(1,Math.max.apply(null,nonNull)*1.15), n=vals.length, bw=iw/Math.max(1,n)*0.6, gap=iw/Math.max(1,n);
  let axis='<line x1="'+PL+'" y1="'+(PT+ih)+'" x2="'+(PL+iw)+'" y2="'+(PT+ih)+'" stroke="var(--border-2)"/>';
  for(let g=0;g<=4;g++){ const v=yMax*g/4,y=PT+ih-(v/yMax)*ih; axis+='<line x1="'+PL+'" y1="'+y.toFixed(1)+'" x2="'+(PL+iw)+'" y2="'+y.toFixed(1)+'" stroke="var(--border)" stroke-dasharray="2 3"/><text x="'+(PL-6)+'" y="'+(y+3).toFixed(1)+'" text-anchor="end" font-size="9" fill="var(--muted)">'+Math.round(v)+'</text>'; }
  let bars='';
  vals.forEach((v,i)=>{ const x=PL+gap*i+(gap-bw)/2; if(v!=null){ const h=(v/yMax)*ih, y=PT+ih-h; bars+='<rect x="'+x.toFixed(1)+'" y="'+y.toFixed(1)+'" width="'+bw.toFixed(1)+'" height="'+h.toFixed(1)+'" rx="2" fill="'+color+'"><title>'+esc(labels[i])+': '+v+'</title></rect><text x="'+(x+bw/2).toFixed(1)+'" y="'+(y-3).toFixed(1)+'" text-anchor="middle" font-size="9" fill="var(--text-2)">'+v+'</text>'; }
    bars+='<text x="'+(PL+gap*i+gap/2).toFixed(1)+'" y="'+(PT+ih+14)+'" text-anchor="middle" font-size="9" fill="var(--muted)">'+esc(labels[i])+'</text>'; });
  return '<div class="dm-chart"><svg viewBox="0 0 '+W+' '+H+'" preserveAspectRatio="xMidYMid meet">'+axis+bars+'</svg></div>';
}

// ---------- status helpers ----------
function dmBusy(host, msg){ host.innerHTML='<div class="dm-busy"><span class="dm-spin"></span> '+esc(msg||'Loading…')+'</div>'; }
function dmErr(host, e){ host.innerHTML='<div class="dm-error">⚠ '+esc(String(e&&e.message||e))+'</div>'; }

// ============================================================================
//  CORE METRICS — DX cycle time (p50/p90) + throughput, one query
// ============================================================================
function dmParseCore(rows){
  // rows: [{month, p50_days, p90_days, throughput}] (column names may vary — map loosely)
  const out=(rows||[]).map(r=>{
    const get=(...keys)=>{ for(const k of keys){ if(r[k]!=null) return r[k]; } return null; };
    return { month:String(get('month','mon','m')||''),
             p50:dmNum(get('p50_days','p50','cycle_p50','p50_cycle')),
             p90:dmNum(get('p90_days','p90','cycle_p90','p90_cycle')),
             tp :dmNum(get('throughput','prs','pr_count','count','merged')) };
  }).filter(x=>x.month);
  out.sort((a,b)=>a.month<b.month?-1:1);
  return out;
}
function dmNum(v){ if(v==null) return null; const n=+v; return isNaN(n)?null:n; }
function dmPairing(series){
  const withTp=series.filter(s=>s.tp!=null), withP50=series.filter(s=>s.p50!=null);
  if(withP50.length<2||withTp.length<2) return null;
  const c0=withP50[0].p50, c1=withP50[withP50.length-1].p50;
  const t0=withTp[0].tp,  t1=withTp[withTp.length-1].tp;
  const cycleDir = c1<c0*0.97?'down':(c1>c0*1.03?'up':'flat');
  const tpPct = t0? (t1-t0)/t0 : 0;
  const tpDir = tpPct<-0.1?'down':(tpPct>0.1?'up':'steady'), tpSharp = tpPct>0.35;
  let title,tone,text;
  if(cycleDir==='down' && (tpDir==='steady'||tpDir==='flat')){ title='Real flow improvement'; tone='good'; text='Cycle time is down while throughput held steady — the squad is moving the same volume faster. This is the healthiest shape.'; }
  else if(cycleDir==='down' && tpDir==='up' && tpSharp){ title='Check batch size before celebrating'; tone='warn'; text='Cycle time down and throughput up sharply often means PRs got smaller. Smaller PRs move faster and inflate the count without changing how much value ships — verify batch size.'; }
  else if(cycleDir==='up' && tpDir==='up'){ title='Volume outpacing review capacity'; tone='warn'; text='More work in flight, not more work finished. Throughput is rising but cycle time is too — review/WIP is the bottleneck.'; }
  else if(cycleDir==='down' && tpDir==='down'){ title='Both down — look for structural drivers'; tone='warn'; text='Usually capacity-driven. Check PTO, on-call, incident load, interviewing load, attrition or onboarding before reading it as a performance signal.'; }
  else { title='Mixed signal'; tone='info'; text='Cycle time '+cycleDir+', throughput '+tpDir+'. Read p50 for the typical experience and the p50→p90 spread for predictability.'; }
  return {title,tone,text,cycleDir,tpDir,
    c0:Math.round(c0*10)/10,c1:Math.round(c1*10)/10,t0,t1};
}
async function dmLoadCore(){
  const d=dmCfg(), host=q('#dm-core'); if(!host) return;
  dmBusy(host,'Querying DX Data Cloud…');
  try{
    const resp=await dmDxQuery(d.dxSql);
    const rows = resp.rows||resp.data||resp.results||(Array.isArray(resp)?resp:[]);
    const series=dmParseCore(rows);
    dmStore().core=series; dmStore().coreAt=Date.now();
    if(typeof pPut==='function') pPut(dmCacheKey(),{series, at:dmStore().coreAt});
    dmRenderCore(series);
  }catch(e){ dmErr(host,e); const dbg=q('#dm-core-dbg'); if(dbg) dbg.style.display=''; }
}
function dmRenderCore(series){
  const host=q('#dm-core'); if(!host) return;
  if(!series||!series.length){ host.innerHTML='<div class="dm-hint">DX returned no rows. If your schema differs, open "Advanced: DX query" below and adjust, or use "Inspect DX schema".</div>'; return; }
  const labels=series.map(s=>s.month);
  const last=series[series.length-1], prev=series.length>1?series[series.length-2]:null;
  const dpct=(a,b)=>(b==null||a==null||!b)?null:Math.round((a-b)/Math.abs(b)*100);
  const kpi=(lbl,val,unit,delta,betterLower)=>{
    let d=''; if(delta!=null){ const good=betterLower?delta<0:delta>0; d='<span class="dm-delta" style="color:'+(delta===0?'var(--hint)':(good?'var(--green)':'var(--red)'))+'">'+(delta>0?'▲':(delta<0?'▼':'•'))+' '+Math.abs(delta)+'%</span>'; }
    return '<div class="dm-kpi"><div class="dm-kpi-l">'+esc(lbl)+'</div><div class="dm-kpi-v">'+(val==null?'–':val)+(unit&&val!=null?'<span class="dm-kpi-u">'+esc(unit)+'</span>':'')+'</div>'+d+'</div>';
  };
  const pr=dmPairing(series);
  const det=(at()&&at().delivery)?at().delivery.dxDetected:null;
  let html='';
  if(det && !(at().delivery.dxSqlCustom)) html+='<div class="dm-detected">✓ Auto-detected DX schema: table <code>'+esc(det.tbl)+'</code> · merge <code>'+esc(det.merge)+'</code> · start <code>'+esc(det.start||'none')+'</code> · team <code>'+esc(det.team||'none')+'</code>. Adjust in “Advanced: DX query” if any are wrong.</div>';
  html+='<div class="dm-kpis">'+
    kpi('Median cycle (p50)', last.p50==null?null:Math.round(last.p50*10)/10, 'days', prev?dpct(last.p50,prev.p50):null, true)+
    kpi('Tail cycle (p90)', last.p90==null?null:Math.round(last.p90*10)/10, 'days', prev?dpct(last.p90,prev.p90):null, true)+
    kpi('Throughput', last.tp, 'PRs/mo', prev?dpct(last.tp,prev.tp):null, false)+
    kpi('p50 → p90 spread', (last.p50!=null&&last.p90!=null)?Math.round((last.p90-last.p50)*10)/10:null, 'days', null, true)+
  '</div>';
  html+='<div class="dm-panel"><div class="dm-panel-t">PR Cycle Time — p50 &amp; p90 ('+labels.length+' months)</div>'+
    dmLineSVG(labels,[{label:'p50 (typical)',color:'#4F46E5',vals:series.map(s=>s.p50)},{label:'p90 (tail / predictability)',color:'#DC2626',vals:series.map(s=>s.p90)}],{unit:'days',ylabel:'work days'})+
    '<div class="dm-hint">p50 is the typical experience; p90 is where predictability lives. A wide p50→p90 gap means work is hard to forecast even when the median looks fine.</div></div>';
  html+='<div class="dm-panel"><div class="dm-panel-t">PR Throughput — merged PRs / month</div>'+
    dmBarsSVG(labels,series.map(s=>s.tp),'#0284C7')+
    '<div class="dm-hint">No target by design. Read it alongside cycle time (see the pairing below).</div></div>';
  if(pr){
    html+='<div class="dm-pair dm-'+pr.tone+'"><div class="dm-pair-t">🔎 '+esc(pr.title)+'</div>'+
      '<div class="dm-pair-nums">cycle p50 '+pr.c0+' → '+pr.c1+' days · throughput '+pr.t0+' → '+pr.t1+' PRs/mo over the window</div>'+
      '<div class="dm-pair-x">'+esc(pr.text)+'</div></div>';
  }
  host.innerHTML=html;
}

// ---------- DX schema inspector ----------
async function dmInspectSchema(){
  const host=q('#dm-schema-out'); if(!host) return; dmBusy(host,'Reading information_schema…');
  const sql="SELECT table_name, string_agg(column_name, ', ' ORDER BY ordinal_position) AS columns "+
            "FROM information_schema.columns WHERE table_schema='public' AND ("+
            "table_name ILIKE '%pull%' OR table_name ILIKE '%pr%' OR table_name ILIKE '%merge%' OR "+
            "table_name ILIKE '%commit%' OR table_name ILIKE '%deploy%' OR table_name ILIKE '%team%') "+
            "GROUP BY table_name ORDER BY table_name";
  try{
    const resp=await dmDxQuery(sql);
    const rows=resp.rows||resp.data||resp.results||(Array.isArray(resp)?resp:[]);
    if(!rows.length){ host.innerHTML='<div class="dm-hint">No matching tables found. Your DX schema may use different names — try the raw query editor.</div>'; return; }
    host.innerHTML='<div class="dm-hint">Tables likely holding PR / team data. Use these column names in the DX query above.</div>'+
      '<table class="dm-schema"><thead><tr><th>table</th><th>columns</th></tr></thead><tbody>'+
      rows.map(r=>'<tr><td><code>'+esc(r.table_name||r.table||'')+'</code></td><td class="dm-cols">'+esc(r.columns||r.cols||'')+'</td></tr>').join('')+
      '</tbody></table>';
  }catch(e){ dmErr(host,e); }
}

// ============================================================================
//  GITHUB — live open-PR review status
// ============================================================================
function dmGhList(d){ return String(d.ghOrgs||'').split(',').map(s=>s.trim()).filter(Boolean); }
async function dmLoadGithub(){
  const d=dmCfg(), host=q('#dm-github'); if(!host) return;
  if(!d.ghHandle){ host.innerHTML='<div class="dm-hint">Set your GitHub handle and org(s) in config above to see live open PRs.</div>'; return; }
  dmBusy(host,'Fetching open PRs from GitHub…');
  try{
    const body={ user:d.ghHandle, orgs:dmGhList(d) };
    const resp=await dmGh('/open-prs', body);
    const prs=resp.prs||resp.pulls||resp.items||(Array.isArray(resp)?resp:[]);
    dmStore().openPrs=prs;
    dmRenderGithub(prs);
  }catch(e){ dmErr(host,e); const dbg=q('#dm-github-dbg'); if(dbg) dbg.style.display=''; }
}
function dmAgeDays(iso){ const t=Date.parse(iso); if(isNaN(t)) return null; return Math.floor((Date.now()-t)/86400000); }
function dmRenderGithub(prs){
  const host=q('#dm-github'); if(!host) return;
  if(!prs||!prs.length){ host.innerHTML='<div class="dm-hint">No open PRs for this user/orgs right now. 🎉</div>'; return; }
  const rows=prs.map(p=>{
    const title=p.title||p.name||'(untitled)';
    const repo=p.repo||p.repository||(p.base&&p.base.repo&&p.base.repo.full_name)||'';
    const url=p.url||p.html_url||'#';
    const age=dmAgeDays(p.created_at||p.createdAt||p.opened_at);
    const state=(p.reviewState||p.review_status||p.state||'').toString();
    const reviewers=(p.reviewers||p.requested_reviewers||[]).map(x=>typeof x==='string'?x:(x.login||x.name||'')).filter(Boolean);
    const unresolved=p.unresolved!=null?p.unresolved:(p.unresolvedThreads!=null?p.unresolvedThreads:null);
    const ageCls=age!=null&&age>5?'dm-age-bad':(age!=null&&age>2?'dm-age-warn':'');
    return '<tr>'+
      '<td><a href="'+esc(url)+'" target="_blank" rel="noopener noreferrer">'+esc(title)+'</a>'+(repo?'<div class="dm-sub">'+esc(repo)+'</div>':'')+'</td>'+
      '<td>'+(reviewers.length?esc(reviewers.join(', ')):'<span class="dm-sub">none</span>')+'</td>'+
      '<td>'+(state?'<span class="dm-pill">'+esc(state)+'</span>':'–')+'</td>'+
      '<td class="num">'+(unresolved==null?'–':unresolved)+'</td>'+
      '<td class="num '+ageCls+'">'+(age==null?'–':age+'d')+'</td></tr>';
  }).join('');
  host.innerHTML='<table class="dm-table"><thead><tr><th>PR</th><th>Reviewers</th><th>Review state</th><th class="num">Unresolved</th><th class="num">Age</th></tr></thead><tbody>'+rows+'</tbody></table>'+
    '<div class="dm-hint">Open PRs for <code>'+esc(dmCfg().ghHandle)+'</code>. Age &gt;5d is flagged — these are the ones stalling your flow.</div>';
}

// ============================================================================
//  BEDROCK — AI narrative + draft check-in
// ============================================================================
function dmBedrockText(resp){
  if(!resp) return '';
  if(resp.content && resp.content[0] && resp.content[0].text) return resp.content[0].text;
  if(typeof resp.completion==='string') return resp.completion;
  if(typeof resp.output_text==='string') return resp.output_text;
  if(resp.message && resp.message.content) return (Array.isArray(resp.message.content)?resp.message.content.map(c=>c.text||'').join(''):resp.message.content);
  return JSON.stringify(resp);
}
function dmMetricsForPrompt(){
  const s=dmStore().core||[]; if(!s.length) return null;
  return s.map(x=>x.month+': p50='+(x.p50==null?'?':x.p50)+'d, p90='+(x.p90==null?'?':x.p90)+'d, throughput='+(x.tp==null?'?':x.tp)).join('\n');
}
async function dmBedrockRun(kind){
  const host=q('#dm-ai-out'); if(!host) return;
  const metrics=dmMetricsForPrompt();
  if(!metrics){ host.innerHTML='<div class="dm-hint">Load the core metrics first (Refresh), then generate.</div>'; return; }
  const pr=dmPairing(dmStore().core||[]);
  dmBusy(host, kind==='checkin'?'Drafting your check-in…':'Analysing the trend…');
  const system='You are a senior agile delivery coach at Hudl writing for a Scrum Master performance check-in. '+
    'Metrics are holistic conversation starters, never a grade. Be concise, specific, and data-informed. No markdown headers, no preamble. British-leaning plain English. Do not invent numbers beyond those given.';
  let user;
  if(kind==='checkin'){
    user='Draft a paste-ready Quantum check-in summary (one tight paragraph, ~4-6 sentences) for PR cycle time and throughput, covering: (1) the typical experience (p50) — where it started, where it ended, what moved it; (2) the tail (p90) and the p50→p90 spread as the real predictability signal; (3) what interventions to name (e.g. working agreements, WIP limits, reviewer rotation, batch-size coaching, dependency removal). Monthly data:\n'+metrics+(pr?('\nObserved pairing: '+pr.title+' — '+pr.text):'');
  }else{
    user='Give a 3-sentence read of this squad\'s delivery trend: one on p50 (typical), one on p90/the spread (predictability), one on what to check or try next. Monthly data:\n'+metrics+(pr?('\nObserved pairing: '+pr.title+' — '+pr.text):'');
  }
  try{
    const resp=await dmBedrock({model:'sonnet', maxTokens:600, system, messages:[{role:'user',content:user}]});
    const txt=dmBedrockText(resp).trim();
    dmStore()[kind==='checkin'?'checkin':'narrative']=txt;
    host.innerHTML='<div class="dm-ai-card"><div class="dm-ai-badge">'+(kind==='checkin'?'📝 Draft check-in (editable)':'🤖 Trend read')+'</div>'+
      '<textarea class="dm-ai-txt" rows="'+(kind==='checkin'?8:4)+'">'+esc(txt)+'</textarea>'+
      '<div class="dm-ai-foot"><button class="btn btn-outline btn-sm" onclick="dmCopyAi(this)">Copy</button> <span class="dm-sub">via Bedrock · Claude Sonnet</span></div></div>';
  }catch(e){ dmErr(host,e); }
}
function dmCopyAi(btn){ const ta=btn.closest('.dm-ai-card').querySelector('.dm-ai-txt'); if(!ta)return; ta.select(); try{ document.execCommand('copy'); if(typeof showToast==='function')showToast('Copied','g'); }catch(e){} }

// ============================================================================
//  JIRA JPD — outcomes snapshot
// ============================================================================
async function dmLoadOutcomes(){
  const d=dmCfg(), host=q('#dm-outcomes'); if(!host) return;
  if(!String(d.jpdJql||'').trim()){ host.innerHTML='<div class="dm-hint">Enter a JPD JQL in config (e.g. <code>project = CVDR AND issuetype = Commitment</code>) to pull your squad\'s commitments and key results.</div>'; return; }
  dmBusy(host,'Querying Jira Product Discovery…');
  try{
    const resp=await dmJpd({jql:d.jpdJql, maxResults:25});
    const issues=resp.issues||resp.tickets||(Array.isArray(resp)?resp:[]);
    dmStore().outcomes=issues;
    dmRenderOutcomes(issues);
  }catch(e){ dmErr(host,e); const dbg=q('#dm-outcomes-dbg'); if(dbg) dbg.style.display=''; }
}
function dmField(o,...keys){ const f=o.fields||o; for(const k of keys){ if(o[k]!=null) return o[k]; if(f&&f[k]!=null) return f[k]; } return null; }
function dmFmtTarget(v){ if(v==null) return ''; let o=v; if(typeof v==='string'){ const s=v.trim(); if(s[0]!=='{') return s; try{ o=JSON.parse(s); }catch(e){ return s; } } if(o&&(o.start||o.end)){ const f=x=>String(x||'').slice(0,10); return f(o.start)+' → '+f(o.end); } return (typeof v==='string')?v:''; }
function dmRagClass(v){ v=String(v||'').toLowerCase(); if(v.indexOf('green')>=0||v==='g') return 'dm-rag-g'; if(v.indexOf('amber')>=0||v.indexOf('yellow')>=0||v==='a') return 'dm-rag-a'; if(v.indexOf('red')>=0||v==='r') return 'dm-rag-r'; return 'dm-rag-n'; }
function dmRenderOutcomes(issues){
  const host=q('#dm-outcomes'); if(!host) return;
  if(!issues||!issues.length){ host.innerHTML='<div class="dm-hint">No JPD items matched that JQL.</div>'; return; }
  const cards=issues.map(o=>{
    const key=dmField(o,'key')||'';
    const name=dmField(o,'summary','name','title')||key||'(untitled)';
    const rag=dmField(o,'ragStatus','rag','deliveryStatus');
    const prog=dmField(o,'deliveryProgress','progress');
    const val=dmField(o,'valueDollars','value');
    const target=dmField(o,'targetDelivery','targetDate');
    const progNum=prog!=null?Math.max(0,Math.min(100,Math.round(+prog<=1?(+prog*100):+prog))):null;
    return '<div class="dm-oc">'+
      '<div class="dm-oc-h">'+(rag?'<span class="dm-rag '+dmRagClass(rag)+'" title="'+esc(String(rag))+'"></span>':'')+'<span class="dm-oc-n">'+esc(String(name))+'</span>'+(key?'<span class="dm-sub">'+esc(String(key))+'</span>':'')+'</div>'+
      (progNum!=null?'<div class="dm-oc-bar"><div class="dm-oc-fill" style="width:'+progNum+'%"></div></div><div class="dm-sub">'+progNum+'% delivered</div>':'')+
      '<div class="dm-oc-meta">'+(val!=null?'<span>💰 '+esc(String(val))+'</span>':'')+(target?'<span>🎯 '+esc(dmFmtTarget(target))+'</span>':'')+'</div>'+
    '</div>';
  }).join('');
  host.innerHTML='<div class="dm-oc-grid">'+cards+'</div>';
}

// ============================================================================
//  RENDER — tab shell + config
// ============================================================================
function dmRefreshAll(){ dmLoadCore(); dmLoadGithub(); dmLoadOutcomes(); }
function dmSaveCfg(){
  const d=dmCfg(); if(!d) return;
  const g=id=>{ const el=q('#'+id); return el?el.value:''; };
  d.dxTeamId=g('dm-cfg-dxteam').trim();
  d.ghOrgs=g('dm-cfg-ghorgs').trim();
  d.ghRepos=g('dm-cfg-ghrepos').trim();
  d.ghHandle=g('dm-cfg-ghhandle').trim();
  d.months=Math.max(1,Math.min(24,parseInt(g('dm-cfg-months'))||6));
  d.jpdJql=g('dm-cfg-jpdjql').trim();
  const sqlEl=q('#dm-cfg-sql');
  if(sqlEl && d.dxSqlCustom) d.dxSql=sqlEl.value;             // keep a hand-edited query as-is
  else d.dxSql = d.dxDetected ? dmBuildSqlFrom(d.dxDetected,d) : dmDefaultSql(d); // else rebuild from detected schema (or template)
  dSave(); if(typeof showToast==='function')showToast('Delivery config saved','g');
  dmRefreshAll();
}
function dmConfigured(){ const d=dmCfg(); return d && (String(d.dxTeamId||'').trim() || d.ghHandle || String(d.jpdJql||'').trim()); }
async function renderDelivery(){
  const root=q('#dm-root'); if(!root) return;
  const t=at(); if(!t){ root.innerHTML='<div class="dm-hint">Create a team first.</div>'; return; }
  const d=dmCfg();
  const configured=dmConfigured();
  const escv=v=>esc(String(v==null?'':v));
  root.innerHTML=
    '<div class="sc" style="margin-bottom:16px"><div class="sc-bar"><span class="sc-badge b4">Delivery</span><span class="sc-title">Delivery Metrics — '+esc(t.name)+'</span></div>'+
    '<div class="sc-body">'+
      '<div class="dm-sec-hint">Scrum-Master check-in KPIs from DX, GitHub, Bedrock and Jira. Data loads from connectors on the deployed vibe. '+(dmBase()?'':'<strong style="color:var(--amber)">Not on the deployed vibe — connector calls will fail here.</strong>')+'</div>'+
      // config
      '<details class="dm-cfg" '+(configured?'':'open')+'><summary>⚙ Configuration (per team)</summary>'+
        '<div class="dm-cfg-grid">'+
          '<label>DX team id<input id="dm-cfg-dxteam" type="text" value="'+escv(d.dxTeamId)+'" placeholder="e.g. 74"></label>'+
          '<label>Lookback months<input id="dm-cfg-months" type="number" min="1" max="24" value="'+escv(d.months)+'"></label>'+
          '<label>GitHub org(s) <span class="dm-sub">comma-sep</span><input id="dm-cfg-ghorgs" type="text" value="'+escv(d.ghOrgs)+'" placeholder="hudl, agyla"></label>'+
          '<label>GitHub handle<input id="dm-cfg-ghhandle" type="text" value="'+escv(d.ghHandle)+'" placeholder="your-github-login"></label>'+
          '<label>GitHub repos <span class="dm-sub">owner/repo, comma-sep</span><input id="dm-cfg-ghrepos" type="text" value="'+escv(d.ghRepos)+'" placeholder="hudl/thor, hudl/atlas"></label>'+
          '<label>JPD JQL <span class="dm-sub">outcomes</span><input id="dm-cfg-jpdjql" type="text" value="'+escv(d.jpdJql)+'" placeholder="project = CVDR AND issuetype = Commitment"></label>'+
        '</div>'+
        '<details class="dm-adv"><summary>Advanced: DX query</summary>'+
          '<div class="dm-sub" style="margin:6px 0">One query returns monthly <code>month, p50_days, p90_days, throughput</code>. Edit if your DX schema uses different table/column names.</div>'+
          '<textarea id="dm-cfg-sql" class="dm-sql" rows="12" spellcheck="false" oninput="var _d=dmCfg(); if(_d)_d.dxSqlCustom=true;">'+esc(d.dxSql)+'</textarea>'+
          '<div class="dm-cfg-btns"><button class="btn btn-ghost btn-sm" onclick="dmResetSql()">Reset to default</button> <button class="btn btn-ghost btn-sm" onclick="dmInspectSchema()">Inspect DX schema</button></div>'+
          '<div id="dm-schema-out"></div>'+
        '</details>'+
        '<div class="dm-cfg-btns"><button class="btn btn-primary btn-sm" onclick="dmSaveCfg()">Save &amp; refresh</button></div>'+
      '</details>'+
      '<div class="dm-toolbar"><button class="btn btn-primary btn-sm" onclick="dmRefreshAll()">↻ Refresh all</button> <span class="dm-sub">DX 60/hr · Bedrock 25/hr — refresh is manual on purpose.</span></div>'+
    '</div></div>'+
    // core metrics
    '<div class="sc" style="margin-bottom:16px"><div class="sc-bar"><span class="sc-badge b4">Predictability</span><span class="sc-title">PR Cycle Time &amp; Throughput</span></div>'+
      '<div class="sc-body"><div id="dm-core">'+(configured?'<div class="dm-hint">Click “Refresh all”.</div>':'<div class="dm-hint">Add your DX team id in config, then Refresh.</div>')+'</div>'+
      '<div id="dm-core-dbg" class="dm-sub" style="display:none;margin-top:6px">If DX errors, use “Inspect DX schema” in Advanced to fix the query.</div></div></div>'+
    // github live
    '<div class="sc" style="margin-bottom:16px"><div class="sc-bar"><span class="sc-badge b4">GitHub</span><span class="sc-title">Open PR review status</span> <button class="btn btn-ghost btn-sm" style="margin-left:auto" onclick="dmLoadGithub()">↻</button></div>'+
      '<div class="sc-body"><div id="dm-github"><div class="dm-hint">Set GitHub handle + org(s), then Refresh.</div></div>'+
      '<div id="dm-github-dbg" class="dm-sub" style="display:none;margin-top:6px">If this errors, the connector may expect a different body shape — tell me the error text and I\'ll adjust.</div></div></div>'+
    // AI
    '<div class="sc" style="margin-bottom:16px"><div class="sc-bar"><span class="sc-badge b4">AI</span><span class="sc-title">Narrative &amp; check-in draft</span></div>'+
      '<div class="sc-body"><div class="dm-toolbar"><button class="btn btn-outline btn-sm" onclick="dmBedrockRun(\'narrative\')">🤖 Read the trend</button> <button class="btn btn-outline btn-sm" onclick="dmBedrockRun(\'checkin\')">📝 Draft my check-in</button></div>'+
      '<div id="dm-ai-out"><div class="dm-hint">Generate a plain-English read of the trend, or a paste-ready Quantum check-in draft (uses the metrics above).</div></div></div></div>'+
    // outcomes
    '<div class="sc" style="margin-bottom:16px"><div class="sc-bar"><span class="sc-badge b4">Outcomes</span><span class="sc-title">JPD commitments &amp; key results</span> <button class="btn btn-ghost btn-sm" style="margin-left:auto" onclick="dmLoadOutcomes()">↻</button></div>'+
      '<div class="sc-body"><div id="dm-outcomes"><div class="dm-hint">Enter a JPD JQL in config, then Refresh.</div></div>'+
      '<div id="dm-outcomes-dbg" class="dm-sub" style="display:none;margin-top:6px">Needs the <code>jira-jpd-api</code> connector installed on this vibe.</div></div></div>';
  // restore cached core results instantly (then user can refresh)
  const cached=dmStore().core;
  if(cached && cached.length){ dmRenderCore(cached); }
  else if(typeof pGet==='function'){ try{ const c=await pGet(dmCacheKey()); if(c && c.series && c.series.length){ dmStore().core=c.series; dmRenderCore(c.series); } }catch(e){} }
  if(dmStore().openPrs) dmRenderGithub(dmStore().openPrs);
  if(dmStore().outcomes) dmRenderOutcomes(dmStore().outcomes);
}
