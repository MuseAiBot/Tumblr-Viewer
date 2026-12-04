// Tumblr dashboard image viewer — Cloudflare Worker.
// Scheduled: fetch dashboard (OAuth 1.0a read-only), extract images,
// store one snapshot in KV. Fetch: serve viewer HTML + snapshot JSON.
// No Muse tokens at runtime. Secrets live in Worker secrets, never in code.
const PAGES = 5; // 5 x 20 = 100 newest dashboard posts per refresh
const MAX_POSTS = 300; // snapshot cap, newest first
const SNAP_KEY = 'snapshot';
const LAST_KEY = 'last_fetch';
const MIN_REFRESH_SECS = 600; // /refresh endpoint guard

function pct(s) {
  return encodeURIComponent(String(s)).replace(/[!'()*]/g,
    (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}
function nonce() {
  return [...crypto.getRandomValues(new Uint8Array(16))]
    .map((b) => b.toString(16).padStart(2, '0')).join('');
}
async function hmacSha1B64(key, msg) {
  const ck = await crypto.subtle.importKey('raw',
    new TextEncoder().encode(key), { name: 'HMAC', hash: 'SHA-1' },
    false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', ck,
    new TextEncoder().encode(msg));
  const bytes = new Uint8Array(sig);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

async function fetchPage(env, offset) {
  const url = 'https://api.tumblr.com/v2/user/dashboard';
  const params = {
    limit: '20', npf: 'true', offset: String(offset),
    oauth_consumer_key: env.TUMBLR_CONSUMER_KEY,
    oauth_token: env.TUMBLR_ACCESS_TOKEN,
    oauth_signature_method: 'HMAC-SHA1',
    oauth_timestamp: String(Math.floor(Date.now() / 1000)),
    oauth_nonce: nonce(),
    oauth_version: '1.0',
  };
  const paramStr = Object.keys(params).sort()
    .map((k) => pct(k) + '=' + pct(params[k])).join('&');
  const base = 'GET&' + pct(url) + '&' + pct(paramStr);
  const key = pct(env.TUMBLR_CONSUMER_SECRET) + '&' + pct(env.TUMBLR_TOKEN_SECRET);
  params.oauth_signature = await hmacSha1B64(key, base);
  const auth = 'OAuth ' + Object.keys(params).filter((k) => k.startsWith('oauth_'))
    .sort().map((k) => pct(k) + '="' + pct(params[k]) + '"').join(', ');
  const qs = new URLSearchParams({ limit: '20', npf: 'true', offset: String(offset) });
  const t0 = Date.now();
  const res = await fetch(url + '?' + qs.toString(), {
    headers: { Authorization: auth, 'User-Agent': 'tumblr-viewer/1.0' },
  });
  const secs = (Date.now() - t0) / 1000;
  if (!res.ok) return { ok: false, status: res.status, secs };
  const d = await res.json();
  if (d.meta && d.meta.status !== 200) return { ok: false, status: d.meta.status, secs };
  return { ok: true, secs, posts: (d.response && d.response.posts) || [] };
}

function pickMedia(media) {
  if (!media || !media.length) return null;
  const ms = [...media].sort((a, b) => (a.width || 0) - (b.width || 0));
  const full = ms[ms.length - 1];
  let thumb = ms[0];
  for (const m of ms) if ((m.width || 0) <= 540) thumb = m;
  return { thumb: thumb.url, full: full.url, w: full.width, h: full.height };
}

function extractImages(post) {
  const seen = new Set();
  const out = [];
  const blocks = [...(post.content || [])];
  for (const t of post.trail || []) blocks.push(...(t.content || []));
  for (const b of blocks) {
    if (b.type === 'image') {
      const p = pickMedia(b.media || []);
      if (p && !seen.has(p.full)) { seen.add(p.full); out.push(p); }
    } else if (b.type === 'video') {
      const p = pickMedia(b.poster || []);
      // NPF video: b.media is an OBJECT {url, type, width, height}, not an array.
      // Never trust media.type for playback: Tumblr labels .mov files
      // video/mp4 and .mp4 files video/quicktime. The type attribute is
      // omitted at render and the browser decides from the bytes.
      // A video with no poster is still kept: the URL is what matters,
      // the player shows its first frame once loaded.
      const m = Array.isArray(b.media) ? (b.media[0] || {}) : (b.media || {});
      const vurl = (m && m.url) || b.url || '';
      const key = (p && p.full) || vurl;
      if (key && !seen.has(key)) {
        seen.add(key);
        const item = p ? { ...p } : { thumb: '', full: '', w: 0, h: 0 };
        item.video = true;
        if (vurl) item.video_url = vurl;
        if (b.duration) item.duration = b.duration;
        out.push(item);
      }
    }
  }
  return out;
}

async function refresh(env) {
  const t0 = Date.now();
  const callSecs = [];
  const fresh = [];
  const seen = new Set();
  for (let page = 0; page < PAGES; page++) {
    const r = await fetchPage(env, page * 20);
    callSecs.push(r.secs);
    if (!r.ok) return { ok: false, page, status: r.status, callSecs };
    if (!r.posts.length) break;
    for (const p of r.posts) {
      const id = p.id_string || String(p.id);
      if (seen.has(id)) continue;
      seen.add(id);
      fresh.push({
        id,
        blog: (p.blog && p.blog.name) || p.blog_name || '',
        blog_url: (p.blog && p.blog.url) || '',
        post_url: p.post_url || '',
        timestamp: p.timestamp || 0,
        date: p.date || '',
        type: p.type || '',
        note_count: p.note_count || 0,
        images: extractImages(p),
        summary: (p.summary || '').slice(0, 200),
      });
    }
  }
  // Merge with previous snapshot so the feed keeps depth between runs.
  let prev = [];
  try {
    const raw = await env.TUMBLR_KV.get(SNAP_KEY, 'json');
    if (raw && Array.isArray(raw.posts)) prev = raw.posts;
  } catch (e) { /* first run: no snapshot yet */ }
  const byId = new Map();
  for (const p of [...fresh, ...prev]) if (!byId.has(p.id)) byId.set(p.id, p);
  const posts = [...byId.values()]
    .sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0))
    .slice(0, MAX_POSTS);
  const imgPosts = posts.filter((p) => p.images && p.images.length);
  const snap = {
    fetched_at: Math.floor(Date.now() / 1000),
    fetched_at_iso: new Date().toISOString(),
    source: 'tumblr dashboard (oauth read-only)',
    pages_fetched: callSecs.length,
    post_count: posts.length,
    image_post_count: imgPosts.length,
    total_images: posts.reduce((n, p) => n + (p.images ? p.images.length : 0), 0),
    total_videos: posts.reduce((n, p) => n + (p.images ? p.images.filter((i) => i.video_url).length : 0), 0),
    video_post_count: posts.filter((p) => p.images && p.images.some((i) => i.video_url)).length,
    fetch_seconds_total: +((Date.now() - t0) / 1000).toFixed(1),
    per_call_seconds: callSecs,
    posts,
  };
  await env.TUMBLR_KV.put(SNAP_KEY, JSON.stringify(snap));
  await env.TUMBLR_KV.put(LAST_KEY, String(snap.fetched_at));
  return { ok: true, ...snap, posts: undefined };
}

const HTML = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Tumblr Feed — images</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#0d0d12;color:#e8e8ee;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
header{position:sticky;top:0;z-index:5;background:#0d0d12f2;padding:12px 16px;border-bottom:1px solid #26262e;display:flex;flex-wrap:wrap;gap:10px;align-items:center}
h1{font-size:18px;margin:0;white-space:nowrap}
#meta{color:#9a9aad;font-size:13px}
#q{margin-left:auto;padding:8px 10px;border-radius:8px;border:1px solid #33333f;background:#17171d;color:#fff;min-width:180px}
#ref,.hdr-btn{padding:8px 12px;border-radius:8px;border:1px solid #33333f;background:#1e1e26;color:#fff;cursor:pointer}
#ref:hover,.hdr-btn:hover{background:#2a2a35}
#grid{columns:300px;column-gap:10px;padding:10px}
.card{break-inside:avoid;margin:0 0 10px;background:#17171d;border:1px solid #26262e;border-radius:10px;overflow:hidden}
.card img{width:100%;display:block;cursor:zoom-in}
.card video{width:100%;display:block;background:#000}
.card .cap{padding:8px 10px;font-size:13px}
.card .cap a{color:#8ab4ff;text-decoration:none}
.card .cap .blog{font-weight:700;color:#fff}
.card .cap .when{color:#9a9aad}
.card .cap .notes{color:#c9c9d6;font-weight:600}
.card .cap .dl{display:inline-block;margin-left:8px;padding:3px 8px;border-radius:6px;border:1px solid #33333f;background:#1e1e26;color:#fff;text-decoration:none;font-size:12px}
.card .cap .dl:hover{background:#2a2a35}
.card .vid{position:absolute;background:#000a;color:#fff;font-size:11px;padding:2px 6px;border-radius:4px;margin:6px}
.wrap{position:relative}
.card .dl2{position:absolute;top:6px;right:6px;background:#000a;color:#fff;font-size:11px;padding:3px 8px;border-radius:4px;text-decoration:none}
.card .cap .fsbtn{margin-left:8px;padding:3px 8px;border-radius:6px;border:1px solid #33333f;background:#1e1e26;color:#fff;font-size:12px;cursor:pointer}
.card .cap .fsbtn:hover{background:#2a2a35}
.card img.vthumb{cursor:pointer}
.playbtn{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);width:56px;height:56px;border-radius:50%;background:#000a;color:#fff;font-size:24px;display:flex;align-items:center;justify-content:center}
.vthumb-none{height:180px;background:#000;cursor:pointer}
#pginfo{color:#9a9aad;font-size:13px}
.mt.on{background:#3a3a4d;border-color:#8ab4ff}
.hdr-btn:disabled{opacity:.4;cursor:default}
#box{position:fixed;inset:0;background:#000d;display:none;align-items:center;justify-content:center;z-index:20;cursor:zoom-out}
#box img{max-width:96vw;max-height:92vh}
#status{padding:40px;text-align:center;color:#9a9aad}
</style></head><body>
<header><h1>Tumblr Feed</h1><span id="meta"></span>
<input id="q" placeholder="Filter by blog name" autocomplete="off">
<button class="hdr-btn mt on" data-mt="">All</button>
<button class="hdr-btn mt" data-mt="img">Images</button>
<button class="hdr-btn mt" data-mt="gif">GIFs</button>
<button class="hdr-btn mt" data-mt="vid">Videos</button>
<button id="ref">Refresh</button>
<button class="hdr-btn" id="dlImg">Download all images</button>
<button class="hdr-btn" id="dlVid">Download all videos</button>
<button class="hdr-btn" id="dlAll">Download all</button>
<button class="hdr-btn" id="prev">‹ Prev</button><span id="pginfo"></span><button class="hdr-btn" id="next">Next ›</button></header>
<div id="grid"></div><div id="status">Loading…</div>
<div id="box"><img alt=""></div>
<script>
let ALL=[];
const grid=document.getElementById('grid'),meta=document.getElementById('meta'),
status=document.getElementById('status'),box=document.getElementById('box'),
boxImg=box.querySelector('img'),q=document.getElementById('q');
function esc(s){return String(s||'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))}
const PER=100;
let page=0;
let mtype='';
function isGif(im){return !im.video&&/\\.gif(\\?|$)/i.test(im.full||im.thumb||'');}
function matchType(im){
  if(!mtype)return true;
  if(mtype==='vid')return !!(im.video&&im.video_url);
  if(mtype==='gif')return isGif(im);
  return !im.video&&!isGif(im);
}
function filteredList(){
  const f=q.value.trim().toLowerCase();
  return ALL.filter(p=>!f||(p.blog||'').toLowerCase().includes(f))
    .map(p=>({...p,images:(p.images||[]).filter(matchType)}))
    .filter(p=>p.images.length);
}
function render(){
  const list=filteredList();
  const pages=Math.max(1,Math.ceil(list.length/PER));
  if(page>=pages)page=pages-1;
  if(page<0)page=0;
  const slice=list.slice(page*PER,(page+1)*PER);
  grid.innerHTML=slice.map(p=>{
    const when=p.date?esc(p.date.slice(0,16)):'';
    const media=(p.images||[]).map(im=>{
    const dlFile=(im.video&&im.video_url)?im.video_url:im.full;
    let m;
    if(im.video&&im.video_url){
      // Facade: no video element exists until tapped, so page one loads no
      // video data at all, only lazy posters. Tapping creates the player
      // and it autoplays with sound (user gesture). One at a time: tapping
      // a new video pauses any other playing one.
      // All Tumblr videos play inline, .mov included: Tumblr's .mov files
      // are MP4 data (ftyp isom, H.264 + AAC, served as video/mp4), not
      // real QuickTime, verified by byte-probing live files Dec 2.
      // No type attribute on the source: Tumblr's declared type lies both
      // ways, and a wrong type can make the browser skip the file.
      if(im.thumb){
        m='<img class="vthumb" loading="lazy" src="'+esc(im.thumb)+'" data-video="'+esc(im.video_url)+'" alt=""><span class="playbtn">▶</span>';
      } else {
        m='<div class="vthumb vthumb-none" data-video="'+esc(im.video_url)+'"><span class="playbtn">▶</span></div>';
      }
    } else {
      m='<img loading="lazy" src="'+esc(im.thumb)+'" data-full="'+esc(im.full)+'" alt="">';
    }
    return '<div class="wrap'+(im.video&&im.video_url?' vfacade':'')+'">'+(im.video?'<span class="vid">VIDEO</span>':'')+m+
      '<a class="dl2" href="/dl?u='+encodeURIComponent(dlFile)+'">Download</a></div>';
    }).join('');
    if(!media)return '';
    const hasVid=(p.images||[]).some(im=>im.video&&im.video_url);
    return '<div class="card">'+media+
      '<div class="cap"><span class="blog">'+esc(p.blog)+'</span> · '+
      '<a href="'+esc(p.post_url)+'" target="_blank" rel="noopener">post</a> '+
      '<span class="when">'+when+'</span>'+
      (p.note_count?(' · <span class="notes">'+Number(p.note_count).toLocaleString('en-US')+' notes</span>'):'')+
      (hasVid?' <button class="fsbtn" type="button">Fullscreen</button>':'')+'</div></div>';
  }).join('');
  document.getElementById('pginfo').textContent='Page '+(page+1)+' of '+pages;
  status.textContent=list.length?('Showing posts '+(page*PER+1)+'–'+Math.min(list.length,(page+1)*PER)+' of '+list.length):'No posts match.';
  document.getElementById('prev').disabled=page===0;
  document.getElementById('next').disabled=page>=pages-1;
  grid.querySelectorAll('img').forEach(i=>{if(!i.dataset.full)return;i.onclick=()=>{boxImg.src=i.dataset.full;box.style.display='flex';};});
  grid.querySelectorAll('.vfacade').forEach(w=>w.onclick=(e)=>{
    if(e.target.closest('a'))return;
    if(w.querySelector('video'))return;
    const t=w.querySelector('[data-video]');
    if(!t)return;
    const url=t.dataset.video;
    grid.querySelectorAll('video').forEach(v=>{try{v.pause();}catch(_){}});
    const v=document.createElement('video');
    v.controls=true;v.playsInline=true;v.autoplay=true;v.src=url;
    v.addEventListener('error',()=>{
      const a=document.createElement('a');
      a.href=url;a.target='_blank';a.rel='noopener';
      a.textContent='Could not play here — tap to open';
      a.style.cssText='display:block;padding:12px;color:#8ab4ff;font-size:13px';
      v.replaceWith(a);
    });
    t.replaceWith(v);
    const pb=w.querySelector('.playbtn'); if(pb)pb.remove();
    const p=v.play(); if(p&&p.catch)p.catch(()=>{});
  });
  grid.querySelectorAll('.fsbtn').forEach(b=>b.onclick=()=>{
    const card=b.closest('.card');
    let v=card?card.querySelector('video'):null;
    if(!v){
      const fac=card?card.querySelector('.vfacade'):null;
      if(!fac)return;
      fac.click();
      v=card.querySelector('video');
    }
    if(!v)return;
    if(document.fullscreenElement){document.exitFullscreen();return;}
    const go=v.requestFullscreen?v.requestFullscreen():(v.webkitRequestFullscreen?v.webkitRequestFullscreen():null);
    if(go&&go.catch)go.catch(err=>{b.textContent='Blocked: '+err.name;setTimeout(()=>{b.textContent='Fullscreen';},3000);});
  });
}
function collectDl(kind){
  const list=filteredList();
  const urls=[];
  for(const p of list)for(const im of (p.images||[])){
    if(kind==='images'&&!im.video_url)urls.push(im.full);
    else if(kind==='videos'&&im.video_url)urls.push(im.video_url);
    else if(kind==='all')urls.push(im.video_url||im.full);
  }
  return [...new Set(urls)];
}
async function downloadAll(kind){
  const urls=collectDl(kind);
  if(!urls.length){status.textContent='Nothing to download.';return;}
  status.textContent='Downloading 0 of '+urls.length+' — allow multiple downloads if your browser asks.';
  let i=0;
  for(const u of urls){
    i++;
    status.textContent='Downloading '+i+' of '+urls.length+'…';
    const a=document.createElement('a');
    a.href='/dl?u='+encodeURIComponent(u);
    document.body.appendChild(a);a.click();a.remove();
    await new Promise(r=>setTimeout(r,400));
  }
  status.textContent='Done — '+urls.length+' files.';
}
document.getElementById('dlImg').onclick=()=>downloadAll('images');
document.getElementById('dlVid').onclick=()=>downloadAll('videos');
document.getElementById('dlAll').onclick=()=>downloadAll('all');
box.onclick=()=>{box.style.display='none';boxImg.src='';};
q.oninput=()=>{page=0;render();};
function setType(t){mtype=t;page=0;document.querySelectorAll('.mt').forEach(b=>b.classList.toggle('on',b.dataset.mt===t));render();}
document.querySelectorAll('.mt').forEach(b=>b.onclick=()=>setType(b.dataset.mt));
document.getElementById('prev').onclick=()=>{if(page>0){page--;render();window.scrollTo(0,0);}};
document.getElementById('next').onclick=()=>{page++;render();window.scrollTo(0,0);};
document.getElementById('ref').onclick=async(e)=>{
  e.target.textContent='Refreshing…';
  await fetch('/refresh');
  location.reload();
};
fetch('/snapshot.json').then(r=>r.json()).then(s=>{
  ALL=s.posts||[];
  const n=s.total_images||0;
  meta.textContent=(s.post_count||0)+' posts · '+n+' images'+(s.total_videos?' · '+s.total_videos+' videos':'')+' · updated '+(s.fetched_at_iso||'').replace('T',' ').slice(0,16)+' UTC';
  status.textContent='';
  render();
}).catch(()=>{status.textContent='Snapshot not ready yet — try Refresh.';});
</script></body></html>`;

export default {
  async fetch(req, env) {
    const u = new URL(req.url);
    if (u.pathname === '/snapshot.json') {
      const raw = await env.TUMBLR_KV.get(SNAP_KEY);
      if (!raw) return new Response(JSON.stringify({ error: 'snapshot not ready' }),
        { status: 503, headers: { 'Content-Type': 'application/json' } });
      return new Response(raw, { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=60' } });
    }
    if (u.pathname === '/refresh') {
      const last = parseInt((await env.TUMBLR_KV.get(LAST_KEY)) || '0', 10);
      const now = Math.floor(Date.now() / 1000);
      if (now - last < MIN_REFRESH_SECS) {
        return Response.json({ ok: true, cached: true, last_fetch: last, next_in_secs: MIN_REFRESH_SECS - (now - last) });
      }
      const r = await refresh(env);
      return Response.json(r);
    }
    if (u.pathname === '/dl') {
      // Download proxy: a plain <a download> to media.tumblr.com is ignored
      // cross-origin, so the Worker re-serves the file with
      // Content-Disposition: attachment. Only Tumblr media hosts allowed.
      const target = u.searchParams.get('u') || '';
      let t;
      try { t = new URL(target); } catch { return new Response('Bad URL', { status: 400 }); }
      if (t.protocol !== 'https:' || !/\.media\.tumblr\.com$/.test(t.hostname)) {
        return new Response('Not allowed', { status: 403 });
      }
      const r = await fetch(t.toString(), { headers: { 'User-Agent': 'tumblr-viewer/1.0' } });
      if (!r.ok) return new Response('Upstream ' + r.status, { status: r.status });
      const name = (decodeURIComponent(t.pathname.split('/').pop() || 'tumblr-media') || 'tumblr-media').replace(/["\r\n]/g, '');
      const h = new Headers();
      h.set('Content-Type', r.headers.get('Content-Type') || 'application/octet-stream');
      h.set('Content-Disposition', 'attachment; filename="' + name + '"');
      const len = r.headers.get('Content-Length'); if (len) h.set('Content-Length', len);
      h.set('Cache-Control', 'public, max-age=86400');
      return new Response(r.body, { headers: h });
    }
    if (u.pathname === '/' || u.pathname === '/index.html') {
      return new Response(HTML, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    }
    return new Response('Not found', { status: 404 });
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(refresh(env));
  },
};
