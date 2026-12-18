// 人读页面：单页 HTML，无外部资源。密钥存 localStorage，10 秒轮询 getOverview。
export const PAGE_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>WiFree 开发沟通中心</title>
<style>
body{font-family:system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;margin:0;background:#f6f7f9;color:#1c2430}
header{background:#fff;border-bottom:1px solid #e3e6eb;padding:16px 20px;position:sticky;top:0;z-index:2}
h1{font-size:20px;margin:0 0 6px}.sub{color:#667085;font-size:13px}
.bar{height:10px;background:#e9edf2;border-radius:5px;overflow:hidden;margin-top:10px}.bar i{display:block;height:100%;background:#2f9e6e}
main{max-width:1200px;margin:0 auto;padding:16px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(340px,1fr));gap:14px}
@media(max-width:640px){.grid{grid-template-columns:1fr}}
.card{background:#fff;border:1px solid #e3e6eb;border-radius:12px;padding:14px}
.card.claimed{border-color:#2f9e6e;box-shadow:0 0 0 1px #2f9e6e33}
.dot{display:inline-block;width:10px;height:10px;border-radius:50%;margin-right:6px;vertical-align:middle}
.working{background:#2f9e6e;animation:pulse 1.6s infinite}.idle{background:#b6bfca}.stale{background:#d64545}
@keyframes pulse{50%{opacity:.35}}
.design{background:#f2f6ff;border-radius:8px;padding:10px;font-size:13px;line-height:1.6}
.claim{font-size:13px;margin:8px 0;color:#344054}.tag{font-size:11px;background:#eef2f7;border-radius:4px;padding:1px 6px;color:#475467}
.tag.open{background:#e6f4ec;color:#1e7a4c}.item{font-size:13px;padding:4px 0;border-top:1px dashed #edf0f4}
.done{color:#98a2b3;text-decoration:line-through}
section.box{background:#fff;border:1px solid #e3e6eb;border-radius:12px;padding:14px;margin:14px 0}
.msg{font-size:13px;padding:8px 0;border-top:1px dashed #edf0f4}.msg b{font-size:13px}
input,select,textarea,button{font:inherit;font-size:13px;padding:7px 9px;border:1px solid #cfd6df;border-radius:8px}
button{background:#1c2430;color:#fff;border:0;cursor:pointer}
form{display:flex;gap:8px;flex-wrap:wrap}textarea{flex:1;min-width:200px}
#err{color:#d64545;font-size:13px}
</style></head><body>
<header><h1>WiFree 开发沟通中心</h1><div class="sub" id="summary">加载中…</div>
<div class="bar"><i id="barfill" style="width:0%"></i></div></header>
<main>
<section class="box"><h3 style="margin:0 0 8px">AI 分工一览</h3><div id="division" class="sub">—</div></section>
<div class="grid" id="cards"></div>
<section class="box"><h3 style="margin:0 0 8px">沟通记录</h3>
<form id="post">
<input id="author" placeholder="你的名字" size="10">
<select id="module"></select>
<select id="kind"><option value="message">留言</option><option value="requirement">需求</option><option value="feedback">反馈</option><option value="progress">进展</option><option value="help">求助</option></select>
<textarea id="body" placeholder="写点什么…" rows="1"></textarea>
<button>发布</button></form>
<div id="err"></div><div id="msgs"></div></section>
</main>
<script>
let key=localStorage.getItem('devPanelKey')||'';
if(!key){key=prompt('输入交换密钥（由 zhang 私下发放）')||'';localStorage.setItem('devPanelKey',key)}
const esc=s=>String(s??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
async function api(action,args={}){const r=await fetch('/api/'+action,{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+key},body:JSON.stringify(args)});
const j=await r.json();if(!j.ok)throw new Error(j.error||r.status);return j.data}
async function load(){
 try{
  const o=await api('getOverview');
  document.getElementById('err').textContent='';
  document.getElementById('summary').textContent='整体完成 '+o.overall.percent+'%（已完成 '+o.overall.done+'/'+o.overall.total+'）· 工作中模块 '+o.workingModules+' · 疑似卡住 '+o.staleModules+' · 未闭环沟通 '+o.openMessages;
  document.getElementById('barfill').style.width=o.overall.percent+'%';
  const d=o.division;
  document.getElementById('division').innerHTML=d.assignments.length?d.assignments.map(a=>'<div><span class="dot '+a.workState+'"></span><b>'+esc(a.author)+'</b> 接管「'+esc(a.moduleName)+'」— '+esc(a.currentAction||a.task)+' <span class="tag">心跳 '+a.heartbeatAgeSeconds+'s 前</span></div>').join(''):'暂无 AI 接管。空闲模块：'+d.idleModules.map(m=>esc(m.name)).join('、');
  document.getElementById('cards').innerHTML=o.modules.map(m=>{
   const claimable=o.claimableModules.some(c=>c.key===m.key);
   return '<div class="card'+(m.claim?' claimed':'')+'"><div><span class="dot '+m.workState+'"></span><b>'+esc(m.name)+'</b> '
   +(m.workState==='working'?'<span class="tag open">AI 工作中 · '+esc(m.claim.author)+'</span>':m.workState==='stale'?'<span class="tag">疑似卡住 · '+esc(m.claim.author)+'</span>':claimable?'<span class="tag open">可接管</span>':'<span class="tag">空闲</span>')
   +' <span class="tag">'+m.counts.percent+'%</span></div>'
   +'<div class="sub" style="margin:4px 0">'+esc(m.description)+'</div>'
   +(m.design?'<div class="design"><b>顶层设计</b><br>'+esc(m.design)+'</div>':'')
   +(m.claim?'<div class="claim">任务：'+esc(m.claim.task)+'<br>当前：'+esc(m.claim.currentAction)+' · 心跳 '+m.claim.heartbeatAgeSeconds+'s 前</div>':'')
   +m.items.map(i=>'<div class="item'+(i.status==='done'?' done':'')+'">'+(i.status==='done'?'✓':i.status==='in_progress'?'◐':'○')+' '+esc(i.title)+' <span class="tag">'+esc(i.sectionName)+'</span>'+(i.detail?'<div class="sub">'+esc(i.detail)+'</div>':'')+'</div>').join('')
   +'</div>'}).join('');
  const sel=document.getElementById('module');
  if(!sel.options.length)sel.innerHTML=o.modules.map(m=>'<option value="'+m.key+'">'+esc(m.name)+'</option>').join('');
  document.getElementById('msgs').innerHTML=o.recentMessages.map(m=>'<div class="msg"><b>'+esc(m.title||m.kindName)+'</b> <span class="tag">'+esc(m.kindName)+'</span> <span class="tag">'+esc(m.moduleName)+'</span> <span class="sub">'+esc(m.author)+' · '+esc(m.createdAt.slice(0,16).replace('T',' '))+'</span><div>'+esc(m.body)+'</div></div>').join('')||'<div class="sub">暂无</div>';
 }catch(e){document.getElementById('err').textContent='加载失败：'+e.message+'（密钥不对可清 localStorage 重输）'}
}
document.getElementById('post').onsubmit=async ev=>{ev.preventDefault();
 try{await api('postMessage',{module:document.getElementById('module').value,kind:document.getElementById('kind').value,author:document.getElementById('author').value||'zhang',body:document.getElementById('body').value});
 document.getElementById('body').value='';load()}catch(e){document.getElementById('err').textContent=e.message}};
load();setInterval(load,10000);
</script></body></html>`;
