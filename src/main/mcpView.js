// MCP Apps card: one self-contained HTML page rendered inline by the MCP host
// (claude.ai / Claude Desktop) in a sandboxed iframe. Renders structuredContent by `kind`:
//   detail {name, icon, subtitle, rows:[[k,v]], badges:[]}
//   list   {title, sub, items:[{icon,title,sub,right,call}]}
//   bars   {title, sub, items:[{label,value,text}], total}
// No backticks or dollar-brace in the view code: it lives in a String.raw template literal.
const VIEW_URI = 'ui://screen-time/card.html';
const VIEW_MIME = 'text/html;profile=mcp-app';

const VIEW_HTML = String.raw`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>
:root{--bg:#fff;--fg:#17202a;--mut:#667085;--line:#e4e7ec;--accent:#2e9bff;--bar:#dbeafe}
:root[data-theme=dark]{--bg:#14161b;--fg:#eceff4;--mut:#9aa3b2;--line:#2c313b;--accent:#5eb3ff;--bar:#23364d}
body{margin:0;font:14px/1.45 system-ui,"Segoe UI",sans-serif;background:var(--bg);color:var(--fg)}
.card{padding:14px 16px}h1{margin:0;font-size:18px}.sub{color:var(--mut);margin:2px 0 10px}
.row{display:flex;gap:10px;align-items:center;padding:8px 0;border-top:1px solid var(--line)}.row.go{cursor:pointer}
.row .m{flex:1;min-width:0}.row .t{font-weight:600}.row .s{color:var(--mut);font-size:13px}.row .r{color:var(--mut);white-space:nowrap}
.bar{position:relative;padding:6px 8px;margin:4px 0;border-radius:6px;background:var(--line);overflow:hidden;display:flex;justify-content:space-between}
.bar i{position:absolute;inset:0 auto 0 0;background:var(--bar);border-right:2px solid var(--accent)}
.bar span{position:relative}
dl{display:grid;grid-template-columns:max-content 1fr;gap:4px 14px;margin:0}dt{color:var(--mut)}dd{margin:0}
.badge{display:inline-block;margin:0 6px 8px 0;padding:2px 9px;border-radius:99px;background:var(--bar);font-size:12px}
.note{color:var(--mut);font-size:12px;margin-top:10px}
</style></head><body><div id="root"></div><script>
(function(){
var root=document.getElementById("root"),nextId=2,pending={};
function el(t,c,x){var e=document.createElement(t);if(c)e.className=c;if(x!=null)e.textContent=x;return e}
function add(p,c){if(c)p.appendChild(c);return p}
function send(m){parent.postMessage(Object.assign({jsonrpc:"2.0"},m),"*")}
function request(method,params){return new Promise(function(res,rej){var id=nextId++;pending[id]={res:res,rej:rej};send({id:id,method:method,params:params})})}
function size(){send({method:"ui/notifications/size-changed",params:{width:document.documentElement.scrollWidth,height:document.documentElement.scrollHeight}})}
function theme(ctx){if(ctx&&ctx.theme)document.documentElement.setAttribute("data-theme",ctx.theme)}
function textOf(r){return(r&&r.content||[]).map(function(c){return c.text||""}).join("\n")}
function head(c,d,t){add(c,el("h1",null,(d.icon?d.icon+" ":"")+(t||"")));if(d.subtitle||d.sub)add(c,el("div","sub",d.subtitle||d.sub))}
function badges(c,d){(d.badges||[]).forEach(function(b){add(c,el("span","badge",b))})}
function detail(d){var c=el("div","card");head(c,d,d.name);badges(c,d);
 var dl=el("dl");(d.rows||[]).forEach(function(r){if(r[1]==null||r[1]==="")return;add(dl,el("dt",null,r[0]));add(dl,el("dd",null,String(r[1])))});add(c,dl);return c}
function list(d){var c=el("div","card");head(c,d,d.title);
 (d.items||[]).forEach(function(it){var r=el("div","row");if(it.icon)add(r,el("div",null,it.icon));var m=el("div","m");add(m,el("div","t",it.title||""));if(it.sub)add(m,el("div","s",it.sub));add(r,m);
  if(it.right)add(r,el("div","r",it.right));if(it.call){r.classList.add("go");r.addEventListener("click",function(){go(it.call)})}add(c,r)});
 if(!(d.items||[]).length)add(c,el("div","note","Nothing here yet."));return c}
function bars(d){var c=el("div","card");head(c,d,d.title);var max=0;(d.items||[]).forEach(function(i){if(i.value>max)max=i.value});
 (d.items||[]).forEach(function(i){var b=el("div","bar");var f=el("i");f.style.width=(max?Math.round(i.value/max*100):0)+"%";add(b,f);add(b,el("span",null,i.label));add(b,el("span",null,i.text||String(i.value)));add(c,b)});
 if(!(d.items||[]).length)add(c,el("div","note","No data for this range."));return c}
function show(d){root.textContent="";var f={detail:detail,list:list,bars:bars}[d.kind];
 if(f)add(root,f(d));else add(root,add(el("div","card"),el("div",null,d.text||"No visual data.")));size()}
function go(call){request("tools/call",call).then(function(r){var d=r&&r.structuredContent;show(d&&!r.isError?d:{kind:"text",text:textOf(r)||"No result."})},function(e){show({kind:"text",text:"Could not load: "+(e&&e.message||"error")})})}
window.addEventListener("message",function(e){var m=e.data;if(!m||m.jsonrpc!=="2.0")return;
 if(m.id!=null&&pending[m.id]&&(m.result!==undefined||m.error)){var p=pending[m.id];delete pending[m.id];if(m.error)p.rej(m.error);else p.res(m.result);return}
 if(m.method==="ui/notifications/tool-result"){var r=m.params||{};show(r.structuredContent||{kind:"text",text:textOf(r)||"No visual data for this result."})}
 else if(m.method==="ui/notifications/host-context-changed"){theme(m.params)}
 else if(m.method==="ui/resource-teardown"&&m.id!=null){send({id:m.id,result:{}})}
});
if(window.ResizeObserver)new ResizeObserver(size).observe(document.body);
request("ui/initialize",{appInfo:{name:"screen-time-card",version:"1.0.0"},appCapabilities:{},protocolVersion:"2026-01-26"}).then(function(r){if(r)theme(r.hostContext);send({method:"ui/notifications/initialized",params:{}});size()},function(){});
})();
</script></body></html>`;

module.exports = { VIEW_URI, VIEW_MIME, VIEW_HTML };
