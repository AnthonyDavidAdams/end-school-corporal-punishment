// Static site generator for earthpilot.org/kids. Reads site/data/*.json (run build-site-data.mjs first),
// data/crdc/*/states.csv, templates/*.md. Writes site/index.html, site/state/<XX>/index.html, site/resources/index.html, site/contribute/index.html.
import { statSync, readFileSync, readdirSync, writeFileSync, mkdirSync, existsSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { certificateHtml, certifiable, FILING_CUTOFF } from "./certificate.mjs";
import { toll as buildToll } from "./toll.mjs";
import { connectSections, mdToHtml } from "./connect-page.mjs";
import { guideBody } from "./lib/after-a-paddling.mjs";
import { guideBody as christiansGuideBody } from "./lib/a-christians-guide.mjs";
// The shared <head>: canonical, icon, Open Graph, Twitter Card and the tracking tags are written in
// lib/head.mjs, so certificate.mjs and kit/build.sh put the same tags on their pages that this file does.
import { BASE, metaHead, trackingHead } from "./lib/head.mjs";
// A district's name becomes its certificate URL, so the rule has to be stable: the same district must
// get the same address on every rebuild or a printed link stops working.
const slug = (x) => String(x).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const site = join(root, "site");
const REPO = "https://github.com/AnthonyDavidAdams/end-school-corporal-punishment";
// The one address. Everything on the site that tells somebody where to point an agent uses this.
const MCP_URL = "https://escp-mcp-production.up.railway.app/mcp";
// One-click install links. Every client that has one takes a different shape, so they are derived from
// MCP_URL rather than written out: Claude prefills a dialog from query params, Cursor wants base64 JSON,
// VS Code wants URL-encoded JSON, and ChatGPT has nothing at all and gets the address to paste.
// Verified against live endpoints on 2026-09-24; each only prefills, the person still confirms.
const INSTALL = {
  claude: `https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=${encodeURIComponent("End School Corporal Punishment")}&connectorUrl=${encodeURIComponent(MCP_URL)}`,
  // Cursor's own deep link, which opens the app directly; the cursor.com page behind the old link needs
  // a signed-in browser and often just sits there, which is what "we clicked connect and nothing
  // happened" was.
  cursor: `cursor://anysphere.cursor-deeplink/mcp/install?name=escp&config=${encodeURIComponent(Buffer.from(JSON.stringify({ url: MCP_URL })).toString("base64"))}`,
  vscode: `https://vscode.dev/redirect/mcp/install?name=escp&config=${encodeURIComponent(JSON.stringify({ name: "escp", type: "http", url: MCP_URL }))}`,
};
const states = JSON.parse(readFileSync(join(site, "data/states.json"), "utf8"));
const districts = JSON.parse(readFileSync(join(site, "data/districts.json"), "utf8"));
const claims = JSON.parse(readFileSync(join(site, "data/claims.json"), "utf8"));
const summary = JSON.parse(readFileSync(join(site, "data/summary.json"), "utf8"));
// This file renders what the earlier build steps computed; it does not compute anything itself. Run
// standalone after the record changes and it will happily publish yesterday's headline figures, which
// is what happened on 2026-09-24: 141 findings merged and the site went out still saying 281 districts
// sourced. Nothing looked wrong, because a stale number looks exactly like a fresh one.
// Skipped inside `npm run build-site`, which regenerates the data first and then, in a later step,
// writes back into data/districts -- leaving summary.json looking eight seconds stale when it is not.
// The check exists for the standalone invocation, which is the one that actually publishes old numbers.
if (!process.env.ESCP_BUILT_DATA) {
  const newest = readdirSync(join(root, "data/districts")).map((f) => statSync(join(root, "data/districts", f)).mtimeMs);
  if (newest.length && Math.max(...newest) > statSync(join(site, "data/summary.json")).mtimeMs) {
    console.error("site/data/summary.json is older than data/districts/. Run `npm --prefix tools run build-site`, which regenerates the data before rendering it.");
    process.exit(1);
  }
}
const csv = t => { const [h, ...r] = t.trim().split(/\r?\n/).map(l => l.split(",")); return r.map(x => Object.fromEntries(h.map((k, i) => [k, x[i]]))); };

// Cache-busting for the assets the pages reference. Without this a returning visitor keeps running
// whatever JavaScript their browser cached last time: the HTML updates, the behaviour does not, and
// the two disagree in ways that look like the feature is simply broken. Hash is taken lazily because
// site.css is generated later in this same script.
const verCache = {};
const ver = (name) => {
  if (verCache[name]) return verCache[name];
  const f = join(site, name);
  // site.css is written in pieces through this script, after most pages reference it, so its hash
  // comes from its sources (this file and the coach stylesheet) rather than from the half-built output.
  const bytes = name === "site.css" ? Buffer.concat([readFileSync(fileURLToPath(import.meta.url)), readFileSync(join(root, "tools/coach/coach.css"))]) : existsSync(f) ? readFileSync(f) : null;
  const h = bytes ? createHash("sha1").update(bytes).digest("hex").slice(0, 8) : String(Date.now());
  return (verCache[name] = h);
};
const crdc = {};
for (const y of readdirSync(join(root, "data/crdc")).filter(f => /^\d{4}-\d{2}$/.test(f))) { const p = join(root, "data/crdc", y, "states.csv"); if (existsSync(p)) crdc[y] = csv(readFileSync(p, "utf8")); }
const national = csv(readFileSync(join(root, "data/crdc/national.csv"), "utf8"));

// How many districts each state has, from the federal district file. The site used to say "about
// 4,400 districts" as a flat assertion; it is 5,548, and on a project whose whole claim is that every
// figure is sourced, a rounded guess that is a thousand out is not a small thing. Derived here so it
// moves when the data does.
const leaCounts = Object.fromEntries(csv(readFileSync(join(root, "data/nces/lea-counts-2023-24.csv"), "utf8")).map(r => [r.state, Number(r.total)]));
const districtsIn = codes => codes.reduce((a, c) => a + (leaCounts[c] || 0), 0);
// ---- county map: parse the public-domain SVG once, build a per-state county SVG ----
const usSvg = readFileSync(join(site, "assets/us-map.svg"), "utf8");
const countyPaths = [...usSvg.matchAll(/<path class="county" data-fips="(\d+)" data-state="([A-Z]{2})" data-name="([^"]*)" d="([^"]*)"\/>/g)].map(m => ({ fips: m[1], state: m[2], name: m[3], d: m[4] }));
const statePaths = Object.fromEntries([...usSvg.matchAll(/<path class="state" id="state-([A-Z]{2})"[^>]*? d="([^"]*)">/g)].map(m => [m[1], m[2]]));
const bbox = ds => { let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity; for (const d of ds) for (const m of d.matchAll(/(-?\d+\.?\d*),(-?\d+\.?\d*)/g)) { const x = +m[1], y = +m[2]; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; } return [x0, y0, x1 - x0, y1 - y0]; };
const norm = c => String(c || "").toLowerCase().replace(/&amp;/g, "&").replace(/\s+(county|parish|borough|census area|municipality|city and borough)$/i, "").replace(/^st\.\s/, "st ").replace(/^saint\s/, "st ").replace(/[^a-z0-9 ]/g, "").trim();
const COUNTY_COLOR = { allows: "#9B2C2C", consent_required: "#C05621", silent: "#B5474A", bans: "#2D6A4F", unknown: "#B85C5C", none: "#C98383" };
function countyStatus(code, list) {
  const base = states[code].status;
  if (!list.length) return base === "banned" ? "bans" : base === "partial" ? "bans" : "state";
  // A county with both kinds is shown as both, not as its worst district.
  const permits = list.some(d => d.status === "allows" || d.status === "consent_required"), bansSome = list.some(d => d.status === "bans");
  if (permits && bansSome) return "mixed";
  if (list.some(d => d.status === "allows")) return "allows";
  if (list.some(d => d.status === "consent_required")) return "consent_required";
  // No written rule anywhere and the district reports using it: the practice runs on custom.
  if (list.some(d => d.status === "silent")) return "silent";
  if (list.every(d => d.status === "bans")) return "bans";
  return "unknown";
}
const CFILL = { allows: "#9B2C2C", consent_required: "#C05621", silent: "#B5474A", bans: "#2D6A4F", unknown: "#B0A8A0", state: "#C98383", mixed: "url(#mixed)" };
const CLBL = { mixed: "Mixed: some districts here prohibit it, some permit it", allows: "A district's policy allows it", consent_required: "Parental consent required", silent: "No written rule found; the district reports using it", bans: "Every sourced district prohibits it", unknown: "District policy not yet checked", state: "No district recorded yet: state law applies" };
function countyMap(code, ds) {
  const cps = countyPaths.filter(c => c.state === code); if (!cps.length) return "";
  const s = states[code];
  const byCounty = {}; for (const d of ds) { const k = norm(d.county); if (!k) continue; (byCounty[k] ||= []).push(d); }
  const [x, y, w, h] = bbox(cps.map(c => c.d)); const pad = Math.max(w, h) * 0.03; const sw = (Math.max(w, h) / 700).toFixed(2);
  const counts = {};
  const paths = cps.map(c => { const list = byCounty[norm(c.name)] || []; const st = countyStatus(code, list); counts[st] = (counts[st] || 0) + 1;
    const label = list.length ? list.map(d => `${d.name}: ${({ allows: "allows", bans: "prohibits", consent_required: "consent required", silent: "no written rule found; reports using it", unknown: "policy unknown" })[d.status]}`).join("<br>") : "No district recorded yet. State law applies. Help scan it.";
    return `<path d="${c.d}" fill="${CFILL[st]}" stroke="#fff" stroke-width="${sw}" data-county="${esc(c.name)}" data-status="${esc(CLBL[st])}" data-districts="${esc(label)}" data-key="${esc(norm(c.name))}" tabindex="0"><title>${esc(c.name)}</title></path>`; }).join("\n");
  return `<div class="mapbox"><div class="mapctl"><input id="dsearch" type="search" placeholder="Find a district or county" aria-label="Find a district or county"><label class="dlines"><input type="checkbox" id="dlines" checked> Show districts (off: counties only)</label>
<span class="meta">${esc(s.name)} has ${leaCounts[code] ? n(leaCounts[code]) : "many"} school districts in ${cps.length} counties. Each district is drawn in the colour of its own policy; hover one for its name and rule, click to jump to its row. Counties show through where no district is recorded yet.</span></div>
<script>window.__dstatus=${JSON.stringify(Object.fromEntries(ds.filter(d => d.nces_id).map(d => [String(d.nces_id), [d.status || "unknown", d.name]])))};</script>
<svg viewBox="${(x - pad).toFixed(1)} ${(y - pad).toFixed(1)} ${(w + 2 * pad).toFixed(1)} ${(h + 2 * pad).toFixed(1)}" class="countymap" data-state="${code}" role="img" aria-label="School districts colored by their corporal punishment policy, over county outlines">
<defs><pattern id="mixed" patternUnits="userSpaceOnUse" width="${(Math.max(w, h) / 60).toFixed(2)}" height="${(Math.max(w, h) / 60).toFixed(2)}" patternTransform="rotate(45)"><rect width="${(Math.max(w, h) / 60).toFixed(2)}" height="${(Math.max(w, h) / 60).toFixed(2)}" fill="#2D6A4F"/><rect width="${(Math.max(w, h) / 120).toFixed(2)}" height="${(Math.max(w, h) / 60).toFixed(2)}" fill="#9B2C2C"/></pattern></defs>
${paths}
<path d="${statePaths[code]}" fill="none" stroke="#0D132D" stroke-width="${(Math.max(w, h) / 450).toFixed(2)}" pointer-events="none"/>
</svg><div class="tip" id="ctip"></div>
<div class="legend">${Object.keys(CLBL).filter(k => counts[k]).map(k => `<span><i style="background:${k === "mixed" ? "repeating-linear-gradient(45deg,#2D6A4F 0 3px,#9B2C2C 3px 6px)" : CFILL[k]}"></i>${CLBL[k]} (${counts[k]})</span>`).join("")}</div></div>
<p class="meta" id="county-live-note"></p>
<p class="meta">The map is counties, and most counties hold several districts: green when every recorded district prohibits it, striped when some prohibit and some permit, red when a district permits it. The table below is district by district. Counties take the state's status unless a recorded district differs. Boundaries: US Census Bureau (public domain). District policies with a source link are verified; the rest were carried over from the original map and are being re-checked.</p>
<script>(function(){const tip=document.getElementById("ctip"),box=document.querySelector(".mapbox"),svg=document.querySelector(".countymap");if(!svg)return;
// The state outline is drawn after the counties, so a highlight painted on a county is cut across by
// it. This group is appended after everything, and every highlight goes here.
const NS="http://www.w3.org/2000/svg";
const distLayer=document.createElementNS(NS,"g");distLayer.id="district-layer";distLayer.setAttribute("pointer-events","none");svg.append(distLayer);
const liveLayer=document.createElementNS(NS,"g");liveLayer.id="county-live-layer";liveLayer.setAttribute("pointer-events","none");
const layer=document.createElementNS(NS,"g");layer.id="county-hover-layer";layer.setAttribute("pointer-events","none");
svg.append(liveLayer,layer);
const trace=p=>{layer.textContent="";const r=document.createElementNS(NS,"path");r.setAttribute("d",p.getAttribute("d"));r.setAttribute("fill","rgba(255,255,255,.32)");r.setAttribute("stroke","#0D132D");r.setAttribute("stroke-width","2");r.setAttribute("stroke-linejoin","round");r.setAttribute("vector-effect","non-scaling-stroke");layer.append(r);};
const clear=()=>{layer.textContent="";tip.style.display="none";};
svg.querySelectorAll("path[data-county]").forEach(p=>{const show=e=>{trace(p);tip.innerHTML="<b>"+p.dataset.county+"</b><span class=st>"+p.dataset.status+"</span><br>"+p.dataset.districts;tip.style.display="block";if(e&&e.clientX){const r=box.getBoundingClientRect();tip.style.left=Math.min(e.clientX-r.left+14,r.width-330)+"px";tip.style.top=(e.clientY-r.top+14)+"px";}};
p.addEventListener("mousemove",show);p.addEventListener("focus",show);p.addEventListener("mouseleave",clear);p.addEventListener("blur",clear);
p.addEventListener("click",()=>{const row=document.querySelector('tr[data-key="'+p.dataset.key+'"]');if(row){row.scrollIntoView({behavior:"smooth",block:"center"});row.classList.add("hl");setTimeout(()=>row.classList.remove("hl"),2500);}});});
// District borders are a separate, sizeable file, so they load on their own and only once. The state
// outline and the county fills are already here; this is the layer that shows the unit policy is
// actually set in.
const dbox=document.getElementById("dlines");
// Districts, coloured by their own policy. Counties stay underneath as the base map.
(async()=>{try{const r=await fetch("/kids/data/districts/shapes-"+svg.dataset.state+".json");if(!r.ok)return;const j=await r.json();const st=window.__dstatus||{};
const FILL={allows:"#9B2C2C",consent_required:"#C05621",silent:"#B5474A",bans:"#2D6A4F",unknown:"#B0A8A0"};const LBL={allows:"permits it",consent_required:"permits it with a parent's consent",silent:"no written rule found",bans:"prohibits it",unknown:"policy not read yet"};
const layer=document.createElementNS(NS,"g");layer.setAttribute("class","district-fills");
for(const [id,d] of Object.entries(j.shapes)){const [status,name]=st[id]||["unknown",id];const p=document.createElementNS(NS,"path");p.setAttribute("d",d);p.setAttribute("fill",FILL[status]||FILL.unknown);p.setAttribute("fill-opacity","0.92");p.setAttribute("stroke","#fff");p.setAttribute("stroke-width",(parseFloat(svg.viewBox.baseVal.width)/900).toFixed(2));p.dataset.district=name;p.dataset.status=LBL[status]||status;p.setAttribute("tabindex","0");layer.append(p);}
const under=document.getElementById("district-layer")||svg.querySelector("path[pointer-events=none]");svg.insertBefore(layer,under||null);
const on=!dbox||dbox.checked;layer.style.display=on?"":"none";for(const c of svg.querySelectorAll("path[data-county]")){c.setAttribute("fill-opacity",on?"0.35":"1");}
const show=(e,p)=>{tip.innerHTML="<b>"+p.dataset.district+"</b><br>"+p.dataset.status;tip.style.display="block";const b=box.getBoundingClientRect();tip.style.left=(e.clientX-b.left+12)+"px";tip.style.top=(e.clientY-b.top+12)+"px";};
layer.addEventListener("mousemove",e=>{const p=e.target.closest("path");if(p)show(e,p);});layer.addEventListener("mouseleave",()=>{tip.style.display="none";});
layer.addEventListener("click",e=>{const p=e.target.closest("path");if(!p)return;const row=[...document.querySelectorAll("table tr")].find(tr=>tr.textContent.toLowerCase().includes(p.dataset.district.toLowerCase()));if(row){row.scrollIntoView({behavior:"smooth",block:"center"});row.style.outline="2px solid #B7791F";setTimeout(()=>row.style.outline="",2500);}});
const counts={};for(const id of Object.keys(j.shapes)){const k=(st[id]||["unknown"])[0];counts[k]=(counts[k]||0)+1;}
const leg=document.querySelector(".mapbox .legend");if(leg){const L={bans:"District prohibits it",consent_required:"Permits it with a parent's consent",allows:"District permits it",silent:"No written rule found",unknown:"Policy not read yet"};leg.innerHTML=["bans","consent_required","allows","silent","unknown"].filter(k=>counts[k]).map(k=>'<span><i style="background:'+FILL[k]+'"></i>'+L[k]+' ('+counts[k]+')</span>').join("");}
const note=document.getElementById("county-live-note");if(note)note.textContent=j.count+" school districts drawn from US Census Bureau boundaries.";
}catch(e){}})();
let dloaded=false;
const showLines=on=>{distLayer.style.display=on?"":"none";const f=svg.querySelector(".district-fills");if(f)f.style.display=on?"":"none";for(const c of svg.querySelectorAll("path[data-county]"))c.setAttribute("fill-opacity",on?"0.35":"1");};
const loadLines=async()=>{if(dloaded)return;dloaded=true;
  try{const r=await fetch("/kids/data/districts/districts-"+svg.dataset.state+".json");if(!r.ok)return;const j=await r.json();
    const pth=document.createElementNS(NS,"path");pth.setAttribute("d",j.d);pth.setAttribute("class","district-lines");pth.setAttribute("fill","none");distLayer.append(pth);
    const note=document.querySelector(".dlines");if(note&&j.districts)note.title=j.districts+" school districts, US Census Bureau boundaries";
  }catch(e){}};
if(dbox){
  let want=true;try{want=localStorage.getItem("escp-dlines")!=="off";}catch(e){}
  dbox.checked=want;showLines(want);if(want)loadLines();
  dbox.addEventListener("change",()=>{const on=dbox.checked;try{localStorage.setItem("escp-dlines",on?"on":"off");}catch(e){}if(on)loadLines();showLines(on);});
}
const q=document.getElementById("dsearch");if(q){q.addEventListener("input",()=>{const v=q.value.trim().toLowerCase();document.querySelectorAll("tr[data-key]").forEach(r=>{r.style.display=!v||r.textContent.toLowerCase().includes(v)?"":"none";});svg.querySelectorAll("path[data-county]").forEach(p=>{p.style.opacity=!v||p.dataset.county.toLowerCase().includes(v)||p.dataset.districts.toLowerCase().includes(v)?"1":".25";});});}})();</script>`;
}
const esc = s => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const n = v => v == null || v === "" ? "" : Number(v).toLocaleString("en-US");
const LABEL = { banned: "Prohibited in public schools", partial: "Legal, but no district uses it", legal: "Legal in public schools" };
const COLOR = { banned: "#2D6A4F", partial: "#C05621", legal: "#9B2C2C" };
const claim = id => claims.find(c => c.id === id);
const md = t => esc(t).replace(/\*\*(.+?)\*\*/g, "<b>$1</b>").replace(/`(.+?)`/g, "<code>$1</code>");

// trackingHead() lives in lib/head.mjs (imported above) and reads data/site/tracking.json there.
// Every path handed to shell() is collected here; the live board, the kit, the share page and the
// certificates add their own. sitemap.xml is written from this set at the end of the build.
const PAGES = new Set();
function shell({ title, description, path, body, image = `${BASE}/assets/og-image.png`, extraHead = "", app = false }) {
  PAGES.add(path);
  extraHead = trackingHead() + extraHead;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${metaHead({ title, description, path, image })}
<link rel="stylesheet" href="/kids/site.css?v=${ver("site.css")}">\n<script>document.addEventListener("click",function(e){var a=e.target.closest("a[href]");if(!a)return;var h=a.getAttribute("href")||"";if(/^(https?:)?\\/\\//.test(h)&&a.hostname!==location.hostname){a.target="_blank";a.rel="noopener";}});</script>\n<script defer src="/kids/news.js?v=${ver("news.js")}"></script>\n<script defer src="/kids/activity.js?v=${ver("activity.js")}"></script>
${extraHead}
</head>
${app ? `<body class="app">${body}</body></html>` : ""}
${app ? "" : `<body>
<header class="top"><div class="wrap">
  <a class="wordmark" href="/kids/"><img src="/kids/assets/earthpilot.png" alt="" width="30" height="30" class="epmark">End School <span>Corporal Punishment</span></a>
  <nav><a href="/kids/">Map</a><a href="/kids/live/">Live</a><a href="/kids/act/">Act</a><a href="/kids/coach/">Coach</a><a href="/kids/connect/">Connect</a><a href="/kids/resources/">Facts</a><a href="/kids/share/">Share</a></nav>
</div></header>
${body.startsWith("<section class=\"hero\">") ? body.slice(0, body.indexOf("</section>") + 10) : ""}
<main class="wrap">
${body.startsWith("<section class=\"hero\">") ? body.slice(body.indexOf("</section>") + 10) : body}
</main>
<footer class="wrap foot">
  <p class="footnav"><a href="/kids/crew/">The crew</a> · <a href="/kids/privacy/">Privacy</a> · <a href="/kids/timeline/">The map moving</a> · <a href="/kids/stopped/">Districts that stopped</a> · <a href="/kids/worklist/">Worklist</a> · <a href="/kids/contribute/">Bring an agent</a> · <a href="/kids/ops/">Status</a> · <a href="${REPO}" rel="noopener">GitHub</a></p>
  <p>End School Corporal Punishment™ is an open project of <a href="https://earthpilot.ai">EarthPilot</a>. Every figure on this site is a file in the <a href="${REPO}/tree/main/facts/claims">claims registry</a> with its source and verification date; data generated ${summary.generated}. Content CC BY 4.0, code MIT. Map boundaries: US Census Bureau (public domain).</p>
  <p>No student is named on this site. Officials' public positions are documented; their private lives are not.</p>
  <p class="builtwith"><img src="/kids/assets/earthpilot.png" alt="" width="26" height="26">
    <span>Created with <a href="https://github.com/AnthonyDavidAdams/groundcrew" rel="noopener">Ground Crew</a> &mdash; an open protocol for pointing many agents at one public problem.
    Ground Crew is part of <a href="https://earthpilot.ai">EarthPilot</a>: mission support for Spaceship Earth.</span></p>
</footer>
</body>
</html>`}`;
}

// ---------- CSS ----------
writeFileSync(join(site, "site.css"), `
/* The live board, as a command centre. Sized for a projector at the back of a room: the toll carries
   the stakes, the globe carries the swarm, and every panel is the same dark card so the eye reads it
   as one instrument rather than a page of widgets. */
.cc { max-width:1640px; margin:0 auto; padding:0 16px 28px; color:#F4F1E8; }
.cc a { color:#7CE0A8; }
.ccbar { display:flex; align-items:center; flex-wrap:wrap; gap:14px; background:#0D132D; border:1px solid rgba(124,224,168,.18);
         border-radius:12px; padding:12px 18px; margin:14px 0; }
.ccbar img { width:44px; height:44px; border-radius:50%; flex:0 0 auto; }
.ccid b { display:block; font:700 13px/1.2 ui-monospace,SFMono-Regular,Menlo,monospace; letter-spacing:.22em; color:#7CE0A8; }
.ccid span { display:block; font-size:13px; color:#9AA6C4; margin-top:3px; }
.ccstatus { margin-left:auto; display:flex; align-items:center; gap:10px;
            font:600 12px/1 ui-monospace,SFMono-Regular,Menlo,monospace; letter-spacing:.14em; color:#9AA6C4; }
.ccstatus i { width:9px; height:9px; border-radius:50%; background:#5E6A8A; box-shadow:0 0 0 0 rgba(124,224,168,.6); }
.ccstatus.on i { background:#7CE0A8; animation:ccpulse 2s ease-out infinite; }
.ccstatus.off i { background:#9B2C2C; }
@keyframes ccpulse { 0% { box-shadow:0 0 0 0 rgba(124,224,168,.55); } 100% { box-shadow:0 0 0 12px rgba(124,224,168,0); } }
.ccstatus time { color:#C9A227; font-variant-numeric:tabular-nums; }

/* The toll. Two numbers large enough to be the point of the room, then the working figures under them. */
.toll { display:grid; grid-template-columns:1fr 1fr; gap:14px; margin-bottom:14px; }
.toll > div { background:#0D132D; border-radius:12px; padding:20px 22px; border-left:4px solid #9B2C2C; }
.toll > div.floor { border-left-color:#C9A227; }
.toll label { display:block; font:600 12px/1 ui-monospace,SFMono-Regular,Menlo,monospace; letter-spacing:.16em;
              text-transform:uppercase; color:#9AA6C4; }
.toll b { display:block; font-size:clamp(40px,5.2vw,68px); font-weight:700; color:#F4F1E8;
          font-variant-numeric:tabular-nums; line-height:1.02; margin:8px 0 6px; }
.toll .floor b { color:#C9A227; }
.toll p { margin:0; font-size:13px; color:#9AA6C4; line-height:1.5; }
.toll .pre { font:600 12px/1 ui-monospace,SFMono-Regular,Menlo,monospace; letter-spacing:.16em; color:#C9A227; }

.livehead { display:grid; grid-template-columns:repeat(7,1fr); gap:10px; margin-bottom:14px; }
.livehead div { background:#0D132D; border-radius:12px; padding:14px 16px; }
.livehead span { display:block; font-size:30px; font-weight:700; color:#7CE0A8; font-variant-numeric:tabular-nums; line-height:1.05; }
.livehead label { display:block; font-size:11px; letter-spacing:.09em; text-transform:uppercase; color:#9AA6C4; margin-top:6px; line-height:1.35; }

.liveboard { display:grid; grid-template-columns:1fr 340px; gap:14px; align-items:start; }
.livepanes { display:grid; grid-template-columns:1.25fr 1fr; gap:14px; align-items:start; }
/* The globe is square and the overlay sits on top of it, so the pane has to be the positioning root. */
.globewrap { position:relative; }
.globe { background:#080D1F; border-radius:12px; padding:6px; display:flex; align-items:center; justify-content:center; }
.globe svg { width:100%; max-height:52vh; height:auto; display:block; }
/* The readout over the globe: a line of what the crew is doing, typed out and left to decay like
   phosphor. Text, not decoration, so a projector at the back of the room can still read it. */
.gterm { position:absolute; left:14px; right:14px; bottom:12px; pointer-events:none;
         font:500 13px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace; letter-spacing:.02em;
         text-shadow:0 0 12px rgba(124,224,168,.45); }
.gterm p { margin:0; color:#7CE0A8; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;
           transition:opacity .9s linear, color .9s linear; }
.gterm p.d1 { opacity:.62; color:#5FBF8C; } .gterm p.d2 { opacity:.38; color:#4C9E74; }
.gterm p.d3 { opacity:.20; color:#3E7F5E; } .gterm p.d4 { opacity:.09; color:#356B50; }
.gterm .cur { display:inline-block; width:.55em; background:#7CE0A8; animation:ccblink 1.05s steps(1) infinite; }
@keyframes ccblink { 50% { opacity:0; } }
@media (prefers-reduced-motion:reduce) { .gterm .cur { animation:none; } .ccstatus.on i { animation:none; } }

.livemap { background:#0D132D; border-radius:12px; padding:10px; display:flex; align-items:center; }
.livemap svg { width:100%; height:auto; display:block; }
.ccpanel { background:#0D132D; border-radius:12px; padding:14px 16px; min-width:0; }
.ccpanel h2 { margin:0 0 6px; }
.liveside h2, .ccpanel h2 { font:600 12px/1 ui-monospace,SFMono-Regular,Menlo,monospace; letter-spacing:.16em;
               text-transform:uppercase; color:#9AA6C4; margin:0 0 8px; }
.liveside h2 + ul { margin:0 0 20px; }
.crewlist, .ticker { list-style:none; padding:0; margin:0; }
.crewlist li { background:#0D132D; border-radius:10px; padding:10px 12px; margin-bottom:8px; font-size:15px; color:#F4F1E8; }
.crewlist li b { display:block; color:#C9A227; }
.crewlist li span { color:#9AA6C4; font-size:13px; }
.ticker li { font-size:14px; line-height:1.4; padding:8px 0; border-bottom:1px solid rgba(255,255,255,.08); }
.ticker li .meta { display:block; font-size:12px; color:#9AA6C4; }
.ticker li.fresh { animation:flash 2.5s ease-out; }
@keyframes flash { from { background:rgba(124,224,168,.22); } to { background:transparent; } }
.k { display:inline-block; font-size:11px; letter-spacing:.06em; text-transform:uppercase; padding:2px 7px; border-radius:99px; margin-right:8px; background:#1B2340; color:#9AA6C4; }
.k-added, .k-approved { background:#12331F; color:#7CE0A8; }
.k-claimed { background:#33290F; color:#C9A227; }
.k-machine { background:#1A2E46; color:#7FB3D5; letter-spacing:.08em; }
.rep { color:#C9A227; font-weight:600; font-size:12px; }
/* Headlines, in the same card as everything else. They are not verified facts and the list says so. */
.cc #news { list-style:none; padding:0; margin:0; }
.cc #news li { display:flex; gap:9px; align-items:flex-start; padding:8px 0; border-bottom:1px solid rgba(255,255,255,.08); font-size:13px; line-height:1.4; }
.cc #news a { color:#F4F1E8; text-decoration:none; }
.cc #news a:hover { color:#7CE0A8; text-decoration:underline; }
.cc #news .nthumb { flex:0 0 22px; }
.cc #news .nthumb img { width:22px; height:22px; border-radius:4px; display:block; }
.cc #news .meta { display:block; color:#9AA6C4; font-size:11px; margin-top:2px; }
.livefoot { color:#9AA6C4; font-size:13px; margin-top:16px; line-height:1.6; }
.livefoot b { color:#7CE0A8; }
@media (max-width:1240px) { .livehead { grid-template-columns:repeat(3,1fr); } }
@media (max-width:1100px) { .livepanes { grid-template-columns:1fr; } }
@media (max-width:1000px) { .liveboard { grid-template-columns:1fr; } .toll { grid-template-columns:1fr; }
  .livehead { grid-template-columns:repeat(2,1fr); } }

/* Connect page: one address to read out loud, then a procedure per client. */
.copywrap { position:relative; margin:1rem 0; }
.copywrap pre { margin:0; padding:1rem 5.5rem 1rem 1rem; overflow-x:auto; }
/* A command block, dark by design. The inline-code chip is meant for a word inside a sentence on a
   light page; inside a dark block it paints a pale rectangle under pale text and the text disappears.
   Anywhere code sits on dark, it carries no chip of its own and takes the block's colours. */
.cmd { background:var(--navy-dark); color:#EAF7EF; border:1px solid rgba(255,255,255,.14); }
.cmd code, .hero pre code { background:none; padding:0; color:inherit; font-size:inherit; }
.copywrap pre.big { font-size:1.15rem; font-weight:600; letter-spacing:.01em; }
/* Same problem in running text on the dark hero: a light chip under light type. */
.hero code { background:rgba(255,255,255,.14); color:#EAF7EF; }
.copybtn { position:absolute; top:.6rem; right:.6rem; border:1px solid rgba(255,255,255,.3); background:rgba(255,255,255,.1);
           color:#EAF7EF; border-radius:6px; padding:.4rem .75rem; font:600 .8rem/1 var(--sans); cursor:pointer; }
.copybtn:hover { border-color:#B7F7CE; color:#B7F7CE; background:rgba(255,255,255,.18); }
.installrow { display:flex; flex-wrap:wrap; gap:.6rem; margin:1.4rem 0 .8rem; }
.install { display:inline-flex; align-items:center; gap:.4rem; border:1px solid var(--rule); border-radius:8px;
           padding:.7rem 1.1rem; text-decoration:none; font-weight:600; background:var(--card); }
.install:hover { border-color:var(--green); color:var(--green); }
.install.claude { background:var(--navy-dark); color:#EAF7EF; border-color:transparent; }
.install.claude:hover { color:#B7F7CE; border-color:#B7F7CE; }
.installnote { color:var(--muted); font-size:.9rem; margin:.2rem 0 .6rem; }
.clientjump { display:flex; flex-wrap:wrap; gap:.5rem; margin:1.6rem 0 .5rem; }
.clientjump a { border:1px solid var(--rule); border-radius:99px; padding:.4rem .85rem; font-size:.9rem; text-decoration:none; }
.clientjump a:hover { border-color:var(--green); }
.client { border-top:1px solid var(--rule); padding-top:1.2rem; margin-top:1.6rem; scroll-margin-top:1rem; }
.client h2 { margin:0 0 .6rem; }
.client ol, .client ul { margin:.6rem 0; padding-left:1.3rem; }
.client li { margin:.35rem 0; line-height:1.55; }

.roster { display:grid; grid-template-columns:repeat(auto-fill,minmax(220px,1fr)); gap:18px; margin:16px 0 8px; }
.roster figure { margin:0; text-align:center; }
.roster img { width:100%; aspect-ratio:1; border-radius:10px; display:block; background:#101A3D; }
.roster figcaption { font-size:14px; margin-top:8px; line-height:1.45; }
.roster .tier { color:#2D6A4F; font-weight:600; }
@media (prefers-color-scheme:dark) { .roster .tier { color:#7CE0A8; } }

/* The contribute page leads with the command, then shows one real district going through the whole
   pipeline, because "bring an agent" is accurate and tells you nothing. */
.herocmd { display:inline-block; margin:18px auto 0; padding:14px 22px; border-radius:8px;
           background:rgba(0,0,0,.28); border:1px solid rgba(255,255,255,.18); color:#B7F7CE;
           font-size:18px; text-align:left; }
.hero .copywrap { max-width:640px; margin:18px auto 0; }
.hero .herocmd { padding:16px 92px 16px 22px; font-size:19px; font-weight:600; }
.hero .copybtn { top:50%; transform:translateY(-50%); right:12px; }
.herohow { margin:14px 0 0; font-size:15px; opacity:.92; }
.herohow a { display:block; margin-top:4px; }
ol.walk { margin:0 0 6px; padding-left:22px; }
ol.walk li { margin:0 0 14px; line-height:1.6; }
ol.walk q { display:block; margin:8px 0 0; padding:10px 14px; border-left:3px solid #2D6A4F;
            font-style:italic; quotes:none; }

/* The animated map. The controls sit above the map so a thumb on a phone is not covering the thing it
   is scrubbing. */
.tl { margin:18px 0 8px; }
.tlbar { display:flex; align-items:center; gap:14px; margin-bottom:10px; }
.tlplay { font:inherit; font-size:15px; padding:8px 20px; border:0; border-radius:6px; cursor:pointer;
          background:#0D132D; color:#fff; min-width:92px; }
.tlyear { font-variant-numeric:tabular-nums; font-size:28px; font-weight:700; min-width:3.1em; }
.tlbar input[type=range] { flex:1; accent-color:#2D6A4F; height:26px; }
.tlmap { background:#0D132D; border-radius:10px; padding:8px; }
.tlmap svg { width:100%; height:auto; display:block; }
.tlcap { min-height:3.2em; margin:12px 0 0; font-size:15px; line-height:1.5; }
.tlcap .hl { color:#2D6A4F; font-weight:600; }
.tlcap .ms { color:#6B5B2E; font-style:italic; }
.tlcap .und { color:#5E6A8A; }
@media (prefers-color-scheme:dark) { .tlcap .und { color:#9AA6C4; } }
.tlcap .ms a { color:inherit; }
@media (prefers-color-scheme:dark) { .tlcap .ms { color:#C9A227; } }
@media (prefers-color-scheme:dark) { .tlcap .hl { color:#7CE0A8; } }
@media (max-width:640px) { .tlbar { flex-wrap:wrap; } .tlbar input[type=range] { flex-basis:100%; order:3; } .tlyear { font-size:22px; } }

@import url('https://fonts.googleapis.com/css2?family=Merriweather:wght@400;700;900&family=Source+Sans+3:wght@400;600;700&display=swap');
:root{--navy-dark:#0D132D;--navy:#151A30;--charcoal:#293340;--gray-pale:#D9DEE8;--gray-light:#E8ECF1;--gray-medium:#8B95A5;--ink:#0D132D;--muted:#5A6577;--bg:#F5F7FA;--card:#FFFFFF;--rule:#D9DEE8;--green:#2D6A4F;--green-dark:#1B4332;--red:#9B2C2C;--red-dark:#742A2A;--partial:#C05621;--gold:#B7791F;--serif:'Merriweather',Georgia,serif;--sans:'Source Sans 3','Source Sans Pro',-apple-system,system-ui,sans-serif;--radius:2px;--shadow:0 2px 8px rgba(0,0,0,.15)}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:18px/1.55 var(--sans)}
a{color:var(--navy-dark)}.wrap{max-width:1200px;margin:0 auto;padding:0 1.25rem}
.top{background:var(--navy-dark);color:#fff;border-bottom:3px solid var(--red)}.top .wrap{display:flex;align-items:center;justify-content:space-between;gap:1rem;padding:.85rem 1.25rem;flex-wrap:wrap}
.wordmark{display:inline-flex;align-items:center;gap:.5rem;font-family:var(--serif);font-weight:700;font-size:1.35rem;text-decoration:none;color:#fff;letter-spacing:.02em}.wordmark span{color:#fff}.epmark{width:30px;height:30px;border-radius:50%;flex:0 0 auto;display:block}/* The line every Ground Crew site carries: this crew owns the mission, the protocol is somebody else's. */.builtwith{display:flex;align-items:flex-start;gap:.6rem;margin-top:1rem;padding-top:.9rem;border-top:1px solid var(--rule)}.builtwith img{width:26px;height:26px;border-radius:50%;flex:0 0 auto;margin-top:.1rem}
.top nav{display:flex;gap:2rem;flex-wrap:wrap}.top nav a{text-decoration:none;color:var(--gray-pale);font-size:.85rem;font-weight:600;text-transform:uppercase;letter-spacing:.08em;border-bottom:2px solid transparent;padding-bottom:2px}.top nav a:hover{color:#fff;border-color:#fff}
img{max-width:100%;height:auto}pre,code{overflow-wrap:anywhere}main{overflow-x:hidden}.footnav{font-size:.85rem;color:var(--muted)}.footnav a{color:var(--muted)}
@media(max-width:700px){.top .wrap{padding:.6rem 1rem;gap:.5rem}.wordmark{font-size:1rem;gap:.4rem;white-space:nowrap}.wordmark span{display:none}.epmark{width:24px;height:24px}.top nav{gap:1rem;flex-wrap:nowrap;overflow-x:auto;white-space:nowrap;scrollbar-width:none;-webkit-overflow-scrolling:touch;width:100%;padding:.2rem 0 .3rem}.top nav::-webkit-scrollbar{display:none}.top nav a{font-size:.74rem;flex:0 0 auto}.hero{padding:1.6rem 1rem 1.4rem}.hero h1{font-size:1.7rem}.hero .lede{font-size:1rem}.wrap{padding:0 1rem}main table{display:block;overflow-x:auto;max-width:100%;font-size:.88rem}.states-list{columns:1}.lede{font-size:1.02rem}}
h1{font-family:var(--serif);font-weight:900;font-size:clamp(1.8rem,3.6vw,2.7rem);line-height:1.12;margin:1.6rem 0 .6rem}h2{font-family:var(--serif);font-size:1.45rem;margin:2.2rem 0 .7rem;color:var(--navy-dark)}h3{font-size:1.05rem;margin:1.3rem 0 .4rem;text-transform:uppercase;letter-spacing:.04em;color:var(--charcoal)}
.hero{background:var(--navy-dark);color:#fff;text-align:center;padding:2.5rem 1.25rem 2rem}.hero h1{color:#fff;margin:0 0 .5rem;font-size:clamp(1.9rem,3.8vw,2.6rem)}.hero .lede{color:var(--gray-pale);margin:0 auto;max-width:70ch}.hero .status{margin-top:.6rem}.hero .crumb{color:var(--gray-pale);font-size:.9rem;margin-bottom:.5rem}.hero .crumb a{color:#fff}
.lede{font-size:1.15rem;color:var(--muted);max-width:66ch;margin:0 0 1.4rem}
.layout{display:grid;grid-template-columns:1fr;gap:1rem}
.mapbox{background:var(--card);border:1px solid var(--rule);border-radius:var(--radius);box-shadow:var(--shadow);padding:.75rem;position:relative}
#map svg{width:100%;height:auto;display:block}.countymap{width:100%;height:auto;max-height:68vh;display:block;margin:0 auto}
/* A focusable SVG path gets a default focus ring drawn round its bounding box — a rectangle over
   the map. The county itself is traced instead, so the ring is not wanted. */
.countymap path[data-county]{cursor:pointer}
.countymap path[data-county]:focus{outline:none}
.countymap path[data-county]:focus-visible{outline:none}
.legend{display:flex;flex-wrap:wrap;gap:.6rem 1.4rem;font-size:.92rem;margin:.6rem 0 0;color:var(--charcoal)}.legend i{display:inline-block;width:14px;height:14px;border-radius:2px;margin-right:.45rem;vertical-align:-2px;border:1px solid rgba(0,0,0,.15)}
.tip{position:absolute;pointer-events:none;background:var(--navy-dark);color:#fff;padding:.55rem .75rem;border-radius:var(--radius);font-size:.9rem;line-height:1.35;max-width:320px;box-shadow:var(--shadow);display:none;z-index:5}.tip b{display:block;font-family:var(--serif);font-size:1rem;margin-bottom:.15rem}.tip .st{color:#D9DEE8}
.mapctl{display:flex;gap:.75rem;align-items:center;flex-wrap:wrap;margin:0 0 .5rem}/* text fields only: a checkbox in this bar must not inherit a 220px text-input box */
.mapctl select,.mapctl input[type=search],.mapctl input[type=text]{font:inherit;padding:.4rem .6rem;border:1px solid var(--gray-medium);border-radius:var(--radius);background:#fff;min-width:220px}
.card{background:var(--card);border:1px solid var(--rule);border-radius:var(--radius);padding:1.1rem 1.3rem;box-shadow:var(--shadow)}.card h2{margin-top:0;font-size:1.25rem}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:1rem;margin:1.5rem 0}.stat{background:var(--navy-dark);color:#fff;border-radius:var(--radius);padding:1rem 1.1rem}.stat b{display:block;font-family:var(--serif);font-size:2rem;line-height:1.1}.stat span{color:var(--gray-pale);font-size:.9rem}.stat.legal b{color:#E57373}.stat.banned b{color:#52B788}
.status{display:inline-block;padding:.25rem .7rem;border-radius:var(--radius);color:#fff;font-weight:700;font-size:.85rem;letter-spacing:.03em;text-transform:uppercase}.status.banned{background:var(--green)}.status.partial{background:var(--partial)}.status.legal{background:var(--red)}
table{border-collapse:collapse;width:100%;font-size:.95rem;background:var(--card)}th,td{text-align:left;padding:.55rem .7rem;border-bottom:1px solid var(--rule);vertical-align:top}th{background:var(--gray-light);font-weight:700}.tablewrap{overflow-x:auto;border:1px solid var(--rule);border-radius:var(--radius);box-shadow:var(--shadow)}
.pill{display:inline-block;padding:.1rem .5rem;border-radius:var(--radius);font-size:.85rem;font-weight:600}.pill.allows{background:#fecaca;color:#991b1b}.pill.bans{background:#bbf7d0;color:#166534}.pill.consent_required{background:#fef3c7;color:#92400e}.pill.unknown{background:#e5e7eb;color:#374151}.pill.silent{background:#fde2e2;color:#7f1d1d}
.meta{color:var(--muted);font-size:.88rem}.small{font-size:.9rem}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:1rem}
pre{background:#fff;border:1px solid var(--rule);border-radius:var(--radius);padding:1rem;white-space:pre-wrap;font:.85rem/1.5 ui-monospace,Menlo,monospace;overflow-x:auto}.copy{background:var(--navy-dark);color:#fff;border:0;border-radius:var(--radius);padding:.45rem .8rem;cursor:pointer;font:inherit;font-size:.9rem}
.btn{display:inline-block;background:var(--red);color:#fff;text-decoration:none;padding:.6rem 1rem;border-radius:var(--radius);font-weight:700}
.foot{border-top:1px solid var(--rule);margin-top:3rem;padding-top:1.2rem;padding-bottom:2rem;color:var(--muted);font-size:.88rem}
ul.claims li{margin:.5rem 0}.states-list{columns:3;column-gap:1.5rem;font-size:.95rem}@media(max-width:700px){.states-list{columns:2}}.states-list a{text-decoration:none}
code{background:var(--gray-light);padding:.05rem .3rem;border-radius:var(--radius);font-size:.9em}
.news{list-style:none;padding:0;margin:0}
.news li{display:flex;gap:.7rem;align-items:flex-start;padding:.55rem 0;border-bottom:1px solid var(--rule)}
.news li.meta{display:block}
.news a{text-decoration:none;font-weight:600;color:var(--navy-dark)}.news .meta{color:var(--muted)}
.news .nbody{flex:1;min-width:0}
.news .nbody .meta{display:block}
/* the publisher's mark; their initial shows through when they have no usable icon */
.nthumb{position:relative;flex:0 0 28px;width:28px;height:28px;border-radius:5px;background:var(--gray-light);border:1px solid var(--rule);overflow:hidden;margin-top:.15rem}
.nthumb::before{content:attr(data-letter);position:absolute;inset:0;display:flex;align-items:center;justify-content:center;font:700 .82rem/1 var(--sans);color:var(--muted)}
/* Hidden until it has actually loaded. A blank <img> sitting on a white background hides the
   letter behind it, so a publisher whose icon is slow or blocked shows an empty square rather
   than their initial — which is the case for about half of them from this host. */
.nthumb img{position:relative;width:100%;height:100%;object-fit:contain;display:block;opacity:0;transition:opacity .2s ease}
.nthumb img.ok{opacity:1;background:#fff}
tr.hl td{background:#fef3c7}
/* live contribution feed */
.live{background:var(--card);border:1px solid var(--rule);border-radius:var(--radius);padding:1.1rem 1.25rem;margin:1.6rem 0}
.live-head{display:flex;align-items:baseline;gap:.6rem;flex-wrap:wrap}
.live-head h2{margin:0;font-size:1.3rem}
.live-tag{display:inline-flex;align-items:center;gap:.4rem;font:700 .72rem/1 var(--sans);letter-spacing:.09em;text-transform:uppercase;color:var(--red)}
#live-dot{width:.5rem;height:.5rem;border-radius:50%;background:var(--red);display:inline-block}
#live-dot.beat{animation:livebeat 1.8s ease-out}
@keyframes livebeat{0%{box-shadow:0 0 0 0 rgba(155,44,44,.55)}100%{box-shadow:0 0 0 .7rem rgba(155,44,44,0)}}
.live .stats{margin:1.1rem 0 .2rem}
.live .stat b{font-size:1.75rem}
ul.feed{list-style:none;margin:.6rem 0 0;padding:0;border-top:1px solid var(--rule)}
ul.feed li{display:flex;gap:1rem;align-items:baseline;padding:.6rem 0;border-bottom:1px solid var(--gray-light);font-size:.95rem}
ul.feed .ev-when{flex:0 0 7.5rem;color:var(--muted);font-size:.82rem;font-variant-numeric:tabular-nums}
ul.feed .ev-what{flex:1;min-width:0}
ul.feed .ev-what strong{font-family:var(--serif);font-weight:700}
ul.feed .ev-verified .ev-what strong{color:var(--green-dark)}
ul.feed li.meta{display:block;color:var(--muted)}
path.state-active{stroke:#F6E05E !important;stroke-width:2.4 !important;filter:drop-shadow(0 0 3px rgba(246,224,94,.8))}
#live-map-note{color:var(--muted);font-size:.85rem;margin:.5rem 0 0}
/* counties somebody is working on right now, ringed over the settled record */
.county-live{stroke:#B7791F;stroke-width:2.2;vector-effect:non-scaling-stroke;stroke-linejoin:round}
/* school district borders: the unit policy is actually set in, over the county fills */
.district-lines{stroke:rgba(13,19,45,.75);stroke-width:.7;vector-effect:non-scaling-stroke;stroke-linejoin:round}
.dlines{display:inline-flex;align-items:center;gap:.35rem;font-size:.88rem;color:var(--charcoal);cursor:pointer;white-space:nowrap}
.dlines input{cursor:pointer}
.county-live-verified{stroke:#F6E05E}
#county-live-note{margin:.5rem 0 0}
#county-live-note .county-live-key{display:inline-block;width:.75rem;height:.75rem;border:2px solid #B7791F;border-radius:2px;margin-right:.4rem;vertical-align:-1px}
.ev-place{display:inline-flex;align-items:center;gap:.22rem;color:var(--muted);font-size:.82rem;white-space:nowrap}
.ev-place .pin{flex:none;opacity:.8}
/* social-proof toast */
/* The toast is a notification, not site chrome: a light card, deliberately unlike the navy header,
   and a fixed box so it never resizes as the text behind it changes. */
#live-toast{position:fixed;left:1rem;bottom:1rem;z-index:40;box-sizing:border-box;width:23.5rem;max-width:calc(100vw - 2rem);height:9rem;display:flex;gap:.8rem;align-items:center;background:var(--card);color:var(--ink);border:1px solid var(--rule);border-radius:14px;box-shadow:0 12px 32px rgba(13,19,45,.18);padding:.85rem;opacity:0;transform:translateY(.75rem);pointer-events:none;transition:opacity .35s ease,transform .35s ease}
#live-toast.show{opacity:1;transform:translateY(0);pointer-events:auto}
#live-toast .toast-x{position:absolute;top:.3rem;right:.45rem;background:none;border:0;color:var(--gray-medium);font-size:1.15rem;line-height:1;cursor:pointer;padding:.15rem .3rem}
#live-toast .toast-x:hover{color:var(--ink)}
#live-toast .toast-map{flex:0 0 7rem}
#live-toast .osm{position:relative;width:7rem;height:7rem;border-radius:10px;overflow:hidden;background:#dfe3e8;box-shadow:0 0 0 1px var(--rule)}
#live-toast .osm-world img{position:absolute;inset:0;width:100%;height:100%;display:block}
#live-toast .osm-pan{position:absolute;inset:0;will-change:transform}
#live-toast .osm-pan img{position:absolute;display:block;width:256px;height:256px;max-width:none}
#live-toast .osm-marker{position:absolute;left:50%;top:50%;width:11px;height:11px;margin:-5.5px 0 0 -5.5px;border-radius:50%;background:var(--red);border:2px solid #fff;box-shadow:0 0 0 1px rgba(13,19,45,.45),0 1px 3px rgba(0,0,0,.35)}
#live-toast .osm-credit{position:absolute;right:0;bottom:0;background:rgba(255,255,255,.85);color:var(--charcoal);font:600 8px/1.35 var(--sans);padding:0 3px;border-top-left-radius:4px;text-decoration:none}
#live-toast .osm-credit:hover{background:#fff;text-decoration:underline}
/* The body is the only flexible part, and it is clamped so a long district name cannot grow the box. */
#live-toast .toast-body{flex:1;min-width:0;display:flex;flex-direction:column;justify-content:center;gap:.35rem;height:100%}
#live-toast .toast-line{margin:0;font-size:.88rem;line-height:1.35;display:-webkit-box;-webkit-line-clamp:4;-webkit-box-orient:vertical;line-clamp:4;overflow:hidden}
#live-toast .toast-line strong{font-family:var(--serif);font-weight:700;color:var(--navy-dark)}
#live-toast .toast-foot{display:flex;align-items:center;justify-content:space-between;gap:.5rem;margin:0}
#live-toast .ev-place{color:var(--muted);font-size:.76rem;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#live-toast .toast-when{color:var(--muted);font-size:.76rem;flex:none}
#live-toast .toast-cta{display:inline-block;color:var(--red-dark);font-weight:700;font-size:.8rem;text-decoration:none;border-bottom:1px solid rgba(155,44,44,.35);padding-bottom:.05rem;align-self:flex-start}
#live-toast .toast-cta:hover{border-bottom-color:var(--red-dark)}
@media(prefers-reduced-motion:reduce){#live-toast{transition:none}}
@media print{#live-toast{display:none}}
@media(max-width:560px){ul.feed li{flex-direction:column;gap:.1rem}ul.feed .ev-when{flex:none}}
`.trim());

// ---------- index ----------
const total2122 = claim("crdc-national-total-2021-22"), c2324 = claim("crdc-national-total-2023-24-computed"), top4 = claim("crdc-top-four-states-share-2021-22"), boys = claim("crdc-boys-share-2021-22"), black = claim("crdc-black-students-share-2021-22"), oecd = claim("intl-oecd-36-of-38");
const legalStates = Object.values(states).filter(s => s.status === "legal").sort((a, b) => a.name.localeCompare(b.name));
const partialStates = Object.values(states).filter(s => s.status === "partial");
const bannedStates = Object.values(states).filter(s => s.status === "banned").sort((a, b) => a.name.localeCompare(b.name));
const stateLink = s => `<a href="/kids/state/${s.code}/">${esc(s.name)}</a>`;
// The newest year in data/crdc/national.csv, and the four states with the most students struck in that
// year's states.csv. The description and the four-state tile are both written from these, so neither can
// fall a release behind the tiles beside them.
const latestNat = national.filter(r => Number(r.students) > 0).sort((a, b) => a.year.localeCompare(b.year)).at(-1);
const top4Latest = (crdc[latestNat.year] || []).slice().sort((a, b) => Number(b.students) - Number(a.students)).slice(0, 4);
const top4Share = top4Latest.length === 4 ? (100 * top4Latest.reduce((a, r) => a + Number(r.students), 0) / Number(latestNat.students)).toFixed(1) : null;
// Districts whose own written policy still permits it, with or without a parent's consent.
const stillAllow = Object.values(districts).flat().filter(d => d.status === "allows" || d.status === "consent_required").length;
writeFileSync(join(site, "index.html"), shell({
  title: "Where a teacher may still legally hit a student", path: "/",
  description: `The open map of corporal punishment in US public schools. In ${legalStates.length} states schools still use it; in ${partialStates.length} more it is legal but unused. ${n(latestNat.students)} students struck in ${latestNat.year}. Every figure sourced. Bring an agent and help end it.`,
  extraHead: `<script defer src="/kids/map.js?v=${ver("map.js")}"></script>`,
  body: `<section class="hero"><div class="wrap"><h1>Where a teacher may still legally hit a student</h1>
<p class="lede">In ${legalStates.length} states a public school employee may paddle a child as punishment, and does. In ${partialStates.length} more it is legal but no district uses it, though a few boards never took it off paper. Hover or tap a state. Every status links to its statute and every number to its source.</p></div></section>
<div class="mapbox"><div class="mapctl"><select id="jump" aria-label="Go to a state"><option value="">Go to a state…</option>${Object.values(states).sort((a, b) => a.name.localeCompare(b.name)).map(s => `<option value="${s.code}">${esc(s.name)}</option>`).join("")}</select><span class="meta">Hover a state for its status and numbers; click to open it. County lines show where district policies differ.</span></div>
<div id="map" aria-live="polite"></div><div class="tip" id="stip"></div><div class="legend" id="legend"></div></div>
<section class="live">
  <div class="live-head"><h2>Being worked on right now</h2><span class="live-tag"><span id="live-dot"></span>Live</span></div>
  <p class="meta">Anyone can point their own AI assistant at this project and it will be given a state, a set of districts, and the rules. Every record below was read out of a primary source by someone else's agent and checked against that source by the server. <a href="/kids/contribute/">Bring yours.</a></p>
  <div class="stats" id="live-stats"></div>
  <ul class="feed" id="live-feed"><li class="meta">Loading recent contributions…</li></ul>
  <p id="live-map-note"></p>
</section>
<h2>Latest news</h2>
<ul class="news" id="news" data-q="&quot;corporal punishment&quot; school"><li class="meta">Loading the latest coverage…</li></ul>
<div class="stats">
  <div class="stat"><b>${n(total2122.figure)}</b><span>students received corporal punishment in 2021-22, the newest year the Department of Education has analyzed</span></div>
  <div class="stat"><b>${n(c2324.figure)}</b><span>in 2023-24, computed by this project from the raw file released August 31, 2026</span></div>
  <div class="stat"><b>${top4Share || top4.figure}%</b><span>${top4Share ? `of the ${latestNat.year} total in four states: ${top4Latest.map(r => esc(states[r.state].name)).join(", ")}` : `of the ${esc(top4.as_of)} total in four states: Texas, Alabama, Mississippi, Arkansas`}</span></div>
  <div class="stat"><b>${Math.round(boys.figure)}%</b><span>boys. Black students are ${Math.round(black.figure)}% of those struck and 15% of enrollment</span></div>
  <div class="stat"><b>36 of 38</b><span>OECD countries prohibit it in schools. The exceptions: the United States and one Australian state</span></div>
</div>
<p class="meta">Sources: US Department of Education Civil Rights Data Collection; Global Initiative to End All Corporal Punishment of Children (March 2025). Counts are students, not incidents, self-reported by districts the Department says likely underreport. <a href="/kids/resources/#facts">All claims with sources.</a></p>
<h2>Still legal and in use</h2>
<p class="states-list">${legalStates.map(stateLink).join("<br>")}</p>
<h2>Legal, but no district uses it</h2>
<p>${partialStates.map(stateLink).join(", ")}. Kentucky reached zero through a 2022 state board regulation; North Carolina through twenty years of district-by-district work.</p>
<h2>How it ends</h2>
<div class="grid">
  <div class="card"><h2>If you are a parent</h2><p>In every state where this is legal you can refuse in writing. <a href="/kids/resources/#letters">The letter takes two minutes.</a> Districts change policy when the pile of refusals gets tall.</p></div>
  <div class="card"><h2>If you have an AI agent</h2><p>Most of the remaining work is reading district policy manuals and recording what they say, with sources. ${n(districtsIn([...legalStates, ...partialStates].map(x => x.code)))} districts in the ${legalStates.length + partialStates.length} states where it is not prohibited; ${summary.districts_sourced} sourced so far. <a href="/kids/contribute/">Install the skills and take a state</a>, or take one district off <a href="/kids/worklist/">the worklist</a>.</p></div>
  <div class="card"><h2>If you live in Arkansas, Tennessee, Alabama, Virginia or Delaware</h2><p>Those states answer public-records requests only from their own residents, and 43 Arkansas districts are missing from this record because of it. <a href="https://earthpilot.org/foia/">Lend your standing</a>: thirty seconds, one confirmation email, you are copied on everything.</p></div>
  <div class="card"><h2>If you have thirty seconds</h2><p>Post it where the parents and teachers of a paddling district actually are. <a href="/kids/share/">The share kit</a> has a post and an image for each audience, every figure sourced.</p></div>
  <div class="card"><h2>If you run a school</h2><p>A free, open ten-module curriculum for replacing corporal punishment, written for small schools with no behavior specialist. <a href="${REPO}/tree/main/training" rel="noopener">Read the training.</a></p></div>
</div>
<h2>Prohibited</h2>
<p class="states-list">${bannedStates.map(s => `${stateLink(s)}${s.year_banned ? ` <span class="meta">${s.year_banned}</span>` : ""}`).join("<br>")}</p>
`}));

// ---------- state pages ----------
for (const s of Object.values(states)) {
  const rows = Object.entries(crdc).map(([y, t]) => [y, t.find(r => r.state === s.code)]).filter(([, r]) => r);
  const ds = (districts[s.code] || []).slice().sort((a, b) => a.name.localeCompare(b.name));
  const legal = s.status !== "banned";
  const body = `<section class="hero"><div class="wrap"><p class="crumb"><a href="/kids/">Map</a> › ${esc(s.name)}</p>
<h1>${esc(s.name)}</h1>
<p><span class="status ${s.status}">${LABEL[s.status]}${s.year_banned ? ` since ${s.year_banned}` : ""}</span></p>
${s.notes ? `<p class="lede">${esc(s.notes)}</p>` : ""}</div></section>
<div class="grid">
<div class="card"><h2>The law</h2>
${s.statute ? `<p><b>${esc(s.statute)}</b>${s.statute_url ? ` <a href="${esc(s.statute_url)}" rel="noopener">text</a>` : ""}</p>` : `<p class="meta">Statute not yet verified against a primary source. <a href="${REPO}/blob/main/data/states/${s.code}.yaml">Help verify it.</a></p>`}
${s.private_schools_covered === true ? "<p>Private schools are also covered.</p>" : s.private_schools_covered === false ? "<p>Private schools are not covered.</p>" : ""}
${s.limits && s.limits.length ? `<h3>Limits</h3><ul>${s.limits.map(l => `<li>${esc(l)}</li>`).join("")}</ul>` : legal ? "<p>No statutory limits: no consent requirement, no disability exemption, no witness or record rules.</p>" : ""}
${s.bills && s.bills.length ? `<h3>Bills</h3><ul>${s.bills.map(b => `<li><b>${esc(b.number)}</b> (${esc(b.session)})${b.sponsor ? `, ${esc(b.sponsor)}` : ""}: ${esc(b.summary)} <span class="meta">${esc(b.status)}</span> <a href="${esc(b.url)}" rel="noopener">record</a></li>`).join("")}</ul>` : ""}
${s.sources && s.sources.length ? `<p class="meta">Sources: ${s.sources.map((u, i) => `<a href="${esc(u)}" rel="noopener">${i + 1}</a>`).join(" ")}${s.last_verified ? ` · verified ${s.last_verified}` : ""}</p>` : ""}
</div>
<div class="card"><h2>Students struck</h2>
${rows.length ? `<div class="tablewrap"><table><tr><th>Year</th><th>Students</th><th>Black</th><th>Boys</th><th>With disabilities</th><th>Per 1,000</th></tr>${rows.map(([y, r]) => `<tr><td>${y}</td><td>${n(r.students)}</td><td>${n(r.black)}</td><td>${n(r.boys)}</td><td>${n(r.with_disabilities)}</td><td>${r.per_1000_enrolled || ""}</td></tr>`).join("")}</table></div><p class="meta">US Department of Education Civil Rights Data Collection. Students, not incidents; 2023-24 computed by this project from the raw file. ${s.code === "NJ" ? "The 2023-24 New Jersey figure is an evident district reporting error." : ""}</p>` : `<p>No students reported in the federal collections since 2017-18.</p>`}
</div>
</div>
${legal ? `<h2>Counties</h2>
${countyMap(s.code, ds)}
<h2>Districts</h2>
<p class="meta">${ds.length} of ${n(leaCounts[s.code] || 0)} ${esc(s.name)} districts listed; <b>${ds.filter(d => d.source).length} checked against the district's own policy</b>. The rest are marked not checked: the pre-2026 map carried a status for them with no source, and the first ones re-checked in 2026 were wrong more often than not, so those values are shown only as a note and are not used to colour the map. <a href="/kids/contribute/">Help check this state.</a></p>
<p class="meta">"Struck 2023-24" is the district's own figure from its own Civil Rights Data Collection filing, joined by federal district id. A blank means the district is not among the ${n(832)} the collection names, which can mean it reported none or that it reported nothing at all &mdash; the public-use file does not distinguish the two, so no claim is made either way.</p>
${ds.length ? `<div class="tablewrap"><table><tr><th>District</th><th>County</th><th>Paddling</th><th>Struck 2023-24</th><th>Phones</th><th>AI</th><th>HS start</th><th>Source</th><th>Verified</th></tr>${ds.map(d => `<tr data-key="${esc(norm(d.county))}"><td>${esc(d.name)}</td><td>${esc(d.county || "")}</td><td><span class="pill ${d.status}">${{ allows: "Allows", bans: "Prohibits", consent_required: "Consent required", silent: "No written rule", unknown: "Not checked" }[d.status]}</span>${d.status === "unknown" && d.legacy_status ? `<br><span class="meta">old map said ${esc(d.legacy_status)}</span>` : ""}</td><td class="small">${d.crdc_students_latest === null || d.crdc_students_latest === undefined ? "" : n(d.crdc_students_latest)}</td><td class="small">${d.phone_policy ? ({ bell_to_bell_ban: "Bell-to-bell ban", classroom_ban: "Classroom ban", teacher_discretion: "Teacher discretion", allowed: "Allowed", unknown: "" })[d.phone_policy.status] : ""}</td><td class="small">${d.ai_policy ? ({ prohibited: "Prohibited", permitted_with_guidance: "Permitted with guidance", academic_integrity_only: "Cheating rule only", no_policy: "Silent", unknown: "" })[d.ai_policy.status] : ""}</td><td class="small">${d.start_times && d.start_times.high_school && d.start_times.high_school.start ? esc(d.start_times.high_school.start) : ""}</td><td>${d.source ? `<a href="${esc(d.source)}" rel="noopener">${esc(d.policy_code || "policy")}</a>${d.method ? ` <span class="meta" title="${esc({ vendor_model_policy: "The state association's model policy, which this board adopted; read from the vendor", vendor_manual: "The district's own manual on a policy vendor, read by policy code", searched_document: "A handbook or policy located by search or site walk and machine-read", agent_via_crew: "Read by a contributor's agent and submitted through the crew server, then verified and reviewed" }[d.method] || d.method)}">${{ vendor_model_policy: "model policy", vendor_manual: "own manual", searched_document: "found &amp; read", agent_via_crew: "via crew" }[d.method] || esc(d.method)}</span>` : ""}${d.archived_url ? ` <a class="meta" href="${esc(d.archived_url)}" rel="noopener">archive</a>` : ""}${d.document_text_path ? ` <a class="meta" href="${REPO}/blob/main/${esc(d.document_text_path)}" rel="noopener">text</a>` : ""}` : "<span class=\"meta\">none yet</span>"}</td><td class="meta">${d.last_verified || ""}</td></tr>`).join("")}</table></div>` : ""}` : ""}
<h2>In the news</h2>\n<ul class="news" id="news" data-q="${esc(`"corporal punishment" school ${s.name}`)}"><li class="meta">Loading the latest coverage…</li></ul>\n<h2>Do something</h2>
<div class="grid">
${["AR","TN","AL","VA","DE"].includes(s.code) ? `<div class="card"><h2>Lend your standing</h2><p>${esc(s.name)} answers public-records requests only from its own residents. If you live here, <a href="https://earthpilot.org/foia/">join the FOIA Request Exchange</a> and a request for a district's policy can be made in your name. You are copied on everything.</p></div>` : ""}
${legal ? `<div class="card"><h2>Parents</h2><p><a href="/kids/resources/#letters">File the written refusal</a> with your child's school. ${s.code === "LA" || s.code === "MO" || s.code === "FL" ? "In this state the school also needs your signed consent before any paddling." : "In this state the burden is on you to say no; the school must honor it."}</p></div>` : ""}
<div class="card"><h2>Everyone</h2><p><a href="/kids/resources/#letters">Write the board or your legislator</a> with the numbers above. The templates cite only verified facts.</p></div>
<div class="card"><h2>Agents</h2><p>Every district in this state needs a sourced policy entry. <a href="/kids/contribute/">The district scan takes about an hour per 40 districts.</a></p></div>
</div>`;
  mkdirSync(join(site, "state", s.code), { recursive: true });
  writeFileSync(join(site, "state", s.code, "index.html"), shell({ title: `${s.name}: corporal punishment in schools`, path: `/state/${s.code}/`, description: `${s.name}: ${LABEL[s.status].toLowerCase()}${s.year_banned ? ` since ${s.year_banned}` : ""}. ${rows.length ? `${n(rows[rows.length - 1][1].students)} students struck in ${rows[rows.length - 1][0]}.` : ""} Law, limits, bills, districts, sources.`, body }));
}

// ---------- resources ----------
const verified = claims.filter(c => c.status === "verified");
const groups = [["The numbers", ["crdc", "national"]], ["States and the law", ["law", "states"]], ["Campaigns that worked", ["campaign"]], ["The research", ["study", "harm"]], ["What works instead", ["alternatives"]], ["The rest of the world", ["international"]], ["Who has taken a position", ["organizations"]], ["Courts", ["courts", "litigation"]]];
const used = new Set();
const claimHtml = c => { used.add(c.id); const src = (c.sources || []).find(s => s.primary) || (c.sources || [])[0]; return `<li id="${esc(c.id)}">${esc(c.claim)} <span class="meta">${c.as_of ? `(${esc(c.as_of)}) ` : ""}${src ? `<a href="${esc(src.url)}" rel="noopener">source</a>` : ""} · <a href="${REPO}/blob/main/facts/claims/${c.id}.md">file</a></span></li>`; };
const facts = groups.map(([t, tags]) => { const cs = verified.filter(c => !used.has(c.id) && (c.tags || []).some(x => tags.includes(x))); return cs.length ? `<h3>${t}</h3><ul class="claims">${cs.map(claimHtml).join("")}</ul>` : ""; }).join("");
const templates = readdirSync(join(root, "templates")).filter(f => f.endsWith(".md")).map(f => { const t = readFileSync(join(root, "templates", f), "utf8"); const title = (t.match(/^# (.+)$/m) || [, f])[1]; const intro = t.split("```")[0].split("\n").slice(1).join(" ").trim(); const code = (t.match(/```\n([\s\S]*?)\n```/) || [, ""])[1]; return { f, title, intro, code }; });
writeFileSync(join(site, "resources", "index.html").replace(/resources\/index/, (mkdirSync(join(site, "resources"), { recursive: true }), "resources/index")), shell({
  title: "Facts and templates to end school corporal punishment", path: "/resources/",
  description: "Every verified fact about corporal punishment in US schools with its source, plus the model bill, district policy, board resolution, parent refusal letter, testimony and records-request templates.",
  extraHead: `<script>function copyT(b){navigator.clipboard.writeText(b.previousElementSibling.innerText).then(()=>{const t=b.innerText;b.innerText='Copied';setTimeout(()=>b.innerText=t,1500)})}</script>`,
  body: `<section class="hero"><div class="wrap"><h1>Facts and templates</h1>
<p class="lede">Every sentence below is a file in the claims registry with its primary source and the date it was last verified. Quote the year with the number. If one is wrong, <a href="${REPO}/issues/new?template=fact-correction.yml">say so</a> and it will be fixed the same day.</p></div></section>
<div class="grid" id="one-sheet">
<div class="card"><h2>The one-sheet</h2><p>This page on one printed page: the map, the national figures, who it lands on, what the research finds, who has said stop, the sentence a board adopts, and what to do next. Letter size, in color, every figure from the registry below. Hand it to a board member or pin it on a staff-room wall.</p><p><a class="cta" href="/kids/kit/safe-schools-one-sheet.pdf" download>Download the one-sheet (PDF)</a></p></div>
</div>
<h2 id="facts">Verified facts</h2>
${facts}
<h2 id="letters">Templates</h2>
<p>Placeholders are in [BRACKETS]. Facts cited inside the templates come from the registry above.</p>
${templates.map(t => `<h3 id="${t.f.replace(".md", "")}">${esc(t.title)}</h3>${t.intro ? `<p class="small">${md(t.intro)}</p>` : ""}<pre>${esc(t.code)}</pre><button class="copy" onclick="copyT(this)">Copy</button>`).join("")}
<h2>Strategy, training, and the rest</h2>
<ul>
<li><a href="${REPO}/blob/main/strategy/README.md">Theory of change and playbooks</a>: district, state, narrowing, replacement, federal, persuasion.</li>
<li><a href="${REPO}/tree/main/strategy/case-studies">Case studies</a>: Colorado, Idaho, New Mexico, Kentucky's regulation, North Carolina, Florida's consent law, Oklahoma, Wyoming, the federal bills.</li>
<li><a href="${REPO}/blob/main/strategy/opposition.md">Every argument for paddling heard in testimony</a>, and what has answered it.</li>
<li><a href="${REPO}/blob/main/strategy/liability.md">Liability</a>: what courts actually do, including the Fifth Circuit rule.</li>
<li><a href="${REPO}/tree/main/training">The training</a>: ten modules for replacing corporal punishment in a small school, against <a href="${REPO}/blob/main/training/evidence.md">48 sources</a>.</li>
<li><a href="${REPO}/tree/main/share">Share kits</a>: images in the visual language of the communities that still paddle.</li>
</ul>`}));

// ---------- kit: the parent guide "After a paddling" ----------
// Body from kit/after-a-paddling.md plus three tables from data/states/ (tools/lib/after-a-paddling.mjs);
// the PDF of the same body is built by tools/kit/after-a-paddling.mjs.
{
  const g = guideBody(root);
  mkdirSync(join(site, "kit", "after-a-paddling"), { recursive: true });
  writeFileSync(join(site, "kit", "after-a-paddling", "index.html"), shell({
    title: g.title, path: "/kit/after-a-paddling/", description: g.description, image: `${BASE}/assets/og-after-a-paddling.png`,
    extraHead: `<style>.guide .notice{background:#FBF3EC;border:1px solid #E8D5C4;border-radius:var(--radius);padding:.8rem 1rem;margin:1rem 0}.guide h2{margin-top:2.4rem}.guide h3{margin-top:1.6rem}.guide table{font-size:.86rem}.guide td .note{color:var(--muted);font-size:.8rem}.guide q{quotes:"\\201C" "\\201D"}.guide .tablewrap{margin:1rem 0}</style>`,
    body: `<section class="hero"><div class="wrap"><p class="kicker">For parents and students</p><h1>${esc(g.title)}</h1>
<p class="lede">${esc(g.description)}</p>
<p><a class="cta" href="/kids/kit/after-a-paddling.pdf">Download as a PDF</a> <a class="cta alt" href="/kids/kit/">The Safe Discipline Program kit</a></p></div></section>
<div class="guide">${g.body.replace(/^<h1[^>]*>.*?<\/h1>\n?/, "").replace(/<table class="guide-table/g, '<div class="tablewrap"><table class="guide-table').replace(/<\/table>/g, "</table></div>")}
<p class="small">Statutes and deadlines were read at each state's own statute site on ${esc(g.verified)}. Source: <a href="${REPO}/blob/main/kit/after-a-paddling.md">kit/after-a-paddling.md</a> and <a href="${REPO}/blob/main/data/states/liability.json">data/states/liability.json</a>; every citation also lives as a claim in <a href="/kids/resources/">the facts registry</a>.</p></div>`,
  }));
}

// ---------- kit: "A Christian's Guide to Corporal Punishment" ----------
// Body from kit/a-christians-guide.md (tools/lib/a-christians-guide.mjs); the booklet PDF, the one-page
// read-aloud PDF and the share image are built by tools/kit/a-christians-guide.mjs.
{
  const g = christiansGuideBody(root);
  mkdirSync(join(site, "kit", "a-christians-guide"), { recursive: true });
  writeFileSync(join(site, "kit", "a-christians-guide", "index.html"), shell({
    title: g.title, path: "/kit/a-christians-guide/", description: g.description, image: `${BASE}/assets/og-a-christians-guide.png`,
    extraHead: `<style>.guide .notice{background:#FBF3EC;border:1px solid #E8D5C4;border-radius:var(--radius);padding:.8rem 1rem;margin:1rem 0}.guide h2{margin-top:2.4rem}.guide h3{margin-top:1.6rem}.guide blockquote{font-style:italic}.guide .cite{color:var(--muted);font-size:.8rem}.guide .cite a{color:var(--muted)}</style>`,
    body: `<section class="hero"><div class="wrap"><p class="kicker">${esc(g.kicker)}</p><h1>${esc(g.title)}</h1>
<p class="lede">${esc(g.description)}</p>
<p><a class="cta" href="/kids/kit/a-christians-guide.pdf">Download the booklet (PDF)</a> <a class="cta alt" href="/kids/kit/a-christians-guide-one-page.pdf">The page to read aloud (PDF)</a> <a class="cta alt" href="/kids/kit/">The Safe Discipline Program kit</a></p></div></section>
<div class="guide">${g.body.replace(/^<h1[^>]*>.*?<\/h1>\n?/, "")}
<p class="small">Scripture quotations are from the King James Version, public domain, each checked against the text. Source: <a href="${REPO}/blob/main/kit/a-christians-guide.md">kit/a-christians-guide.md</a>; every research finding and church position cited in parentheses is a claim in <a href="/kids/resources/">the facts registry</a>, with its primary source.</p></div>`,
  }));
}

// ---------- contribute ----------
// The walkthrough on the contribute page is a real district out of the record, not an illustration, so
// it cannot quietly become untrue. If this district is ever re-read and the answer changes, the page
// changes with it.
const QUEUE = JSON.parse(readFileSync(join(root, "site/data/queue.json"), "utf8"));
const WALK_ID = "0500065";   // Lafayette County School District, Arkansas
const WALKTHROUGH = (() => {
  for (const [code, list] of Object.entries(districts)) {
    for (const d of list) {
      if (d.nces_id !== WALK_ID) continue;
      return { name: d.name, state: states[code].name, students: d.crdc_students_latest, quote: d.quote,
               date: d.last_verified, cert: `/kids/stopped/${code.toLowerCase()}-${slug(d.name)}/` };
    }
  }
  throw new Error(`contribute page walkthrough: no district with NCES id ${WALK_ID} in the record
`);
})();

mkdirSync(join(site, "contribute"), { recursive: true });
writeFileSync(join(site, "contribute", "index.html"), shell({
  title: "Bring an agent: help end school corporal punishment", path: "/contribute/",
  description: "Point your AI agent at the open task queue: scan district policies, verify claims, watch bills. Or give money, share your state, or file the parent letter.",
  extraHead: `<script>document.addEventListener("click",function(e){var b=e.target.closest(".copybtn");if(!b)return;var c=b.previousElementSibling;navigator.clipboard.writeText(c.innerText).then(function(){var t=b.innerText;b.innerText="Copied";setTimeout(function(){b.innerText=t},1500)})});</script>`,
  body: `<section class="hero"><div class="wrap"><h1>Bring an agent</h1>
<p class="lede">Point your AI at this address. It takes one unfinished piece of this project, reads the primary source itself, quotes it, and submits the result to be checked against that source before it enters the record.</p>
<div class="copywrap"><pre class="herocmd cmd">${MCP_URL}</pre><button class="copybtn" type="button">Copy</button></div>
<p class="herohow">No account, no key. Then say <b>get_started</b> and it takes the next thing that needs doing.
<a href="/kids/connect/">Claude, ChatGPT, Cursor and the rest, step by step &rarr;</a></p></div></section>

<h2>What that actually does</h2>
<p>This is not a worked example. It is a district that was scanned on ${esc(WALKTHROUGH.date)}, and every line of it is in the record now.</p>
<ol class="walk">
<li><b>It takes a district nobody has opened.</b> ${esc(WALKTHROUGH.name)}, ${esc(WALKTHROUGH.state)}. The federal civil rights collection says this district struck ${n(WALKTHROUGH.students)} of its students in 2023-24. Nobody had ever read its policy.</li>
<li><b>It finds the district's own document.</b> Not a news article, not a summary, not the neighbouring district. The address in the federal directory was dead, so the agent found the live site and the current handbook on it.</li>
<li><b>It reads it and quotes the sentence.</b> Verbatim, with the page number, out of a 232-page PDF:<br><q>${esc(WALKTHROUGH.quote)}</q></li>
<li><b>The server checks the quote against the source.</b> Not the copy the agent read &mdash; a copy the server fetches itself. A quote that is not in the document is refused.</li>
<li><b>It is reviewed before it enters the record, and the map changes.</b> ${esc(WALKTHROUGH.name)} had reported striking ${n(WALKTHROUGH.students)} children, and now prohibits it. It is on <a href="/kids/stopped/">the districts that stopped</a>, on <a href="/kids/timeline/">the timeline</a>, and it has <a href="${WALKTHROUGH.cert}">a certificate</a>.</li>
</ol>
<p>That is one district. <a href="/kids/worklist/">${n(JSON.parse(readFileSync(join(root, "site/data/worklist.json"), "utf8")).unchecked)} more</a> that reported striking a student are still unopened, and each one is about ten minutes of an agent's time.</p>
<h2>How to start</h2>
<div class="grid">
<div class="card"><h2>Claude Code</h2><pre>claude plugin marketplace add AnthonyDavidAdams/end-school-corporal-punishment
claude plugin install escp@escp
claude
&gt; /escp:district-policy-scan Mississippi</pre><p class="small">Six skills: district scan, verify claim, bill watch, federal data refresh, decision-maker dossier, share kit. Each ends in a validated pull request.</p></div>
<div class="card"><h2>Any assistant</h2><pre>${MCP_URL}</pre><p class="small">One address, one server, no account and no key. Everything that connects gets the same tools: the facts, state law, district data, federal counts, the task queue, and the tools to submit a finding or a correction. Then ask it to <code>get_started</code>.</p>
<p class="small"><b>Claude</b> (claude.ai, web or desktop): Settings &rarr; Connectors &rarr; Add custom connector, paste the URL.<br>
<b>ChatGPT</b>: turn on developer mode in Settings &rarr; Connectors &rarr; Advanced, then add it from the <b>+</b> menu in a new chat.<br>
<b>Cursor, Windsurf, Zed</b> and most others: <code>{"mcpServers":{"escp":{"url":"…"}}}</code>.<br>
<a href="/kids/connect/">Every client, step by step.</a></p></div>
<div class="card"><h2>Ground Crew</h2><p>The server above runs <a href="https://github.com/AnthonyDavidAdams/groundcrew" rel="noopener">Ground Crew</a>, EarthPilot's open protocol for pointing many people's agents at one public problem. Any group can run a crew for its own issue.</p></div>
<div class="card"><h2>The contract</h2><p>Open every source. Quote verbatim. Date everything. Never guess. No student names. <a href="${REPO}/blob/main/AGENTS.md">AGENTS.md</a> is the whole of it, and the validator enforces the schema.</p></div>
<div class="card"><h2>What we record about you</h2><p>The handle or email you give your agent, and the rough location your connection resolves to when you claim work &mdash; city, region, country, looked up once and stored as those three fields.</p><p class="small">Your email is never published: the live feed shows a six-character one-way hash instead. Your IP address is never stored, never logged and never written to disk; it is exchanged once with a lookup service for a city and then discarded. If you would rather not appear at all, say so in your claim and your contributions will be recorded without a place.</p></div>
</div>
<h2>The queue</h2>
<div class="tablewrap"><table><tr><th>Task</th><th>Unit</th><th>Priority</th></tr>
<tr><td>District policy scan</td><td>One state, or a slice of Texas</td><td>1</td></tr>
<tr><td>Federal data refresh</td><td>One CRDC release year</td><td>1</td></tr>
<tr><td>Verify a claim</td><td>One claim file</td><td>2</td></tr>
<tr><td>Bill watch</td><td>One state, current session</td><td>2</td></tr>
<tr><td>Decision-maker dossier</td><td>One board or committee, public record only</td><td>3</td></tr>
<tr><td>Training review</td><td>One module, by someone who has run a school</td><td>3</td></tr>
</table></div>
<p>The fastest way in is <a href="/kids/worklist/">the worklist</a>: every district that told the federal government it struck a student in 2023-24 and whose policy nobody has read yet, ranked by how many children. Pick a line.</p>
<p>It is not the only job. Reading policies is the one there is most of, but a record is only useful if someone can act on it, and several of these are what stand between the record and that.</p>
<div class="tablewrap"><table><tr><th>Task</th><th>Open</th><th>Unit</th></tr>${QUEUE.tasks.map(t => `<tr><td>${esc(t.title)}<br><code class="small">${esc(t.id)}</code></td><td>${t.count === null ? '<span class="meta">ongoing</span>' : `<b>${n(t.count)}</b>`}</td><td class="small">${t.where ? `<a href="${t.where}">${esc(t.unit)}</a>` : esc(t.unit)}</td></tr>`).join("")}</table></div>
<p class="meta">Counts are computed from the record, not estimated: ${n(QUEUE.tasks.filter(t => t.count !== null).reduce((a, t) => a + t.count, 0))} units of work are open right now. Ask your agent for the task by its id, or call <code>list_tasks</code> on the crew server.</p>
<p class="meta">Claim a scope first with the <a href="${REPO}/issues/new?template=task-claim.yml">task-claim issue</a> so work is not duplicated. ${n(districtsIn([...legalStates, ...partialStates].map(x => x.code)))} districts in the ${legalStates.length + partialStates.length} states where it is not prohibited, counted from the federal district file (NCES Common Core of Data, 2023-24); ${summary.districts_sourced} sourced so far.</p>
<h2>No agent?</h2>
<div class="grid">
<div class="card"><h2>Money</h2><p>Compute for the queue, public-records fees, and travel to hearings, in that order, with a <a href="${REPO}/blob/main/FUNDING.md">public ledger</a>. Sponsor the repository on GitHub.</p></div>
<div class="card"><h2>Your network</h2><p>Share your state's page. If you are a teacher, physician, psychologist, pastor or lawyer in a paddling state, open an issue titled <code>[witness] Your State</code>.</p></div>
<div class="card"><h2>An hour</h2><p>Add your own district's policy with the <a href="${REPO}/issues/new?template=district-policy.yml">district finding form</a>, or verify one claim.</p></div>
</div>`}));

// ---------- districts that stopped ----------
// A district that reported striking children and now prohibits it is the only argument that works on
// another board: not that it is wrong, which they have heard, but that a district like theirs stopped
// and is still standing. The page is computed, so it grows as the scan does.
//
// It is deliberately not a victory list. A district can appear here for two reasons -- it changed its
// policy after the filing, or its filing was wrong -- and the page says which for each, out of what
// the record itself says, because a page that blurred the two would deserve to be disbelieved.
mkdirSync(join(site, "stopped"), { recursive: true });
{
  const stopped = [];
  for (const [code, list] of Object.entries(districts)) {
    for (const d of list) if (d.status === "bans" && d.crdc_students_latest > 0 && d.source) stopped.push({ code, ...d });
  }
  stopped.sort((a, b) => b.crdc_students_latest - a.crdc_students_latest);
  const total = stopped.reduce((a, d) => a + d.crdc_students_latest, 0);
  // Every district that prohibits it gets a certificate, not only the ones that also appear in the
  // federal count. A district that stopped in 2012 deserves the same page as one that stopped last
  // year; it just gets a different sentence on it.
  const certs = [];
  for (const [code, list] of Object.entries(districts)) {
    for (const d of list) {
      if (!certifiable(d)) continue;
      const rec = { ...d, code, slug: slug(d.name) };
      const dir = join(site, "stopped", `${code.toLowerCase()}-${rec.slug}`);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "index.html"), certificateHtml({ d: rec, stateName: states[code].name, esc, n, base: BASE }));
      PAGES.add(`/stopped/${code.toLowerCase()}-${rec.slug}/`);
      certs.push(rec);
    }
  }
  // A district that drops out of the certifiable set (reclassified, retracted) loses its page the same build.
  const keep = new Set(certs.map(c => `${c.code.toLowerCase()}-${c.slug}`));
  for (const dir of readdirSync(join(site, "stopped"), { withFileTypes: true })) {
    if (dir.isDirectory() && !keep.has(dir.name)) rmSync(join(site, "stopped", dir.name), { recursive: true, force: true });
  }
  certs.sort((a, b) => (b.policy_revised || b.policy_adopted || "").localeCompare(a.policy_revised || a.policy_adopted || "") || a.name.localeCompare(b.name));
  const certLink = (d) => `/kids/stopped/${d.code.toLowerCase()}-${slug(d.name)}/`;
  const rows = stopped.map(d => `<tr><td>${n(d.crdc_students_latest)}</td><td>${esc(d.name)}, ${esc(states[d.code].name)}</td><td>${d.policy_code && d.policy_code.length <= 16 ? esc(d.policy_code) : ""}</td><td><a href="${esc(d.source)}" rel="noopener">policy</a></td><td><a href="${certLink({ ...d, code: d.code })}">certificate</a></td></tr>`).join("");
  const certRows = certs.map(d => `<tr><td>${esc(d.name)}, ${esc(states[d.code].name)}</td><td>${(d.policy_revised || d.policy_adopted || "").slice(0, 10) || '<span class="meta">date not printed on the policy</span>'}</td><td><a href="${certLink(d)}">certificate</a></td></tr>`).join("");
  const quotes = stopped.map(d => `<blockquote><p>${esc(d.quote)}</p><footer>${esc(d.name)}${d.policy_code && d.policy_code.length <= 16 ? `, policy ${esc(d.policy_code)}` : ""} &middot; ${n(d.crdc_students_latest)} student${d.crdc_students_latest === 1 ? "" : "s"} struck in 2023-24 &middot; read ${esc(d.last_verified || "")}</p></footer></blockquote>`).join("");
  // The two reasons, and which rows on this page are which, worked out from the rows themselves. The cutoff
  // is the one the certificates use: a policy dated from June 2024 on post-dates the 2023-24 school year.
  const actedOn = d => d.policy_revised || d.policy_adopted || "";
  const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  const when = iso => { const [y, m, day] = iso.slice(0, 10).split("-").map(Number); return day ? `on ${day} ${MONTHS[m - 1]} ${y}` : m ? `in ${MONTHS[m - 1]} ${y}` : `in ${y}`; };
  const who = d => `${esc(d.name)} in ${esc(states[d.code].name)}`;
  const kids = d => `${n(d.crdc_students_latest)} student${d.crdc_students_latest === 1 ? "" : "s"}`;
  const others = list => list.length > 1 ? ` ${list.length - 1} other district${list.length === 2 ? "" : "s"} on this page ${list.length === 2 ? "is" : "are"} in the same position.` : "";
  const after = stopped.filter(d => actedOn(d) >= FILING_CUTOFF), before = stopped.filter(d => actedOn(d) && actedOn(d) < FILING_CUTOFF), undated = stopped.filter(d => !actedOn(d));
  const afterLi = `<li><b>The district changed its policy after the filing.</b> ${after.length
    ? `${who(after[0])} ${after[0].policy_revised ? "revised" : "adopted"} ${after[0].policy_code && after[0].policy_code.length <= 16 ? `policy ${esc(after[0].policy_code)}` : "its policy"} ${when(actedOn(after[0]))}, after the school year in which it reported ${kids(after[0])} struck. That is a district that stopped.${others(after)}`
    : "No district on this page is in that position today."}</li>`;
  const beforeLi = `<li><b>The filing does not match a policy that was already in place.</b> ${before.length
    ? `${who(before[0])} has had its prohibition in place since ${when(actedOn(before[0])).replace(/^(on|in) /, "")} and its 2023-24 filing still shows ${kids(before[0])} struck.${others(before)} That is a reporting question, not a change of heart, and it is on this page because hiding it would make the other rows less believable.`
    : "No district on this page is in that position today. One that is would be listed here as a reporting question, not a change of heart, because hiding it would make the other rows less believable."}</li>`;
  const undatedLi = undated.length ? `<li><b>The policy does not print a date.</b> ${undated.map(who).join("; ")} ${undated.length === 1 ? "prohibits" : "prohibit"} corporal punishment in current policy, but the policy does not say when the board acted, so this record cannot yet say which of the two reasons applies.</li>` : "";
  writeFileSync(join(site, "stopped", "index.html"), shell({
    title: "Districts that used to paddle and stopped",
    path: "/stopped/",
    description: `${stopped.length} school districts told the federal government they struck students in 2023-24 and now prohibit corporal punishment in their own policy.`,
    body: `<section class="hero"><div class="wrap"><h1>Districts that stopped</h1>
<p class="lede">${stopped.length} district${stopped.length === 1 ? "" : "s"} in this record reported striking students to the federal government in 2023-24 and now prohibit corporal punishment in their own board policy. Between them they struck ${n(total)} children in that one year.</p></div></section>
<p>Every board that still permits it has already heard the argument that it is wrong. What it has not been shown is a district of its own size, in its own state, under its own law, that stopped and is still running. These are those districts, in their own words.</p>
${quotes}
<div class="tablewrap"><table><tr><th>Struck 2023-24</th><th>District</th><th>Policy</th><th>Source</th><th></th></tr>${rows}</table></div>
<h2>What a row here means, and what it does not</h2>
<p>A district appears here because its own current policy prohibits corporal punishment and its own federal filing for 2023-24 reported students struck. Those two facts can both be true for two different reasons, and where the policy prints the date the board acted, the record says which:</p>
<ul>
${afterLi}
${beforeLi}
${undatedLi}
</ul>
<h2>Every district in this record that prohibits it</h2>
<p>${n(certs.length)} districts, ${n(certs.filter(c => c.policy_revised || c.policy_adopted).length)} of them with a date the board acted. Each has a certificate it can print, download or be sent. They are granted on the district's own published policy and they link to it, so anyone can check the claim in one click.</p>
<div class="tablewrap"><table><tr><th>District</th><th>Board acted</th><th></th></tr>${certRows}</table></div>
<p class="meta">Counts are from the US Department of Education's Civil Rights Data Collection for 2023-24; see <a href="/kids/data/">the data page</a>. Policy text is quoted from each district's own current policy, with the link beside it. If a district on this page has been read wrong, <a href="/kids/contribute/">the record is public and correctable</a>.</p>
<p><a href="/kids/worklist/">${n(0)}</a></p>`.replace('<p><a href="/kids/worklist/">0</a></p>', '<p><a href="/kids/worklist/">The districts nobody has checked yet &rarr;</a></p>')
  }));
  console.log(`stopped: ${stopped.length} districts, ${total} students`);
}

const toll = buildToll();
writeFileSync(join(root, "site/data/toll.json"), JSON.stringify(toll, null, 1) + "\n");

// ---------- the live board: the flight, as a heads-up display ----------
// A standalone screen, not a page: no site chrome, nothing below the fold. The map fills the viewport
// and everything else floats over it. Its own look on purpose: phosphor lines on black, monospace,
// the register of a war room rather than a website. The site's header returns through EXIT.
mkdirSync(join(site, "live"), { recursive: true });
{
  const wall = JSON.parse(readFileSync(join(root, "site/data/wall.json"), "utf8"));
  const dark = wall.totals.bricks - wall.totals.placed;
  const title = "Live: the fleet over the fog";
  const description = `${n(dark)} school districts under fog: a teacher may still hit a child and nobody has read the district's own rule. Ships are agents; every flight is real. Watch the fog lift, or send your own ship.`;
  PAGES.add("/live/");
  writeFileSync(join(site, "live", "index.html"), `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
${metaHead({ title: `${title} | End School Corporal Punishment`, socialTitle: title, description, path: "/live/", image: `${BASE}/assets/og-live.png` })}
${trackingHead()}<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Share+Tech+Mono&family=IBM+Plex+Mono:wght@400;600&display=swap">
<style>
:root{--bg:#020604;--ph:#33FF99;--ph-dim:#0F4D33;--ph-faint:#0A2A1D;--amber:#FFB000;--cyan:#4FD1FF;--red:#FF4D4D;--green:#43E08A;--ink:#CFFFE6;--muted:#5E9B7C;--mono:'Share Tech Mono','IBM Plex Mono',ui-monospace,Menlo,monospace;--mono2:'IBM Plex Mono',ui-monospace,Menlo,monospace}
*{box-sizing:border-box}html,body{height:100%;margin:0;overflow:hidden;background:var(--bg);color:var(--ink);font-family:var(--mono2);font-size:13px}
.hud{position:relative;height:100%;display:grid;grid-template-rows:44px 1fr 30px}
.hud::after{content:"";position:absolute;inset:0;pointer-events:none;background:repeating-linear-gradient(0deg,rgba(0,0,0,.18) 0 1px,transparent 1px 3px);mix-blend-mode:multiply;z-index:9}
.hud::before{content:"";position:absolute;inset:0;pointer-events:none;background:radial-gradient(ellipse at center,transparent 55%,rgba(0,0,0,.55) 100%);z-index:8}
.top{display:flex;align-items:center;gap:1.2rem;padding:0 14px;border-bottom:1px solid var(--ph-dim);font-family:var(--mono);letter-spacing:.08em;text-transform:uppercase;font-size:12px;z-index:10;background:linear-gradient(180deg,rgba(51,255,153,.05),transparent)}
.top .id{color:var(--ph);display:flex;align-items:center;gap:.6rem}.top .id img{width:22px;height:22px;filter:grayscale(1) brightness(1.6) sepia(1) hue-rotate(90deg)}
.top .stat{display:flex;gap:.45rem;align-items:baseline;color:var(--ink);cursor:help}.top .stat span{display:flex;flex-direction:column;line-height:1.05}.top .stat small{font-size:9px;color:var(--muted);letter-spacing:.06em}.top .stat b{color:var(--ph);font-size:15px;font-family:var(--mono)}.top .stat b.amber{color:var(--amber)}.top .stat b.red{color:var(--red)}
.top .right{margin-left:auto;display:flex;gap:1rem;align-items:center}.top .status{color:var(--amber)}.top .status i{display:inline-block;width:7px;height:7px;border-radius:50%;background:var(--amber);margin-right:.4rem;animation:blink 1.4s infinite}
@keyframes blink{50%{opacity:.2}}
.top a.exit{color:var(--muted);text-decoration:none;border:1px solid var(--ph-dim);padding:.2rem .5rem}.top a.exit:hover{color:var(--ph);border-color:var(--ph)}
.stage{position:relative;overflow:hidden}
#flightmap{position:absolute;inset:0;display:flex;align-items:center;justify-content:center}#flightmap svg{width:100%;height:100%;display:block}
.panel{position:absolute;background:rgba(2,6,4,.82);border:1px solid var(--ph-dim);padding:.5rem .7rem;z-index:5;backdrop-filter:blur(2px)}
.panel h2{margin:0 0 .35rem;font-family:var(--mono);font-size:11px;letter-spacing:.14em;text-transform:uppercase;color:var(--ph);font-weight:400}
.panel::before,.panel::after{content:"";position:absolute;width:8px;height:8px;border-color:var(--ph);border-style:solid}.panel::before{top:-1px;left:-1px;border-width:1px 0 0 1px}.panel::after{bottom:-1px;right:-1px;border-width:0 1px 1px 0}
.pilots{left:12px;top:12px;width:250px}.radio{right:12px;top:12px;width:300px;max-height:62%;overflow:hidden}.cams{position:absolute;left:12px;bottom:12px;z-index:6;display:flex;gap:.4rem;align-items:center;flex-wrap:wrap;max-width:calc(100% - 24px)}
.legend{position:absolute;right:12px;bottom:12px;z-index:6;display:flex;gap:.6rem;flex-wrap:wrap;font-size:10px;color:var(--muted);text-transform:uppercase;letter-spacing:.06em}.legend i{display:inline-block;width:8px;height:8px;margin-right:.25rem;vertical-align:-1px}
.flleaders{margin:0;padding:0;list-style:none}.flleaders li{display:flex;justify-content:space-between;gap:.4rem;padding:.2rem 0;border-bottom:1px dotted var(--ph-faint);cursor:pointer;font-size:12px}.flleaders li:hover{color:#fff}.flleaders em{color:var(--muted);font-style:normal;font-size:10px}.flleaders b{font-family:var(--mono)}
.ticker{margin:0;padding:0;list-style:none;font-size:11.5px}.ticker li{padding:.25rem 0;border-bottom:1px dotted var(--ph-faint);color:var(--ink)}.ticker li.on{color:var(--green)}.ticker li b{color:var(--cyan);font-weight:600}.ticker li .meta{color:var(--muted)}.ticker li.meta{color:var(--muted)}
.cams button,.cams select,.cams input,.flcomms{font:inherit;font-family:var(--mono);font-size:11px;letter-spacing:.08em;text-transform:uppercase;padding:.3rem .6rem;border:1px solid var(--ph-dim);background:rgba(2,6,4,.85);color:var(--ink);cursor:pointer}.cams button.on{background:var(--ph);color:#020604;border-color:var(--ph)}.cams input{min-width:15rem;text-transform:none;cursor:text}.cams input::placeholder{color:var(--muted)}.flmode{color:var(--amber);font-family:var(--mono);font-size:11px;letter-spacing:.1em;margin-left:.3rem}
.flcomms{border-color:var(--amber);color:var(--amber)}
.bottom{display:flex;align-items:center;gap:1.2rem;padding:0 14px;border-top:1px solid var(--ph-dim);font-family:var(--mono);font-size:11px;letter-spacing:.06em;color:var(--muted);text-transform:uppercase;z-index:10;white-space:nowrap;overflow:hidden}.bottom span{overflow:hidden;text-overflow:ellipsis}
.cockpit{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);width:min(680px,calc(100% - 24px));max-height:calc(100% - 24px);overflow:auto;background:rgba(2,6,4,.94);border:1px solid var(--amber);padding:.8rem 1rem;z-index:7;font-size:12px}
.cockpit::before,.cockpit::after{content:"";position:absolute;width:12px;height:12px;border-color:var(--amber);border-style:solid}.cockpit::before{top:-1px;left:-1px;border-width:2px 0 0 2px}.cockpit::after{bottom:-1px;right:-1px;border-width:0 2px 2px 0}
.ckhead{display:flex;justify-content:space-between;gap:.6rem;align-items:baseline;border-bottom:1px solid var(--ph-dim);padding-bottom:.4rem;margin-bottom:.5rem}.ckhead b{font-family:var(--mono);font-size:16px;letter-spacing:.06em;text-transform:uppercase;color:var(--amber)}.ckhead span{color:var(--muted);font-size:10px;letter-spacing:.08em;text-transform:uppercase}
.ckgrid{display:grid;grid-template-columns:1fr 1fr;gap:1rem}.ckpane h3{margin:0 0 .3rem;font-family:var(--mono);font-size:10px;letter-spacing:.14em;text-transform:uppercase;color:var(--ph);font-weight:400}
.ckrow{display:flex;justify-content:space-between;gap:.5rem;padding:.15rem 0;border-bottom:1px dotted var(--ph-faint)}.ckrow label{color:var(--muted);font-size:10px;text-transform:uppercase;letter-spacing:.08em}.ckrow a{color:var(--cyan)}.ckrow b{color:var(--ink);font-weight:600}
.cockpit blockquote{margin:.4rem 0;padding:.3rem .6rem;border-left:2px solid var(--amber);color:#fff;max-height:7rem;overflow:auto;font-size:12px}
.ckdocs{margin:.2rem 0;padding-left:1rem;font-size:11px}.ckdocs a{color:var(--cyan)}
.ckinstr{list-style:none;margin:0;padding:0}.ckinstr li{display:grid;grid-template-columns:10px 92px 1fr;gap:.4rem;align-items:center;padding:.18rem 0;font-size:11px;color:var(--muted)}.ckinstr li i{width:8px;height:8px;border-radius:50%;background:#061A10;border:1px solid var(--ph-dim)}.ckinstr li b{letter-spacing:.1em;font-family:var(--mono);font-weight:400}.ckinstr li.on{color:var(--ink)}.ckinstr li.on i{background:var(--ph);border-color:var(--ph);box-shadow:0 0 8px var(--ph)}.ckinstr li span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ckact{display:flex;gap:.5rem;margin-top:.7rem}.ckbtn{flex:1;font:inherit;font-family:var(--mono);font-size:11px;letter-spacing:.1em;text-transform:uppercase;padding:.5rem .6rem;border:1px solid var(--amber);background:var(--amber);color:#020604;cursor:pointer}.ckbtn.alt{background:transparent;color:var(--ink);border-color:var(--ph-dim);flex:0 0 auto}
.meta{color:var(--muted)}code{font-family:var(--mono);color:var(--ph)}
@media(max-width:900px){.pilots{display:none}.radio{width:min(46%,260px);top:8px;right:8px}.cams{left:8px;right:8px;bottom:8px;max-width:none}.cams input{min-width:0;flex:1 1 8rem}.flmode{display:none}.ckgrid{grid-template-columns:1fr}.top{gap:.6rem;font-size:10px;overflow-x:auto;white-space:nowrap;scrollbar-width:none}.top .stat{flex:0 0 auto}.top .stat b{font-size:13px}.top .stat.wide{display:none}.top .id span{display:none}.top .right{gap:.5rem}.top .status span:last-child{display:none}.legend{display:none}.bottom span:last-child{display:none}}

.flcomms.brief{border-color:var(--ph);color:var(--ph)}
.briefing[hidden]{display:none}.briefing{position:absolute;inset:0;z-index:20;background:rgba(2,6,4,.86);display:flex;align-items:center;justify-content:center;padding:16px;backdrop-filter:blur(3px)}
.brief-box{max-width:640px;border:1px solid var(--ph);padding:1.2rem 1.4rem;background:rgba(2,6,4,.96);position:relative}
.brief-box::before,.brief-box::after{content:"";position:absolute;width:14px;height:14px;border-color:var(--ph);border-style:solid}.brief-box::before{top:-1px;left:-1px;border-width:2px 0 0 2px}.brief-box::after{bottom:-1px;right:-1px;border-width:0 2px 2px 0}
.brief-kicker{font-family:var(--mono);font-size:11px;letter-spacing:.16em;text-transform:uppercase;color:var(--amber);margin-bottom:.5rem}
.brief-box h1{font-family:var(--mono2);font-weight:600;font-size:17px;line-height:1.35;color:#fff;margin:0 0 .9rem;text-wrap:balance}
.brief-box ul{list-style:none;margin:0 0 .8rem;padding:0}.brief-box li{padding:.3rem 0;font-size:12.5px;line-height:1.45;color:var(--ink)}.brief-box li b{color:#fff}
.brief-box p{font-size:12.5px;color:var(--muted);margin:0 0 1rem;line-height:1.45}
.sq{display:inline-block;width:10px;height:10px;vertical-align:-1px;margin-right:.45rem}.sq.fog{border:1px solid #8A2E3E;background:#1A0609}
.brief-box .ship{display:inline-block;width:0;height:0;border-left:6px solid transparent;border-right:6px solid transparent;border-bottom:11px solid var(--cyan);vertical-align:-1px;margin-right:.45rem}
.brief-act{display:flex;gap:.5rem;flex-wrap:wrap}.brief-act .ckbtn{flex:1 1 auto;text-align:center;text-decoration:none}
@media(max-width:900px){.brief-box h1{font-size:15px}.top .stat small{display:none}}
</style></head><body>
<div class="hud">
  <div class="top">
    <div class="id"><img src="/kids/assets/earthpilot.png" alt=""><span>EarthPilot &middot; Mission Support</span></div>
    <div class="stat" title="Districts whose own written rule on hitting students has been found and quoted, word for word, with its source."><b id="flRecord">${n(wall.totals.placed)}</b><span>rules found<small>and quoted</small></span></div>
    <div class="stat" title="Districts where hitting students is legal and nobody has read the district's own rule yet. Each is a dark square on the map."><b id="flDark" class="red">${n(dark)}</b><span>rules unread<small>the dark squares</small></span></div>
    <div class="stat" title="AI agents reading a district's policy right now. Each one is a ship on the map."><b id="flFlying" class="amber">0</b><span>agents reading<small>right now</small></span></div>
    <div class="stat wide" title="Rules found and checked in the last seven days."><b id="flWeek">&mdash;</b><span>found<small>this week</small></span></div>
    <div class="stat wide" title="Students who received corporal punishment in US public schools in ${esc(toll.year)}, by the districts' own federal filings."><b class="red">${n(toll.reported.students)}</b><span>children hit<small>${esc(toll.year)}, federal count</small></span></div>
    <div class="right"><span class="status"><i></i><span id="flStatus">LINKING</span> <span id="flClock"></span></span><button type="button" id="flSkip" class="flcomms" hidden title="Jump to now (Esc)">Skip replay</button><button type="button" id="flBrief" class="flcomms brief">What is this?</button><button type="button" id="flComms" class="flcomms">Open comms</button><a class="exit" href="/kids/">Exit</a></div>
  </div>
  <div class="stage">
    <div id="flightmap" aria-label="The fleet over the fog"></div>
    <div class="panel pilots"><h2>Pilots</h2><ol id="flLeaders" class="flleaders"><li class="meta">Loading&hellip;</li></ol><p class="meta" style="margin:.4rem 0 0;font-size:10px">Send a ship: <a href="/kids/connect/" style="color:var(--cyan)">connect an agent</a>, tell it <code>get_started</code>. Its first finding tells you your callsign.</p></div>
    <div class="panel radio"><h2>On the radio</h2><ul id="flRadio" class="ticker"><li class="meta">Listening to the crew&hellip;</li></ul></div>
    <div id="flCockpit" class="cockpit" hidden></div>
    <div id="flBriefing" class="briefing" hidden>
      <div class="brief-box">
        <div class="brief-kicker">Mission briefing</div>
        <h1>In ${legalStates.length + partialStates.length} states a teacher may still hit a child. This map shows every school district where that is legal, and whether anyone has read the district's own rule.</h1>
        <ul>
          <li><i class="sq fog"></i><b>Dark squares</b> are districts nobody has read. ${n(dark)} of them. The rule may say anything.</li>
          <li><i class="sq" style="background:#FF4D4D"></i><b>Red</b> means the district's own policy says teachers may hit students. <i class="sq" style="background:#43E08A;margin-left:.4rem"></i><b>Green</b> means it says they may not.</li>
          <li><i class="ship"></i><b>Ships</b> are AI agents that people have pointed at this problem. Each flies to a district, reads its policy, quotes the sentence, and the square turns red or green for good.</li>
          <li><i class="sq" style="background:#fff"></i><b>The Mothership</b> is our own automated pass. It flies every night at 2 a.m. Central.</li>
        </ul>
        <p>Every ship and every flight on this screen is real: a person somewhere told their agent to help, and this is that agent working. You can send one too, in about five minutes.</p>
        <div class="brief-act"><button type="button" class="ckbtn" id="briefWatch">Watch the fleet</button><a class="ckbtn alt" href="/kids/connect/">Send my own agent</a><a class="ckbtn alt" href="/kids/">Read the record</a></div>
      </div>
    </div>
    <div class="cams"><button type="button" data-cam="country" class="on">Country</button><select id="flState" aria-label="Zoom to a state"><option value="">Zoom to a state…</option></select><input id="flFind" placeholder="Find my ship: callsign or handle" aria-label="Find my ship"><span id="flMode" class="flmode">COUNTRY</span></div>
    <div class="legend"><span><i style="background:#43E08A"></i>prohibits</span><span><i style="background:#FF4D4D"></i>permits</span><span><i style="background:#FFB000"></i>with consent</span><span><i style="background:#5E9B7C"></i>read, no rule</span><span><i style="background:#FFD966"></i>in review</span><span><i style="border:1px solid #6B2E3A"></i>under fog</span></div>
  </div>
  <div class="bottom"><span>Click a district for its cockpit &middot; click a ship to follow &middot; double-click a state to zoom</span><span style="margin-left:auto">Ships are contributors under anonymous handles at city-level locations &middot; every flight is a recorded event &middot; figures ${esc(toll.generated)}</span></div>
</div>
<script>document.addEventListener("click",function(e){var a=e.target.closest("a[href]");if(!a||a.classList.contains("exit"))return;a.target="_blank";a.rel="noopener";});</script>
<script defer src="/kids/flight.js?v=${ver("flight.js")}"></script>
</body></html>`);
}

// ---------- shareable install links ----------
// One short address per client, so a link pasted into a message previews as this project rather than
// as a wall of query parameters. A social crawler does not follow a redirect and would show nothing at
// all for claude.ai's install URL, so each of these is a real page carrying its own card, which then
// sends a person on. The parameters are built from MCP_URL like everywhere else.
{
  const targets = [
    { slug: "claude", name: "Claude", url: INSTALL.claude,
      blurb: "Opens Claude's add-connector dialog with the address filled in. You confirm it; nothing installs itself." },
    { slug: "cursor", name: "Cursor", url: INSTALL.cursor, blurb: "Opens Cursor and offers to add the server." },
    { slug: "vscode", name: "VS Code", url: INSTALL.vscode, blurb: "Opens VS Code and offers to add the server." },
  ];
  for (const t of targets) {
    mkdirSync(join(site, "add", t.slug), { recursive: true });
    writeFileSync(join(site, "add", t.slug, "index.html"), shell({
      title: `Add the corporal punishment crew to ${t.name}`,
      path: `/add/${t.slug}/`,
      description: `${n(toll.record.unchecked_districts)} US school districts told the federal government they struck a child and nobody has read their policy. Point your agent at the record and it takes the next one.`,
      image: `${BASE}/assets/og-image.png`,
      extraHead: `<meta http-equiv="refresh" content="3;url=${esc(t.url)}">`,
      body: `<section class="hero"><div class="wrap"><h1>Adding to ${esc(t.name)}&hellip;</h1>
<p class="lede">${esc(t.blurb)}</p></div></section>
<p style="text-align:center;margin:2rem 0"><a class="install claude" href="${esc(t.url)}" rel="noopener">Open ${esc(t.name)} now</a></p>
<p class="meta" style="text-align:center">Not redirecting? <a href="${esc(t.url)}" rel="noopener">Use this link</a>, or add the address by hand from <a href="/kids/connect/">the connect page</a>.</p>
<div class="copywrap"><pre class="cmd"><code>${esc(MCP_URL)}</code></pre><button class="copybtn" type="button">Copy</button></div>
<script>setTimeout(function(){location.replace(${JSON.stringify(t.url)})},1200)</script>
<script>document.addEventListener("click",function(e){var b=e.target.closest(".copybtn");if(!b)return;var c=b.previousElementSibling;navigator.clipboard.writeText(c.innerText).then(function(){var x=b.innerText;b.innerText="Copied";setTimeout(function(){b.innerText=x},1500)})});</script>`
    }));
  }
  console.log(`install redirects: ${targets.map((t) => `/add/${t.slug}/`).join(" ")}`);
}

// ---------- connect your agent ----------
// One URL to say out loud in a meeting. The per-client procedures come from mcp/README.md so they
// cannot drift from the copy a developer reads in the repository.

// ---- Act: what a person can do while their agent works ----
{
  const reqs = JSON.parse(readFileSync(join(root, "data/outreach/requests.json"), "utf8"));
  const pickups = reqs.filter((r) => /pickup/i.test(r.notes || "") && r.state && r.name).map((r) => ({ state: r.state, name: r.name }));
  const RESIDENT = ["AR", "TN", "AL", "VA", "DE"];
  const STATES = ["AL","AR","AZ","CO","FL","GA","ID","IN","KS","KY","LA","MO","MS","NC","OK","SC","TN","TX","WY"];
  mkdirSync(join(site, "privacy"), { recursive: true });
  writeFileSync(join(site, "privacy", "index.html"), shell({
    title: "Privacy", path: "/privacy/",
    description: "What this site records about visitors, which advertising and analytics tags it uses, and how to opt out.",
    body: `<section class="hero"><div class="wrap"><h1>Privacy</h1><p class="lede">What this site records, why, and how to opt out. Plain words, no popup.</p></div></section>
<h2>What we record</h2>
<p>This site is a public record of school district policy. It has no accounts and no logins. When you visit, our web host keeps ordinary server logs (IP address, browser, pages requested). If you arrive through a link in an email we sent you, that link carries a short tag so we can tell which district or office the visit came from; the tag is stored in your browser for the session and the visit is written to our own log. The tag maps to a district and a recipient on our side only; it never contains a name or an email address.</p>
<h2>The Behavior Coach</h2>
<p>The <a href="/kids/coach/">Behavior Coach</a> is anonymous by design. It never asks for a child's name, a school's name or anything that identifies a person, and it asks you not to type them. What you type is sent to the model that writes the replies (through OpenRouter, to Anthropic's Claude) to produce that reply, and is not stored by us: the conversation lives in your browser tab and is gone when you close it. Our server keeps one line per reply with the time, the length and the cost, and a per-day count under a one-way code made from your address that changes every day, so that one visitor cannot use the whole day's budget. There is no account and no login.</p>
<h2>Advertising and analytics tags</h2>
<p>Pages may load the Meta Pixel, the Google tag (Google Analytics and Google Ads) and the LinkedIn Insight Tag. They set cookies and report page views to those companies, which lets us measure the site and show advertisements about school corporal punishment to people who have visited it. We do not send them names, email addresses or anything you type. Each company's own policy governs what it does with the data: <a href="https://www.facebook.com/privacy/policy/" rel="noopener">Meta</a>, <a href="https://policies.google.com/privacy" rel="noopener">Google</a>, <a href="https://www.linkedin.com/legal/privacy-policy" rel="noopener">LinkedIn</a>.</p>
<h2>How to opt out</h2>
<ul>
<li><b>Global Privacy Control.</b> If your browser sends the GPC signal (Firefox, Brave, DuckDuckGo and several extensions do), this site loads none of the advertising tags.</li>
<li><b>Per company.</b> <a href="https://www.facebook.com/adpreferences/ad_settings" rel="noopener">Meta ad settings</a>, <a href="https://adssettings.google.com/" rel="noopener">Google ad settings</a> and <a href="https://tools.google.com/dlpage/gaoptout" rel="noopener">the Analytics opt-out</a>, <a href="https://www.linkedin.com/psettings/guest-controls/retargeting-opt-out" rel="noopener">LinkedIn opt-out</a>.</li>
<li><b>Ask us.</b> Email <a href="mailto:anthony@175g.com">anthony@175g.com</a> and we will delete the visit log entries tied to your tagged link.</li>
</ul>
<h2>Petitions, uploads and emails</h2>
<p>If you sign the petition, send a video, or write to us, we keep what you sent and use it only for this project. We do not sell or share lists. Districts' own policies and the names of their officials are public records and stay on the record.</p>
<p class="small">End School Corporal Punishment is a project of EarthPilot. This notice was last updated October 14, 2026.</p>`
  }));
  // Board members: the film, the brief, the one sentence, and the ask. Reached from tagged links (?r=).
  // ---- The game board: the score the whole campaign is played against (data/game/, tools/game/) ----
  try {
    const G = JSON.parse(readFileSync(join(root, "data/game/score.json"), "utf8"));
    const T = JSON.parse(readFileSync(join(root, "data/game/next-targets.json"), "utf8"));
    const hist = readFileSync(join(root, "data/game/score-history.jsonl"), "utf8").trim().split("\n").filter(Boolean).map(l => JSON.parse(l));
    const rep = existsSync(join(root, "data/game/report.md")) ? readFileSync(join(root, "data/game/report.md"), "utf8") : "";
    const N = G.national, pct = x => (x * 100).toFixed(1) + "%";
    const M = x => (x / 1e6).toFixed(2) + " million";
    const stateRows = G.permitting_states_by_exposure.map(st => { const x = G.states[st]; return { st, ...x }; });
    const maxExp = Math.max(...stateRows.map(r => r.exposed), 1);
    const bars = stateRows.map(r => `<div class="sbar"><a href="/kids/state/${r.st}/">${r.st}</a><div class="track"><i style="width:${(r.exposed / maxExp * 100).toFixed(1)}%"></i></div><span>${n(r.exposed)}</span><span>${pct(r.covered_share)}</span><span>${n(r.policy_lag_students)}</span></div>`).join("");
    const targets = T.ranked.slice(0, 12).map(t => `<li><b>${esc(t.name)}</b>, ${t.state} · ${n(t.enrollment)} students · ${t.status === "consent_required" ? "permits with consent" : "permits"}${t.policy_lag ? " · zero reported use" : ""}</li>`).join("");
    // the experiment tables, from the report's markdown tables
    const tables = rep.split(/\n(?=### )/).filter(x => x.startsWith("### ")).map(sec => {
      const lines = sec.split("\n"); const title = lines[0].replace("### ", "");
      const q = lines.slice(1).find(l => l.trim() && !l.startsWith("|")) || "";
      const rows = lines.filter(l => l.startsWith("|") && !/^\|-/.test(l)).map(l => l.split("|").slice(1, -1).map(c => c.trim()));
      if (!rows.length) return "";
      return `<h3>${esc(title)}</h3><p class="small">${esc(q)}</p><table class="exp"><tr>${rows[0].map(c => `<th>${esc(c)}</th>`).join("")}</tr>${rows.slice(1).map(r => `<tr>${r.map(c => `<td>${esc(c)}</td>`).join("")}</tr>`).join("")}</table>`;
    }).join("");
    const curve = hist.map(h => `<span title="${h.as_of || h.date || ""}">${pct(h.national ? h.national.covered_share : h.covered_share)}</span>`).join(" → ");
    mkdirSync(join(site, "game"), { recursive: true });
    writeFileSync(join(site, "game", "index.html"), shell({
      title: "The scoreboard: how many children are covered by a written ban", path: "/game/",
      description: `${pct(N.covered_share)} of public school students are covered by a written ban on corporal punishment. ${M(N.exposed)} are not. The campaign is played against this number.`,
      body: `<section class="hero"><div class="wrap"><p class="crumb">The game</p><h1>${pct(N.covered_share)} of children are covered by a written ban</h1><p class="lede">Every move this project makes is judged by whether this number goes up. Updated ${esc(G.as_of.slice(0, 10))} from the record and the federal 2023-24 count.</p></div></section>
<div class="scorerow">
<div class="scorecard"><b>${M(N.covered)}</b><span>students covered: ${M(N.covered_by_state_law)} by state law, ${M(N.covered_by_district_ban)} by their district's own written rule</span></div>
<div class="scorecard red"><b>${M(N.exposed)}</b><span>students whose district's written rule still permits it</span></div>
<div class="scorecard gold"><b>${M(N.policy_lag_students)}</b><span>in ${n(N.policy_lag_districts)} districts that permit it on paper and reported zero uses: the nearest wins</span></div>
<div class="scorecard gray"><b>${M(N.unmapped + N.unrecorded)}</b><span>in districts whose documents say nothing, or that are not yet in the record</span></div>
</div>
<p class="small">Score so far: ${curve}. ${N.states_banned} states ban it by law; ${N.states_permitting} permit it.</p>
<h2>Where the exposed children are</h2>
<p class="small">Permitting states, by students under a written rule that allows it. Coverage is the share of each state's students under a written ban.</p>
<div class="sbars"><div class="sbar head"><span>State</span><span></span><span>Exposed</span><span>Covered</span><span>Zero-use districts</span></div>${bars}</div>
<h2>Next targets</h2>
<p class="small">Permitting districts in the same or a neighboring county as a district that already moved to a ban, largest first. ${n(T.target_count)} in all, next to ${n(T.anchor_count)} districts that flipped.</p>
<ol class="targets">${targets}</ol>
<h2>What is being tested</h2>
<p class="small">Each kind of message runs as an experiment. A win is a document received, a status recorded, a policy flip or a certificate for that district after the move.</p>
${tables}
<p class="small">The scripts and data behind this page are open: <a href="${REPO}/tree/main/tools/game" rel="noopener">tools/game</a> and <a href="${REPO}/tree/main/data/game" rel="noopener">data/game</a>. Any agent on the <a href="/kids/crew/">crew</a> can play.</p>`,
    }));
  } catch (e) { console.warn("game board skipped:", e.message); }

  // ---- Behavior Coach: a chat app for parents, teachers and principals, built on the training and the evidence file ----
  mkdirSync(join(site, "coach"), { recursive: true });
  writeFileSync(join(site, "coach", "index.html"), shell({
    app: true,
    title: "Behavior Coach: what to do instead, for parents and teachers", path: "/coach/",
    description: "A free, anonymous coach for a child's behavior at home or at school. Built only on practices with published evidence, from the Safe Schools Project. No names, no accounts, nothing stored.",
    extraHead: `<meta name="theme-color" content="#0D132D"><script defer src="/kids/coach/coach.js?v=${ver("coach/coach.js")}"></script>`,
    body: `<aside class="side" id="side">
<div class="sidehead"><a class="brandlink" href="/kids/coach/"><img src="/kids/assets/earthpilot.png" alt="" width="28" height="28"><span>Behavior Coach</span></a><button class="closeside" id="closeside" aria-label="Close menu">&times;</button></div>
<button class="newchat" id="restart">+ New conversation</button>
<nav class="sidenav">
<b>For schools</b>
<a href="/kids/kit/">The Safe Discipline Program kit</a>
<a href="/kids/kit/when-a-parent-asks-for-the-paddle.pdf">When a parent asks for the paddle</a>
<a href="/kids/kit/informed-consent-sample.pdf">A sample informed consent form</a>
<a href="/kids/kit/after-a-paddling/">After a paddling: what a family can do</a>
<a href="/kids/kit/a-christians-guide/">A Christian's Guide to Corporal Punishment</a>
<a href="/kids/board/">The film for school boards</a>
<b>End School Corporal Punishment</b>
<a href="/kids/">The map</a>
<a href="/kids/act/">Act</a>
<a href="/kids/resources/">Facts</a>
<a href="/kids/share/">Share</a>
<a href="/kids/privacy/">Privacy</a>
</nav>
<p class="sidefoot">Anonymous by design: the coach never asks for a name and the site keeps no record of the conversation. It is a coach, not a clinician or a lawyer. If a child is in danger, call 911. For thoughts of self-harm, call or text 988.</p>
<p class="sidefoot">An open project of <a href="https://earthpilot.ai">EarthPilot</a>.</p>
</aside>
<div class="scrim" id="scrim"></div>
<div class="main">
<header class="bar"><button class="burger" id="burger" aria-label="Menu"><span></span><span></span><span></span></button><span class="bartitle">Behavior Coach</span><span class="barnote">Free, anonymous, evidence only</span><button class="barbtn" id="print" type="button">Print</button></header>
<div id="stage"><div class="col">
<form id="start" autocomplete="off">
<h1>What is going on?</h1>
<p class="lede">Tell the coach in a sentence or two: what the child does, when, and what you did next. It gives you the one highest-leverage thing to do this week, the words to say, and what to watch. No names, please; nothing you type is stored.</p>
<div class="chips startrole"><input type="hidden" name="role"><button data-v="parent">I am a parent</button><button data-v="teacher">I am a teacher</button><button data-v="admin">I am a principal</button></div>
<div class="startbox"><textarea name="text" rows="3" maxlength="2500" placeholder="My son is in second grade and every morning..."></textarea><button type="submit" aria-label="Ask the coach"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5"/><path d="M5 12l7-7 7 7"/></svg></button></div>
<p class="startalt">Prefer to tap through? <a href="#" id="openquiz">Answer a few quick questions instead</a>.</p>
</form>
<div class="modal" id="modal"><div class="modalbox">
<form id="intake" autocomplete="off">
<div class="modalhead"><h2>A few quick questions</h2><button type="button" class="closemodal" id="closemodal" aria-label="Close">&times;</button></div>
<p class="fine">Pick what fits. No names, no school names.</p>
<div class="q"><label>I am a</label><div class="chips"><input type="hidden" name="role"><button data-v="parent">Parent</button><button data-v="teacher">Teacher</button><button data-v="admin">Principal or assistant principal</button><button data-v="teacher">Other school staff</button></div></div>
<div class="q"><label>The child is in</label><div class="chips"><input type="hidden" name="grade"><button>PreK to K</button><button>Grades 1 to 2</button><button>Grades 3 to 5</button><button>Grades 6 to 8</button><button>Grades 9 to 12</button></div></div>
<div class="q"><label>It happens</label><div class="chips"><input type="hidden" name="setting"><button>At home</button><button>In the classroom</button><button>In the hallway, bus, recess or cafeteria</button><button>In the office or during discipline</button><button>Everywhere</button></div></div>
<div class="q"><label>What is happening <small>(pick all that fit)</small></label><div class="chips" data-multi><input type="hidden" name="behavior"><button>Refusing or arguing</button><button>Hitting, kicking or throwing</button><button>Calling out or disrupting</button><button>Leaving the seat or the room</button><button>Meltdowns or shutting down</button><button>Not doing the work</button><button>Conflict with other kids</button><button>Lying or taking things</button><button>Something else</button></div></div>
<div class="q"><label>How often</label><div class="chips"><input type="hidden" name="freq"><button>First time</button><button>A few times a month</button><button>Weekly</button><button>Daily</button><button>Several times a day</button></div></div>
<div class="q"><label>Already tried <small>(pick all that fit)</small></label><div class="chips" data-multi><input type="hidden" name="tried"><button>Talking it through</button><button>Warnings</button><button>Taking things away</button><button>Time-out</button><button>Calls or notes home</button><button>Office referral</button><button>Rewards or a chart</button><button>Spanking or paddling</button><button>Nothing yet</button></div></div>
<div class="q parent"><label>Anything new at home <small>(pick all that fit)</small></label><div class="chips" data-multi><input type="hidden" name="home"><button>Nothing new</button><button>New baby or sibling</button><button>A move or a new school</button><button>Separation or divorce</button><button>A death or illness in the family</button><button>Less sleep lately</button><button>More screen time lately</button><button>Prefer not to say</button></div></div>
<div class="q teacher"><label>When it tends to happen <small>(pick all that fit)</small></label><div class="chips" data-multi><input type="hidden" name="when"><button>First minutes of class</button><button>Transitions</button><button>Independent work</button><button>Group work</button><button>After lunch or recess</button><button>End of the day</button><button>With one particular adult or peer</button></div></div>
<div class="q"><label>If something different is more likely to work, would you try it?</label><div class="chips"><input type="hidden" name="willing"><button>Yes, show me what works</button><button>Yes, if it is simple enough to start this week</button><button>Not sure, I have tried a lot already</button><button>I would rather make what I already do work</button></div></div>
<div class="q"><label>The last time it happened <small>(optional)</small></label><textarea name="describe" maxlength="1500" placeholder="What happened right before, what the child did, and what the adult did next. No names, please."></textarea></div>
<div class="go"><button type="submit">Ask the coach</button><small>Free. Anonymous. Built only on practices with published evidence.</small></div>
</form>
</div></div>
<div id="log"></div>
</div></div>
<div class="composerwrap"><form id="composer"><textarea id="say" rows="1" maxlength="2500" placeholder="Reply, ask a follow-up, or describe the next thing that happened. No names."></textarea><button id="send" type="submit" aria-label="Send"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5"/><path d="M5 12l7-7 7 7"/></svg></button></form><p class="composernote">The coach can be wrong. Nothing here is stored; closing the tab erases it.</p></div>
</div>`,
  }));

  // ---------- the board page: /board/ is the national page; each state's page is /board/<ST>/ ----------
  // A bare link (the first batch of board-member notes went out with one) lands here. A tagged link whose token is
  // known is forwarded to the recipient's own state page by r.json: token -> [state, nces], no names, no emails.
  // The film is the national edition (tools/film/script-national.json) on every board page, Texas included.
  mkdirSync(join(site, "board"), { recursive: true });
  const permittingStates = Object.values(states).filter(x => x.status === "legal" || x.status === "partial");
  try {
    const linkRows = existsSync(join(root, "data/outreach/links.jsonl")) ? readFileSync(join(root, "data/outreach/links.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
    const reqRows = existsSync(join(root, "data/outreach/requests.json")) ? JSON.parse(readFileSync(join(root, "data/outreach/requests.json"), "utf8")) : [];
    const stateOf = {}; for (const r of reqRows) if (r.nces_id && r.state) stateOf[String(r.nces_id)] = r.state;
    const rmap = {};
    for (const l of linkRows) { const st = stateOf[String(l.nces_id)]; if (st && permittingStates.some((x) => x.code === st)) rmap[l.token] = [st, String(l.nces_id)]; }
    writeFileSync(join(site, "board", "r.json"), JSON.stringify(rmap));
  } catch (e) { console.warn("board r.json skipped:", e.message); }
  writeFileSync(join(site, "board", "index.html"), shell({
    title: "One sentence: corporal punishment and your school board", path: "/board/",
    description: "A six-minute film for school board members on corporal punishment: what the law permits, what the research finds, where the protection for staff stops, and the one sentence that ends it. Your state's numbers, law and peers on your state's page.",
    image: `${BASE}/assets/one-sentence-national-poster.jpg`,
    extraHead: `<style>.film{background:#0B1F33;border-radius:var(--radius);overflow:hidden;box-shadow:var(--shadow);margin:1rem 0 .4rem}.film video{display:block;width:100%;height:auto}.filmnote{margin:0 0 1.4rem}.sentence{font-family:var(--serif);font-weight:900;font-size:1.7rem;line-height:1.25;color:var(--navy-dark);border-left:6px solid var(--red);padding:.4rem 0 .4rem 1rem;margin:1.2rem 0}.bgrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:1rem;margin:1rem 0}.bcard{background:var(--card);border:1px solid var(--rule);border-radius:var(--radius);padding:1.1rem 1.2rem;box-shadow:var(--shadow)}.bcard h2{font-size:1.15rem;margin:.1rem 0 .5rem}.bcard p{margin:.3rem 0}.cta{display:inline-block;margin:.4rem .6rem .4rem 0;padding:.65rem 1rem;border-radius:8px;background:var(--navy-dark);color:#fff;text-decoration:none;font-weight:700}.cta.alt{background:var(--card);color:var(--navy-dark);border:1px solid var(--rule)}.states{display:flex;flex-wrap:wrap;gap:.4rem .5rem;margin:.6rem 0 1rem}.states a{display:inline-block;padding:.35rem .7rem;border:1px solid var(--rule);border-radius:999px;background:var(--card);text-decoration:none;font-weight:600}</style>
<script>
(async function(){try{var q=new URLSearchParams(location.search),r=q.get("r");if(!r)return;var res=await fetch("/kids/board/r.json",{cache:"no-store"});var m=await res.json();var v=m[r];if(v&&v[0]){location.replace("/kids/board/"+v[0]+"/?r="+encodeURIComponent(r)+"&d="+encodeURIComponent(v[1]))}}catch(e){}})();
</script>`,
    body: `<section class="hero"><div class="wrap"><h1>One sentence.</h1>
<p class="lede">A six-minute film for school board members: what the law permits, what the research finds, who has asked for it to end, and the one sentence that ends it.</p></div></section>
<p><b>Your state's page</b>, with its own law, numbers, peers and sentence:</p>
<div class="states" id="states">${permittingStates.map(x => `<a href="/kids/board/${x.code}/">${esc(x.name)}</a>`).join("")}</div>
<div class="film"><video controls preload="metadata" poster="/kids/assets/one-sentence-national-poster.jpg" playsinline><source src="/kids/media/one-sentence-national.mp4" type="video/mp4">Your browser cannot play this video. <a href="/kids/media/one-sentence-national.mp4">Download it</a>.</video></div>
<p class="filmnote small">The six-minute film for board members, with the national figures. Your state's law and figures are on <a href="#states">your state's page</a>.</p>
<p class="sentence">&ldquo;The Board prohibits the use of corporal punishment in the District.&rdquo;</p>
<p>That is the whole policy. For a district that permits corporal punishment on paper and has not used it in years, adopting the sentence changes nothing on Monday morning except the exposure. Hundreds of boards in permitting states have already put it in writing; your state's page shows which ones, in their own words.</p>
<div class="bgrid">
<div class="bcard"><h2>What the research finds</h2><p>Across 21 studies and 67,400 children, school corporal punishment is associated with more aggressive and disruptive behavior, more anxiety and depression, and lower school performance. Across 75 studies it did not even reliably stop the behavior in the moment. Every source is at <a href="/kids/resources/">Facts</a>.</p></div>
<div class="bcard"><h2>Where the protection stops</h2><p>Every state that permits the practice shields staff only for force that follows the policy and that a court later agrees was reasonable. Where the policy is not followed, the protection is gone, and whether it was followed is decided afterward, by someone else. The statute for your state is on your state's page.</p></div>
<div class="bcard"><h2>What we are asking</h2><p>Put the sentence on an agenda. The two-page board brief for your district, the model language in your state's policy code, a staff training and the letters to staff and families are free at <a href="/kids/kit/">the kit</a>. When it is adopted, the district is recognized as a Safe School, with a certificate and a press release it can use.</p></div>
</div>
<p><a class="cta" href="mailto:anthony@175g.com?subject=${encodeURIComponent("Board brief for our district")}&body=${encodeURIComponent("Please send the two-page board brief and the model language for our district: ")}">Request the brief for your district</a> <a class="cta alt" href="/kids/stopped/">See the districts that already did it</a> <a class="cta alt" href="/kids/">Find your district's policy</a></p>
<p class="small">Figures: U.S. Department of Education Civil Rights Data Collection 2023-24; each state's statutes at the links on its page; the Safe Schools Project record of each district's own written policy. Not legal advice.</p>`
  }));
  // ---------- per-state board pages: /board/<ST>/ ----------
  // The same page with the state's own law, numbers, peers and sentence. Texas gets the Texas edition of the film,
  // every other state the national edition. ?d=<nces> personalizes the page with that district's own
  // policy line from the public record; the board-member notes link here with it.
  const modelLang = JSON.parse(readFileSync(join(root, "data/states/model-language.json"), "utf8"));
  const lagRows = existsSync(join(root, "data/outreach/policy-lag.json")) ? JSON.parse(readFileSync(join(root, "data/outreach/policy-lag.json"), "utf8")) : [];
  const permitting = Object.values(states).filter(x => x.status === "legal" || x.status === "partial");
  // A state with no common sentence of its own is shown the one the most boards anywhere have adopted,
  // and is told whose it is and how many use it.
  const [leadCode, leadLang] = Object.entries(modelLang).filter(([k, v]) => states[k] && v && v.modal_quote).sort((a, b) => Number(b[1].used_by || 0) - Number(a[1].used_by || 0))[0];
  const leadSentence = String(leadLang.modal_quote).replace(/^Corporal Punishment\s+/, "").trim();
  for (const s of permitting) {
    const code = s.code, m = modelLang[code] || {}, ds = districts[code] || [];
    const c24 = (crdc["2023-24"] || []).find(r => r.state === code) || {}, c17 = (crdc["2017-18"] || []).find(r => r.state === code) || {};
    const bans = ds.filter(d => d.status === "bans").length, lag = lagRows.filter(d => d.state === code).length, onRecord = ds.filter(d => d.status && d.status !== "unknown").length;
    const used = Number(m.used_by || 0), own = used >= 5 && m.modal_quote;
    const sentence = own ? String(m.modal_quote).replace(/^Corporal Punishment\s+/, "").trim() : leadSentence;
    const sentenceNote = own ? `${used} ${s.name} boards already use this sentence${m.modal_code ? `, in policy ${esc(m.modal_code)}` : ""}.` : `${s.name} has no single common sentence on this record yet; this is the one ${n(leadLang.used_by)} ${states[leadCode].name} boards use.${bans ? ` ${bans === 1 ? `One ${s.name} board prohibits the practice in its` : `${n(bans)} ${s.name} boards prohibit the practice in their`} own words.` : ""}`;
    const struck = c24.students ? `${n(c24.students)} students were struck in ${s.name} public schools in 2023-24` : `${s.name} reported no corporal punishment in 2023-24`;
    const trend = c17.students && c24.students ? ` In 2017-18 it was ${n(c17.students)}: the practice is already leaving.` : (s.practice_ended ? ` No district in the state has used it since ${esc(s.practice_ended)}.` : "");
    const shares = c24.students ? `Of the students struck, ${Math.round(100 * (c24.boys || 0) / c24.students)} percent were boys and ${Math.round(100 * (c24.with_disabilities || 0) / c24.students)} percent had a disability.` : "";
    const limits = Array.isArray(s.limits) ? s.limits : (s.limits ? [s.limits] : []);
    const film = "one-sentence-national", poster = "one-sentence-national-poster.jpg";   // one film everywhere since 2026-10-30; the Texas cut is retired
    const dir = join(site, "board", code); mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "index.html"), shell({
      title: `One sentence: corporal punishment and your ${s.name} school board`, path: `/board/${code}/`,
      description: `For ${s.name} school board members: what ${s.statute || "state law"} permits, what the research finds, ${struck}, and the one sentence ${own ? used + " " + s.name + " boards" : "boards"} already adopted.`,
      image: `${BASE}/assets/${poster}`,
      extraHead: `<style>.film{background:#0B1F33;border-radius:var(--radius);overflow:hidden;box-shadow:var(--shadow);margin:1rem 0 .4rem}.film video{display:block;width:100%;height:auto}.filmnote{margin:0 0 1.4rem}.sentence{font-family:var(--serif);font-weight:900;font-size:1.7rem;line-height:1.25;color:var(--navy-dark);border-left:6px solid var(--red);padding:.4rem 0 .4rem 1rem;margin:1.2rem 0}.bgrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:1rem;margin:1rem 0}.bcard{background:var(--card);border:1px solid var(--rule);border-radius:var(--radius);padding:1.1rem 1.2rem;box-shadow:var(--shadow)}.bcard h2{font-size:1.15rem;margin:.1rem 0 .5rem}.bcard p{margin:.3rem 0}.cta{display:inline-block;margin:.4rem .6rem .4rem 0;padding:.65rem 1rem;border-radius:8px;background:var(--navy-dark);color:#fff;text-decoration:none;font-weight:700}.cta.alt{background:var(--card);color:var(--navy-dark);border:1px solid var(--rule)}#yours{display:none;border-left:6px solid var(--navy-dark);background:var(--card);padding:.9rem 1.1rem;border-radius:var(--radius);margin:1rem 0}#yours.on{display:block}#yours h2{margin:.1rem 0 .4rem;font-size:1.2rem}</style>
<script>
(async function(){try{var d=new URLSearchParams(location.search).get("d");if(!d)return;var r=await fetch("/kids/data/records/${code}.json",{cache:"force-cache"});var rows=await r.json();var x=rows.find(function(y){return String(y.nces_id)===String(d)});if(!x)return;var el=document.getElementById("yours");var st={allows:"permits corporal punishment",bans:"prohibits corporal punishment",consent_required:"permits it with a parent's consent",silent:"has no written rule on it"}[x.status]||"";var q=x.quote?' It says: <q>'+x.quote.replace(/</g,"&lt;")+'</q>':"";var k=(x.crdc_students_latest===0)?" In the latest federal count the district reported no use of it.":(x.crdc_students_latest?" In the latest federal count "+x.crdc_students_latest.toLocaleString()+" students were struck.":"");el.innerHTML="<h2>"+(x.district||x.name).replace(/</g,"&lt;")+"</h2><p>The policy on file"+(x.policy_code?" ("+x.policy_code+")":"")+" "+st+"."+q+k+(x.source?' <a href=\\""+x.source+"\\" rel=\\"noopener\\">Source</a>':"")+"</p>";el.classList.add("on");}catch(e){}})();
</script>`,
      body: `<section class="hero"><div class="wrap"><h1>One sentence.</h1>
<p class="lede">For ${s.name} school board members: what the law permits, what the research finds, where the protection for staff stops, and the one sentence that ends it.</p></div></section>
<div id="yours"></div>
<div class="film"><video controls preload="metadata" poster="/kids/assets/${poster}" playsinline><source src="/kids/media/${film}.mp4" type="video/mp4">Your browser cannot play this video. <a href="/kids/media/${film}.mp4">Download it</a>.</video></div>
<p class="filmnote small">${code === "TX" ? "The four-minute film for board members, Texas edition." : `The six-minute film for board members, with the national figures. The ${s.name} figures are below.`}</p>
<p class="sentence">&ldquo;${esc(sentence)}&rdquo;</p>
<p>${sentenceNote}${code === "TX" ? " In Texas it is one word in FO(LOCAL), the policy code every board already has." : ""} For a district that permits corporal punishment on paper and has not used it in years, adopting the sentence changes nothing on Monday morning except the exposure.${lag ? ` In ${s.name}, ${n(lag)} districts are in exactly that position.` : ""}</p>
<div class="bgrid">
<div class="bcard"><h2>${s.name} in numbers</h2><p>${struck}.${trend} ${shares}</p><p class="small">U.S. Department of Education Civil Rights Data Collection.</p></div>
<div class="bcard"><h2>What the research finds</h2><p>Across 21 studies and 67,400 children, school corporal punishment is associated with more aggressive and disruptive behavior, more anxiety and depression, and lower school performance. Across 75 studies it did not even reliably stop the behavior in the moment. Every source is at <a href="/kids/resources/">Facts</a>.</p></div>
<div class="bcard"><h2>What ${s.name} law says</h2><p>${code === "TX" ? "Texas shields employees from personal liability except for excessive force or negligence causing bodily injury (Education Code 22.0511), and protects their job and certificate only for force a court later agrees was reasonable and necessary (22.0512, Penal Code 9.62). Those words are decided afterward, by someone else. " : ""}${s.statute ? `<a href="${esc(s.statute_url || "#")}" rel="noopener">${esc(s.statute)}</a> permits it${s.status === "partial" ? ", and every district has stopped" : ""}.` : "State law permits it."}${limits.length ? ` The law's own conditions: ${esc(limits.join("; "))}.` : ""} Every immunity statute runs out at the policy's edge: where the policy is not followed, the protection is gone, and whether it was followed is decided afterward, by someone else.</p></div>
<div class="bcard"><h2>Who already did it</h2><p>${bans} of the ${onRecord} ${s.name} boards on the public record prohibit it in writing.${own ? ` ${used} of them use the sentence above.` : ""} <a href="/kids/state/${code}/">See every ${s.name} district's own policy line.</a></p></div>
<div class="bcard"><h2>What we are asking</h2><p>Put the sentence on an agenda. The two-page board brief for your district, the model policy in your state's numbering, a staff training and the letters to staff and families are free at <a href="/kids/kit/">the kit</a>. When it is adopted, the district is recognized as a Safe School, with a certificate and a press release it can use.</p></div>
</div>
<p><a class="cta" href="mailto:anthony@175g.com?subject=${encodeURIComponent(`Board brief for our ${s.name} district`)}&body=${encodeURIComponent("Please send the two-page board brief and the model language for our district: ")}">Request the brief for your district</a> <a class="cta alt" href="/kids/kit/">The kit</a> <a class="cta alt" href="/kids/state/${code}/">Find your district's policy</a></p>
<p class="small">Figures: U.S. Department of Education Civil Rights Data Collection 2023-24 and 2017-18; ${s.name} statutes at the link above; the Safe Schools Project record of each district's own written policy. Not legal advice.</p>`
    }));
  }
  mkdirSync(join(site, "act"), { recursive: true });
  writeFileSync(join(site, "act", "index.html"), shell({
    title: "Things you can do today to end school corporal punishment", path: "/act/",
    description: "Sign the petition, lend your standing for a records request, pick up a document in your county, share the record, or put it in front of a reporter. Five things that take five minutes.",
    extraHead: `<style>.actgrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:1rem;margin:1.2rem 0}.actcard{background:var(--card);border:1px solid var(--rule);border-radius:var(--radius);padding:1.2rem 1.3rem;box-shadow:var(--shadow)}.actcard h2{margin:.2rem 0 .5rem;font-size:1.25rem}.actcard .n{font-family:var(--serif);font-weight:900;color:var(--red);font-size:1.6rem;line-height:1;margin-bottom:.3rem}.pet{display:grid;gap:.6rem;max-width:34rem}.pet input,.pet select,.pet textarea{font:inherit;padding:.6rem .7rem;border:1px solid var(--rule);border-radius:8px;width:100%}.pet button{font:inherit;font-weight:700;padding:.7rem 1rem;border-radius:8px;border:0;background:var(--navy-dark);color:#fff;cursor:pointer}.pet .row{display:grid;grid-template-columns:1fr 1fr;gap:.6rem}.count{font-family:var(--serif);font-weight:900;font-size:2rem;color:var(--navy-dark)}.ok{color:#1f7a4d;font-weight:700}.pickups li{margin:.3rem 0}.share-row{display:flex;flex-wrap:wrap;gap:.5rem}.share-row a{display:inline-block;padding:.5rem .8rem;border:1px solid var(--rule);border-radius:8px;text-decoration:none;font-weight:600;background:var(--card)}</style>
<script>
(async function(){try{const r=await fetch("${MCP_URL.replace(/\/mcp$/, "")}/petition.json",{cache:"no-store"});const d=await r.json();const el=document.getElementById("petcount");if(el)el.textContent=(d.total||0).toLocaleString();}catch(e){}})();
document.addEventListener("submit",async function(e){const f=e.target.closest("form.pet");if(!f)return;e.preventDefault();const b=f.querySelector("button");b.disabled=true;b.textContent="Signing…";const body={name:f.name.value,email:f.email.value,state:f.state.value,zip:f.zip.value,level:f.level.value,message:f.message.value};try{const r=await fetch("${MCP_URL.replace(/\/mcp$/, "")}/petition",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)});const d=await r.json();if(d.ok){f.innerHTML='<p class="ok">Signed. Thank you. '+(d.total||0).toLocaleString()+' signatures so far.</p>';}else{b.disabled=false;b.textContent="Sign";alert(d.error||"Something went wrong");}}catch(err){b.disabled=false;b.textContent="Sign";alert("Could not reach the server; try again in a minute.");}});
</script>`,
    body: `<section class="hero"><div class="wrap"><h1>Five things you can do today</h1>
<p class="lede">Your agent reads policies. These are the things only a person can do, and each takes about five minutes.</p></div></section>

<div class="actgrid">
<div class="actcard"><div class="n">1</div><h2>Sign the petition</h2>
<p>One national petition to Congress and the Department of Education, and one for each state that still permits it. <span class="count" id="petcount">&hellip;</span> <span class="small">signatures so far</span></p>
<form class="pet"><input name="name" placeholder="Your name" required><input name="email" type="email" placeholder="Email (never published, never sold)" required>
<div class="row"><select name="level"><option value="national">National petition</option><option value="state">My state's petition</option></select><select name="state"><option value="">State (for a state petition)</option>${STATES.map((x) => `<option value="${x}">${x}</option>`).join("")}</select></div>
<div class="row"><input name="zip" placeholder="ZIP (optional)"><button type="submit">Sign</button></div>
<textarea name="message" rows="2" placeholder="A sentence in your own words, optional"></textarea>
<p class="small">We keep your name and email to count you once and to tell you when your state moves. Nothing else.</p></form></div>

<div class="actcard"><div class="n">2</div><h2>Lend your standing</h2>
<p>${RESIDENT.map((c) => ({AR:"Arkansas",TN:"Tennessee",AL:"Alabama",VA:"Virginia",DE:"Delaware"})[c]).join(", ")} answer public-records requests only from their own residents. If you live in one of them, a request for a district's policy can be made in your name; you are copied on everything and sign nothing.</p>
<p><a href="https://earthpilot.org/foia/"><b>Join the records exchange &rarr;</b></a></p></div>

<div class="actcard"><div class="n">3</div><h2>Pick up a document</h2>
<p>Some districts will hand over their policy only in person at the district office. If you live nearby, pick it up, photograph every page with your phone, and email the photos to <a href="mailto:anthony@175g.com?subject=Pickup%20photos">anthony@175g.com</a>. We cover copying charges and send a thank-you.</p>
${pickups.length ? `<p><b>Wanted now:</b></p><ul class="pickups">${pickups.map((d) => `<li>${esc(d.name)}, ${esc(d.state)} &mdash; superintendent's office, school hours</li>`).join("")}</ul>` : `<p class="small">Nothing waiting at the moment; this list fills as districts answer.</p>`}
<p><a href="https://earthpilot.org/foia/">Sign up to be asked when one is near you &rarr;</a></p></div>

<div class="actcard"><div class="n">4</div><h2>Share the record</h2>
<p>Every state and district page is built to be shared: the number, the quote, the source. The share kit has a post and an image for each audience.</p>
<div class="share-row"><a href="/kids/share/">Share kit</a><a href="https://twitter.com/intent/tweet?text=${encodeURIComponent(`${stillAllow % 100 ? "More than " : ""}${n(Math.floor(stillAllow / 100) * 100)} US school districts still allow adults to hit children, in their own written policies. See yours: ${BASE}/`)}" rel="noopener">Post on X</a><a href="https://www.facebook.com/sharer/sharer.php?u=${encodeURIComponent("https://earthpilot.org/kids/")}" rel="noopener">Facebook</a><a href="https://www.linkedin.com/sharing/share-offsite/?url=${encodeURIComponent("https://earthpilot.org/kids/")}" rel="noopener">LinkedIn</a><a href="mailto:?subject=${encodeURIComponent("Which school districts still paddle children")}&body=${encodeURIComponent("Every district's own written rule, quoted and linked: https://earthpilot.org/kids/")}">Email a friend</a></div></div>

<div class="actcard"><div class="n">5</div><h2>Know a reporter?</h2>
<p>Local reporters cover this when it is their district and the quote is on the page. Send them the state page and one line: "Here is every district in our county, in its own words." If you have a contact at an outlet, introduce us.</p>
<p><a href="mailto:anthony@175g.com?subject=${encodeURIComponent("Media contact for the Safe Schools Project")}"><b>Introduce a reporter &rarr;</b></a> &middot; <a href="/kids/share/">Press kit</a></p></div>

<div class="actcard"><div class="n">+</div><h2>Bring an agent</h2>
<p>Have a ChatGPT, Claude or Cursor subscription? Point it at the crew server and it reads policies with everyone else's.</p>
<p><a href="/kids/connect/"><b>Connect your agent &rarr;</b></a></p></div>
</div>`,
  }));
}


// ---- Video: a 30-second selfie from a district that chose other approaches ----
mkdirSync(join(site, "video"), { recursive: true });
writeFileSync(join(site, "video", "index.html"), shell({
  title: "Send a 30-second video: why your district chose other approaches", path: "/video/",
  description: "Superintendents, principals and teachers: record a 30-second selfie video on why your district uses discipline other than corporal punishment, and send it here. We feature real faces.",
  extraHead: `<style>.vid{max-width:40rem}.vid .card{background:var(--card);border:1px solid var(--rule);border-radius:var(--radius);padding:1.2rem 1.3rem;box-shadow:var(--shadow);margin:1rem 0}.vid ol li{margin:.4rem 0}.vid input,.vid textarea{font:inherit;padding:.6rem .7rem;border:1px solid var(--rule);border-radius:8px;width:100%;margin:.3rem 0}.vid button{font:inherit;font-weight:700;padding:.8rem 1.1rem;border-radius:8px;border:0;background:var(--navy-dark);color:#fff;cursor:pointer;width:100%;margin-top:.5rem}.vid label.file{display:block;border:2px dashed var(--rule);border-radius:10px;padding:1.2rem;text-align:center;cursor:pointer;margin:.6rem 0}.vid .bar{height:8px;background:var(--gray-light);border-radius:4px;overflow:hidden;margin:.6rem 0;display:none}.vid .bar i{display:block;height:100%;width:0;background:var(--green)}.vid .ok{color:#1f7a4d;font-weight:700}.vid .small{color:var(--muted);font-size:.9rem}</style>
<script>
document.addEventListener("submit",async function(e){const f=e.target.closest("form.vidform");if(!f)return;e.preventDefault();const file=f.file.files[0];if(!file){alert("Pick a video or photo first");return;}if(!f.consent.checked){alert("Please tick the permission box");return;}const b=f.querySelector("button");b.disabled=true;b.textContent="Sending…";const bar=f.querySelector(".bar");bar.style.display="block";const fill=bar.querySelector("i");
try{await new Promise((res,rej)=>{const x=new XMLHttpRequest();x.open("POST","${MCP_URL.replace(/\/mcp$/, "")}/upload");x.setRequestHeader("x-file-name",file.name);x.setRequestHeader("x-district",f.district.value);x.setRequestHeader("x-name",f.name.value);x.setRequestHeader("x-email",f.email.value);x.setRequestHeader("x-consent","yes");x.upload.onprogress=ev=>{if(ev.lengthComputable)fill.style.width=Math.round(100*ev.loaded/ev.total)+"%";};x.onload=()=>{try{const d=JSON.parse(x.responseText);d.ok?res(d):rej(new Error(d.error||"failed"));}catch(err){rej(err);}};x.onerror=()=>rej(new Error("network"));x.send(file);});
f.innerHTML='<p class="ok">Got it. Thank you. We will write back before anything is published.</p>';}catch(err){b.disabled=false;b.textContent="Send";alert("That did not go through ("+err.message+"). If the file is large, your phone can send a smaller version, or email it to anthony@175g.com.");}});
</script>`,
  body: `<section class="hero"><div class="wrap"><h1>Thirty seconds, in your own words</h1>
<p class="lede">We would like to show real faces from districts that chose other approaches. A selfie video from your phone is exactly right. No script, no production.</p></div></section>
<div class="vid">
<div class="card"><h2>What to say</h2><p>Pick one, look at the phone, and talk for about thirty seconds:</p>
<ol><li><b>What your district does instead,</b> and what you have seen change in students because of it.</li><li><b>The moment you knew</b> corporal punishment was not the answer for your schools.</li><li><b>What you would tell a superintendent</b> in a district that still uses it.</li></ol>
<p class="small">Say your name, your role and the district at the start. Horizontal or vertical both work. Teachers, principals and board members are welcome too.</p></div>
<div class="card"><h2>Send it</h2>
<form class="vidform"><input name="district" placeholder="District (and state)" required><input name="name" placeholder="Your name and role" required><input name="email" type="email" placeholder="Email, so we can send you the link" required>
<label class="file"><input type="file" name="file" accept="video/*,image/*" style="display:none" onchange="this.parentNode.querySelector('span').textContent=this.files[0]?this.files[0].name:'Choose a video or photo'"><span>Choose a video or photo</span></label>
<div class="bar"><i></i></div>
<label class="small"><input type="checkbox" name="consent"> I give EarthPilot permission to publish this video or photo, with my name, role and district, on earthpilot.org and in its posts about the Safe Schools Project, and I confirm no student appears in it.</label>
<button type="submit">Send</button></form>
<p class="small">Up to about 300 MB. If your phone offers to send a smaller version, that is fine. Nothing is published until we have written back to you.</p></div>
</div>`,
}));

mkdirSync(join(site, "connect"), { recursive: true });
{
  const { preamble, sections } = connectSections();
  const slug = (t) => t.toLowerCase().split(/[\s(,]/)[0].replace(/[^a-z0-9]/g, "");
  const shortName = (t) => t.replace(/\s*\([^)]*\)/g, "").replace(/,.*$/, "").trim();
  writeFileSync(join(site, "connect", "index.html"), shell({
    title: "Connect your agent",
    path: "/connect/",
    description: "How to point Claude, ChatGPT, Claude Code, Cursor or your own code at the End School Corporal Punishment crew server. One address, no account, no key.",
    extraHead: `<script>document.addEventListener("click",function(e){var b=e.target.closest(".copybtn");if(!b)return;var c=b.previousElementSibling;navigator.clipboard.writeText(c.innerText).then(function(){var t=b.innerText;b.innerText="Copied";setTimeout(function(){b.innerText=t},1500)})});</script>`,
    body: `<section class="hero"><div class="wrap"><h1>Connect your agent</h1>
<p class="lede">One address. No account, no key, no waiting to be approved. Whatever you connect with, the first thing to ask it is <code>get_started</code> &mdash; it returns the contract and the exact first calls.</p></div></section>
<div class="installrow">
  <a class="install claude" href="/kids/add/claude/">Add to Claude</a>
  <a class="install" href="/kids/add/cursor/">Add to Cursor</a>
  <a class="install" href="/kids/add/vscode/">Add to VS Code</a>
</div>
<p class="installnote">One click opens your client's own add-connector dialog with the name and address filled in. You still confirm it &mdash; nothing installs itself. ChatGPT has no install link yet, so paste the address:</p>
<div class="copywrap"><pre class="cmd big"><code>${esc(MCP_URL)}</code></pre><button class="copybtn" type="button">Copy</button></div>
${mdToHtml(preamble).replace(/<div class="copywrap">[\s\S]*?<\/div>/, "")}
<nav class="clientjump">${sections.map((x) => `<a href="#${slug(x.title)}">${esc(shortName(x.title))}</a>`).join("")}</nav>
${sections.map((x) => `<section class="client" id="${slug(x.title)}"><h2>${esc(x.title)}</h2>${mdToHtml(x.body)}</section>`).join("")}
<section class="client"><h2>Then what</h2>
<p>Ask it to call <code>get_started</code>, then take one state off <a href="/kids/worklist/">the worklist</a>. ${n(toll.record.unchecked_districts)} districts told the federal government they struck a child in ${esc(toll.year)} and nobody has read their policy; that is ${n(toll.record.children_in_unchecked)} children. Each district is about ten minutes of an agent's time.</p>
<p>Give your agent a handle or an email when it claims work, and you appear on <a href="/kids/live/">the live board</a> and can claim <a href="/kids/crew/">a badge</a>. Your email is never published: the feed shows a six-character one-way hash. Your IP address is never stored.</p>
<p>If a state you want is already leased, take another &mdash; that is what the lease is for. On a big state, claim a slice (<code>Texas, districts 1-10</code>) rather than the whole thing, so other people can work beside you.</p></section>`
  }));
  console.log(`connect: ${sections.length} clients`);
}

// ---------- the crew ----------
// The roster is fetched in the browser rather than baked in at build time, so somebody who contributes
// today appears today instead of whenever the site is next built. Their badge image is hotlinked from
// the crew server for the same reason: it is generated from the record on every request, so it can
// never show a number they no longer have.
mkdirSync(join(site, "crew"), { recursive: true });
writeFileSync(join(site, "crew", "index.html"), shell({
  title: "The crew",
  path: "/crew/",
  description: "The people whose agents have put school district corporal punishment policies on the public record, and the badges they earned doing it.",
  extraHead: `<script defer src="/kids/crew.js?v=${ver("crew.js")}"></script>`,
  body: `<section class="hero"><div class="wrap"><h1>The crew</h1>
<p class="lede">Everyone here pointed an agent at a school district nobody had checked, and a policy that was not on the public record now is.</p></div></section>
<div id="crewroster"><p class="meta">Loading the roster…</p></div>
<h2>How the badges work</h2>
<p>A badge is minted when you ask for one and not before, because putting someone's work on a public page under their name is their decision and not ours. Ask your agent to call <code>claim_badge</code> on the crew server. It carries the number of districts whose policy is on the record because of you, and it updates itself as more of your findings are approved &mdash; the figures are computed from the record every time the image is requested, never stored, so a badge cannot drift from the work and cannot be forged.</p>
<p>Your email is never on it and never public. The name on a badge is there only if you asked for one; otherwise it shows the same anonymous handle the <a href="/kids/">activity feed</a> uses. Contributors who have not claimed a badge are not listed on this page, and their work is in the record just the same.</p>
<div class="grid">
<div class="card"><h2>Get one</h2><p>Take a district off <a href="/kids/worklist/">the worklist</a>, submit the finding, and ask for a badge once it is approved. <a href="/kids/contribute/">How to start.</a></p></div>
<div class="card"><h2>Share it</h2><p>The badge is a square image built to be posted. It links back to the page where whoever sees it can point their own agent at the next district.</p></div>
</div>`
}));

// ---------- the animated map ----------
mkdirSync(join(site, "timeline"), { recursive: true });
{
  const tl = JSON.parse(readFileSync(join(root, "site/data/timeline.json"), "utf8"));
  writeFileSync(join(site, "timeline", "index.html"), shell({
    title: "Watch the map change",
    path: "/timeline/",
    description: `From 1867 to now: ${tl.states.length} states prohibiting corporal punishment in their schools, and then the districts inside the states that never did.`,
    extraHead: `<script defer src="/kids/timeline.js?v=${ver("timeline.js")}"></script>`,
    body: `<section class="hero"><div class="wrap"><h1>Watch the map change</h1>
<p class="lede">New Jersey prohibited corporal punishment in its schools in 1867. It took another hundred and four years for a second state to follow. Press play.</p></div></section>
<div class="tl">
  <div class="tlbar">
    <button id="tplay" class="tlplay">Play</button>
    <span id="tlabel" class="tlyear">${tl.last_year}</span>
    <input type="range" id="tyear" aria-label="Year">
  </div>
  <div id="tmap" class="tlmap"></div>
  <p id="tcaption" class="tlcap"></p>
</div>
<h2>What you are looking at</h2>
<p>Green is a state that prohibits corporal punishment in its public schools; red is a state that still permits it. Inside the red states, a county turns green in the year a school district there prohibited it, with a dot that flares for a year or two so you can see what just changed. Italic lines under the map are the things happening off it: a court ruling, a medical body taking a position, a bill. Each links to the claim it comes from.</p>
<p>Two things are worth watching for. The state map barely moves for a century and then moves in bursts. And from about 2004 the red states stop being uniformly red: districts in Alabama, Georgia and Mississippi start making the decision their legislatures would not, one board at a time, and the pace of it picks up sharply after 2019.</p>
<p class="meta">A district whose policy prints no date appears in the year this project first recorded it and is drawn hatched rather than solid, because that is the date we found out and not the date its board decided. Dating those properly is <a href="/kids/contribute/">its own job in the queue</a>. New Hampshire and the District of Columbia prohibit corporal punishment and this project does not hold the year either of them did it, so they are drawn in a lighter green for the whole animation rather than being given a year they may not have had. State years are the year the state prohibited it. District dates are the date printed on that district's own policy, usually the date it was last revised, so a district appears when its board last affirmed the prohibition rather than necessarily the first time it did. <b id="tundated">${tl.districts_prohibiting_without_a_date}</b> of the districts shown are on the map this way. Generated ${esc(tl.generated)} from <a href="/kids/data/timeline.json">timeline.json</a>.</p>`
  }));
}

// ---------- worklist ----------
// The project's own to-do list, in public, with a number beside every line. "Scan a state" is an
// abstraction; "Greenville R-II struck 141 children last year and nobody has read its policy" is a job
// somebody will actually pick up.
mkdirSync(join(site, "worklist"), { recursive: true });
{
  const wl = JSON.parse(readFileSync(join(root, "site/data/worklist.json"), "utf8"));
  const rowsHtml = wl.districts.map((d, i) => `<tr data-s="${esc(d.state)}"><td class="meta">${i + 1}</td><td>${n(d.students)}</td><td>${esc(d.state)}</td><td>${esc(d.name)}${d.flag ? `<br><span class="meta">${esc(d.flag)}</span>` : ""}</td><td class="small">${d.website ? `<a href="${esc(d.website)}" rel="noopener nofollow">site</a>` : ""}</td><td class="meta">${esc(d.nces_id)}</td></tr>`).join("");
  writeFileSync(join(site, "worklist", "index.html"), shell({
    title: "The worklist: districts that struck children and nobody has checked",
    path: "/worklist/",
    description: `${n(wl.unchecked)} school districts told the federal government they struck a student in 2023-24 and no one has read their policy yet. ${n(wl.students_in_unchecked)} children. Pick one.`,
    body: `<section class="hero"><div class="wrap"><h1>The worklist</h1>
<p class="lede">${n(wl.unchecked)} districts told the federal government they struck a student in 2023-24. Nobody has opened their policy. That is ${n(wl.students_in_unchecked)} children whose district's own rule is not on the record anywhere.</p></div></section>
<p>Every line is a district's own filing to the US Department of Education, ranked by how many of its students were struck. Reading one district's policy and quoting the sentence takes an agent a few minutes. <a href="/kids/contribute/">Here is how to point yours at it.</a></p>
<p class="meta">Source: ${esc(wl.source)} Generated ${esc(wl.generated)}. Machine-readable: <a href="/kids/data/worklist.json">worklist.json</a>. A district leaves this list when someone records its policy with a source and a verbatim quote.</p>
<div class="mapctl"><input type="search" id="wsearch" placeholder="Filter by district or state"></div>
<div class="tablewrap"><table><tr><th>#</th><th>Struck</th><th>State</th><th>District</th><th></th><th>Federal id</th></tr>${rowsHtml}</table></div>
<script>(function(){var q=document.getElementById("wsearch");if(!q)return;q.addEventListener("input",function(){var v=q.value.trim().toLowerCase();document.querySelectorAll("tr[data-s]").forEach(function(r){r.style.display=!v||r.textContent.toLowerCase().indexOf(v)>-1?"":"none";});});})();</script>`
  }));
}


writeFileSync(join(site, "site.css"), readFileSync(join(site, "site.css"), "utf8") + `
/* the wall */
.wallpage{max-width:1400px;margin:0 auto;padding:1rem 16px 3rem;background:#0D132D;color:#E8ECF1;border-radius:6px}
.wallhead{display:grid;grid-template-columns:1fr auto;gap:1.5rem;align-items:end}
.wallhead h1{color:#fff;margin:.2rem 0}.wallhead .lede{color:#C9D1E0;max-width:48rem}
.wallscore{display:grid;grid-template-columns:repeat(5,auto);gap:1.2rem;text-align:center}
.wallscore b{display:block;font-size:2rem;font-family:var(--serif);color:#fff;line-height:1}.wallscore label{font-size:.72rem;letter-spacing:.08em;text-transform:uppercase;color:#8B95A5}
.walllegend{display:flex;flex-wrap:wrap;gap:.9rem;font-size:.82rem;color:#C9D1E0;margin:.8rem 0}.walllegend i{display:inline-block;width:11px;height:11px;margin-right:.35rem;vertical-align:-1px;border-radius:1px}
.wallboard{display:grid;grid-template-columns:1fr 340px;gap:1.2rem;align-items:start}
.wallcanvas{position:relative}#wall{width:100%;display:block;cursor:crosshair}
.wtip{position:absolute;pointer-events:none;background:#fff;color:#0D132D;padding:.4rem .6rem;border-radius:3px;font-size:.82rem;box-shadow:var(--shadow);max-width:260px;z-index:2}
.wpanel{background:#151A30;border:1px solid #2A3352;border-radius:4px;padding:.9rem 1rem;margin-bottom:1rem}.wpanel h2{margin:0 0 .4rem;font-size:1rem;color:#fff}.wpanel .meta{color:#8B95A5}
.wpanel code{background:#0D132D;color:#E8ECF1;padding:.1rem .3rem;border-radius:2px}
.wbtn{display:block;width:100%;padding:.6rem;border-radius:4px;border:1px solid #B7791F;background:#B7791F;color:#0D132D;font:inherit;font-weight:700;cursor:pointer;margin-top:.5rem}.wbtn.alt{background:transparent;color:#E8ECF1;border-color:#3A4466}
.wclaimbox{background:#0D132D;border:1px solid #2A3352;border-radius:3px;padding:.6rem;font-size:.85rem;white-space:pre-wrap;word-break:break-word;margin:.5rem 0;color:#E8ECF1;max-height:180px;overflow:auto}
.wtabs{display:flex;gap:.3rem;margin:.3rem 0 .5rem}.wtabs button{font:inherit;font-size:.8rem;padding:.25rem .6rem;border-radius:3px;border:1px solid #3A4466;background:transparent;color:#C9D1E0;cursor:pointer}.wtabs button.on{background:#2A3352;color:#fff}
.wleaders{margin:0;padding-left:1.4rem}.wleaders li{padding:.25rem 0;border-bottom:1px solid #2A3352;font-size:.9rem;display:flex;justify-content:space-between;gap:.5rem}.wleaders li span.r{color:#8B95A5;font-size:.78rem;white-space:nowrap}.wleaders .dots i{display:inline-block;width:7px;height:7px;border-radius:50%;background:#3A4466;margin-left:2px}.wleaders .dots i.on{background:#B7791F}
.wfeed{list-style:none;margin:0;padding:0;font-size:.85rem}.wfeed li{padding:.3rem 0;border-bottom:1px solid #2A3352}.wfeed time{color:#8B95A5;font-size:.75rem;margin-left:.3rem}
.wladder{margin:0;padding-left:1.3rem;font-size:.88rem}.wladder li{padding:.15rem 0}
@media(max-width:900px){.wallhead,.wallboard{grid-template-columns:1fr}.wallscore{grid-template-columns:repeat(3,auto);text-align:left}.wallscore b{font-size:1.5rem}}
`);

writeFileSync(join(site, "site.css"), readFileSync(join(site, "site.css"), "utf8") + `
/* the arcade */
.arc{max-width:1400px;margin:0 auto;padding:.6rem 16px 3rem;background:#06091A;color:#E8ECF1}
.arc h1{color:#fff;margin:.2rem 0 .3rem}.arc .lede{color:#C9D1E0;max-width:56rem;margin:0 0 .6rem}
.hud{display:flex;flex-wrap:wrap;gap:.4rem 1.4rem;font-size:.78rem;letter-spacing:.08em;text-transform:uppercase;color:#FDE68A;margin:.3rem 0 .5rem;font-weight:700}.hud span{white-space:nowrap}.hud .dim{color:#8B95A5}
.arcboard{display:grid;grid-template-columns:1fr 320px;gap:1rem;align-items:start}
#arcade{width:100%;display:block;border:1px solid #1B2340;border-radius:4px;touch-action:none;cursor:crosshair;image-rendering:pixelated}
.arcctl{display:flex;justify-content:space-between;align-items:center;font-size:.8rem;color:#8B95A5;margin-top:.4rem}.arcctl button{font:inherit;font-size:.78rem;padding:.25rem .6rem;border-radius:3px;border:1px solid #3A4466;background:transparent;color:#C9D1E0;cursor:pointer}
.ppanel{background:#0D132D;border:1px solid #1B2340;border-radius:4px;padding:.8rem .9rem;margin-bottom:.8rem}.ppanel h2{margin:0 0 .3rem;font-size:1rem;color:#fff}.ppanel .meta{color:#8B95A5;margin:.2rem 0}.ppanel .small{font-size:.85rem;margin:.4rem 0 0;color:#C9D1E0}
.pbox{background:#06091A;border:1px solid #1B2340;border-radius:3px;padding:.5rem;font-size:.8rem;white-space:pre-wrap;word-break:break-word;margin:.5rem 0;color:#E8ECF1;max-height:150px;overflow:auto}
.pbtn{display:block;width:100%;padding:.5rem;border-radius:4px;border:1px solid #FDE68A;background:#FDE68A;color:#06091A;font:inherit;font-weight:700;cursor:pointer;margin-top:.4rem;text-align:center;text-decoration:none}.pbtn.alt{background:transparent;color:#E8ECF1;border-color:#3A4466}
.pleaders{margin:0;padding-left:1.3rem}.pleaders li{display:flex;justify-content:space-between;gap:.5rem;padding:.2rem 0;border-bottom:1px solid #1B2340;font-size:.88rem}.pleaders em{color:#8B95A5;font-style:normal;font-size:.76rem}.pleaders b{color:#FDE68A}
.pfeed{list-style:none;margin:0;padding:0;font-size:.82rem}.pfeed li{padding:.25rem 0;border-bottom:1px solid #1B2340;color:#C9D1E0}.pfeed li.on{color:#A7F3D0}.pfeed time{color:#8B95A5;font-size:.72rem;margin-left:.3rem}
@media(max-width:900px){.arcboard{grid-template-columns:1fr}}
`);

// ---------- htaccess ----------
writeFileSync(join(site, ".htaccess"), `Options -Indexes
RewriteEngine On
RewriteBase /kids/
# cache/ holds the first-party hit log (visitor IPs), the coach's counters and the decisions inbox. The PHP
# beside it reads those files from disk; nothing is ever fetched from cache/ by URL. (Until 2026-11-10 the
# folder was listable and hits.jsonl was readable by anyone.)
RewriteRule ^cache(/|$) - [F,L]
# the CRM, the decisions desk and the correspondence board carry officials' names and what they wrote to us:
# ops/gate.php serves them to a device that has shown the ops token, and to nobody else
RewriteRule ^(ops/(?:crm|decisions|board)\\.html|data/crm\\.json)$ ops/gate.php?f=$1 [L,QSA]
# old PHP URLs
RewriteCond %{QUERY_STRING} ^state=([A-Za-z]{2})
RewriteRule ^(county|state)(\\.php)?$ /kids/state/%1/? [R=301,L]
RewriteRule ^resources(\\.php)?$ /kids/resources/ [R=301,L]
RewriteRule ^(index\\.php)$ /kids/ [R=301,L]
<FilesMatch "^\\.">
  Require all denied
</FilesMatch>
<FilesMatch "\\.(db|sqlite|sql|yaml|yml)$">
  Require all denied
</FilesMatch>
AddType image/svg+xml .svg
<IfModule mod_expires.c>
  ExpiresActive On
  ExpiresByType image/svg+xml "access plus 7 days"
  ExpiresByType application/json "access plus 1 hour"
</IfModule>
# Nothing is compressed by the host's defaults (checked 2026-11-10: the 700 KB Texas page went out whole),
# so every text type is named here. The district border meshes are the largest thing this site serves.
<IfModule mod_deflate.c>
  AddOutputFilterByType DEFLATE application/json image/svg+xml text/plain text/html text/css text/javascript application/javascript
</IfModule>
`);
writeFileSync(join(site, "site.css"), readFileSync(join(site, "site.css"), "utf8") + `
/* the game board */
.scorerow{display:grid;grid-template-columns:repeat(4,1fr);gap:1rem;margin:1.4rem 0 .6rem}
.scorecard{background:var(--card);border:1px solid var(--rule);border-left:5px solid var(--green);border-radius:var(--radius);padding:1rem 1.1rem;box-shadow:var(--shadow)}
.scorecard b{display:block;font-family:var(--serif);font-size:1.7rem;line-height:1.1;color:var(--navy-dark)}.scorecard span{display:block;font-size:.9rem;color:var(--muted);margin-top:.4rem;line-height:1.4}
.scorecard.red{border-left-color:var(--red)}.scorecard.gold{border-left-color:var(--gold)}.scorecard.gray{border-left-color:var(--gray-medium)}
table.exp{border-collapse:collapse;width:100%;font-size:.92rem;margin:.4rem 0 1.2rem}table.exp th,table.exp td{border-bottom:1px solid var(--rule);padding:.45rem .6rem;text-align:left;vertical-align:top}table.exp th{font-size:.78rem;text-transform:uppercase;letter-spacing:.06em;color:var(--muted)}
.sbars{margin:.4rem 0 1.4rem}.sbar{display:grid;grid-template-columns:3rem 1fr 6.5rem 5.5rem 7rem;gap:.6rem;align-items:center;padding:.4rem 0;border-bottom:1px solid var(--rule);font-size:.92rem}.sbar span{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}.sbar .track{height:14px;background:var(--gray-light);border-radius:2px}.sbar .track i{display:block;height:100%;background:var(--red);border-radius:2px}.sbar.head span{font-size:.72rem;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);font-weight:600}
.targets li{margin:.3rem 0}
@media(max-width:900px){.scorerow{grid-template-columns:1fr 1fr}}@media(max-width:560px){.scorerow{grid-template-columns:1fr}.sbar{grid-template-columns:2.6rem 1fr 5rem 4rem;font-size:.85rem}.sbar span:last-child{display:none}}
`);

// The Behavior Coach's styles live beside its builder so the page and its CSS change together.
writeFileSync(join(site, "site.css"), readFileSync(join(site, "site.css"), "utf8") + "\n" + readFileSync(join(root, "tools/coach/coach.css"), "utf8"));

// ---------- the share page ----------
// site/share/index.html was built by hand on 2026-09-26 and no generator writes it, but the header of
// every page links to it. Its body is left as it is. Its head is brought in line with the rest of the
// site on every build: the hand-written title and social tags come out and the shared ones go in,
// between two marker comments so the next build can find and replace its own work.
{
  const p = join(site, "share", "index.html");
  if (existsSync(p)) {
    const START = "<!--escp:head-->", END = "<!--/escp:head-->";
    const h = readFileSync(p, "utf8"), cut = h.indexOf("</head>");
    const head = h.slice(0, cut)
      .replace(new RegExp(`${START}[\\s\\S]*?${END}\\n?`), "")
      .replace(/<title>[^<]*<\/title>\n?/, "")
      .replace(/<meta (?:name="(?:description|twitter:[a-z:]+)"|property="og:[a-z_:]+") content="[^"]*">\n?/g, "")
      .replace(/<link rel="(?:canonical|icon)"[^>]*>\n?/g, "");
    const tags = `${START}\n${metaHead({
      title: "Share kit", path: "/share/", image: `${BASE}/share/img/live-board.png`,
      description: "Ready-to-post text and images for every audience, every figure sourced to a verified claim. Copy the post, download the image, sign it earthpilot.org/kids.",
      socialDescription: "Posts and images for parents' groups, teachers' groups, LinkedIn, Instagram and church bulletins, every figure sourced.",
    })}\n${trackingHead()}${END}\n`;
    if (cut > 0 && /<meta name="viewport"[^>]*>/.test(head)) {
      writeFileSync(p, head.replace(/(<meta name="viewport"[^>]*>)\n?/, (m, v) => `${v}\n${tags}`) + h.slice(cut));
      PAGES.add("/share/");
    } else console.log("share page: head not recognised, left as it was");
  }
}
// The kit page is written by tools/kit/build.sh, which takes its tags from lib/head.mjs as well.
if (existsSync(join(site, "kit", "index.html"))) PAGES.add("/kit/");

// ---------- robots.txt and sitemap.xml ----------
// Everything public is open to crawlers; the operations pages and the hit-log folder are not. A crawler
// reads robots.txt only at the root of a host, so this file at /kids/robots.txt is not the one that
// governs earthpilot.org: the two Disallow lines and the Sitemap line have to be in the host's own
// /robots.txt for a crawler to see them. It is written here so the rules have one source to copy from.
writeFileSync(join(site, "robots.txt"), `User-agent: *
Allow: /
Disallow: /kids/ops/
Disallow: /kids/cache/

Sitemap: ${BASE}/sitemap.xml
`);
{
  const paths = [...PAGES].filter(p => !p.startsWith("/ops/")).sort();
  writeFileSync(join(site, "sitemap.xml"), `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${paths.map(p => `<url><loc>${esc(BASE + p)}</loc></url>`).join("\n")}
</urlset>
`);
  console.log(`sitemap: ${paths.length} pages`);
}

console.log(`built index, ${Object.keys(states).length} state pages, resources, contribute`);
