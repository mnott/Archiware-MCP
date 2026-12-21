/** Static assets of the restore browser (/explore): the stylesheet and the one small script (served as /explore.js). No libraries, no external fonts. */

export const EXPLORE_CSS = `
:root{--side:#3a3f45;--side2:#4a5057;--bar:#2f3338;--tb:#e4e7ea;--line:#d5d9dd;--btn:#5f7a8f;--btnh:#4d6578;--txt:#23282d;--mut:#6b7680;--zebra:#f4f6f8;--hov:#e3edf5;--sel:#c9defa}
*{box-sizing:border-box}html,body{height:100%}body{margin:0;color:var(--txt);font:13px/1.35 -apple-system,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;background:#fff}
a{color:inherit}
.top{height:38px;background:var(--bar);color:#fff;display:flex;align-items:center;gap:1.1rem;padding:0 .9rem}
.top b{font-size:14px;margin-right:.6rem}.top a{color:#c9d3dc;text-decoration:none}.top a:hover,.top a.on{color:#fff}.top .sp{flex:1}
.app{display:flex;height:calc(100% - 38px)}
.side{width:210px;flex:none;background:var(--side);color:#d7dde2;padding:.6rem 0;overflow:auto}
.side h3{margin:.8rem .9rem .3rem;font-size:11px;letter-spacing:.08em;color:#98a3ad;font-weight:600}
.side a{display:flex;justify-content:space-between;align-items:center;padding:.38rem .9rem;text-decoration:none;color:#d7dde2}
.side a:hover{background:var(--side2)}.side a.on{background:#5f7a8f;color:#fff}
.badge{background:#8fa6b8;color:#12181d;border-radius:9px;padding:0 .45rem;font-size:11px;min-width:1.4rem;text-align:center}
.main{flex:1;min-width:0;display:flex;flex-direction:column;background:#fff}
.tb{display:flex;gap:.5rem;align-items:center;padding:.45rem .7rem;background:var(--tb);border-bottom:1px solid var(--line);position:relative}
.tb .sp{flex:1}
.btn{display:inline-flex;align-items:center;gap:.35rem;background:var(--btn);color:#fff;border:1px solid var(--btnh);border-radius:3px;padding:.28rem .7rem;font:inherit;cursor:pointer;text-decoration:none}
.btn:hover{background:var(--btnh)}.btn.ghost{background:#fff;color:var(--txt);border-color:#b8c0c7}.btn.ghost:hover{background:#eef2f5}.btn[disabled]{opacity:.45;pointer-events:none}
.tb input[type=text],.tb input[type=datetime-local],.pg input[type=text],.dest{border:1px solid #b8c0c7;border-radius:3px;padding:.26rem .45rem;font:inherit}
#sbox{display:none;gap:.35rem}#sbox.show{display:flex}
details.dd{position:relative}details.dd>summary{list-style:none;cursor:pointer;display:inline-flex;align-items:center;gap:.4rem;background:#fff;border:1px solid #b8c0c7;border-radius:3px;padding:.28rem .6rem}
details.dd>summary::-webkit-details-marker{display:none}
.menu{position:absolute;right:0;top:calc(100% + 3px);z-index:20;background:#fff;border:1px solid #b8c0c7;border-radius:3px;box-shadow:0 4px 12px #0003;min-width:230px;padding:.2rem 0}
.menu a{display:flex;gap:.5rem;padding:.3rem .8rem;text-decoration:none}.menu a:hover{background:var(--hov)}.menu a i{width:1em;font-style:normal;color:#2e7d32}
.menu form{padding:.4rem .8rem;display:flex;gap:.35rem;flex-wrap:wrap}.menu summary{cursor:pointer;padding:.3rem .8rem;list-style:none}.menu summary:hover{background:var(--hov)}
.crumbs{display:flex;gap:.3rem;align-items:center;padding:.4rem .7rem;border-bottom:1px solid var(--line);flex-wrap:wrap}
.crumbs .btn{padding:.18rem .55rem}.crumbs .sep{color:var(--mut)}
.scroll{flex:1;overflow:auto;position:relative}
#fsform{display:flex;flex-direction:column;flex:1;min-height:0}
table.fs{border-collapse:separate;border-spacing:0;width:100%}
table.fs th{position:sticky;top:0;z-index:2;background:#dfe4e8;text-align:left;font-weight:600;padding:.35rem .55rem;border-bottom:1px solid #c3cad0;white-space:nowrap}
table.fs th a{text-decoration:none}table.fs td{padding:.2rem .55rem;border-bottom:1px solid #eceff1;white-space:nowrap}
table.fs tr:nth-child(even) td{background:var(--zebra)}table.fs tbody tr:hover td{background:var(--hov)}table.fs tr.sel td{background:var(--sel)}
td.nm{width:100%;max-width:1px;overflow:hidden;text-overflow:ellipsis}td.nm a{text-decoration:none}td.nm a:hover{text-decoration:underline}
td.sz,th.sz{text-align:right}td.ic,th.ic,td.ck,th.ck{width:26px;padding-right:0}td.wh{width:1%;text-align:right}
td.ic svg{vertical-align:middle}
.w{display:inline-block;font-size:10.5px;line-height:1.5;padding:0 .4rem;border-radius:8px;border:1px solid #b9c2c9;color:#55616b;background:#fff}
.w.disk{color:#2e7d32;border-color:#a9cfab}.w.dt{color:#1b5e20;border-color:#7cb07f;background:#eaf5ea}.w.tape{color:#1f6fb2;border-color:#a9c8de;background:#eef6fc}.w.off{color:#b3261e;border-color:#e3aaa6}
.pg{display:flex;gap:.4rem;align-items:center;padding:.4rem .7rem;border-top:1px solid var(--line);background:var(--tb)}
.pg .sp{flex:1}.pg input[type=text]{width:3.2rem;text-align:center}.pg form{display:inline-flex;gap:.3rem;align-items:center}
.act{display:flex;gap:.5rem;padding:.5rem .7rem;border-top:1px solid var(--line);background:#fff}
.mut{color:var(--mut)}.note{padding:.5rem .7rem}
.panel{position:fixed;right:0;top:38px;bottom:0;width:min(520px,95vw);background:#fff;border-left:1px solid #b8c0c7;box-shadow:-4px 0 12px #0003;z-index:30;overflow:auto;padding:.8rem 1rem;display:none}
.panel.show{display:block}.panel h2{font-size:14px;margin:.2rem 0 .6rem;word-break:break-all}
.box{padding:.8rem 1rem;max-width:1100px}.box h1{font-size:16px;margin:.2rem 0 .6rem}.box table{border-collapse:collapse;width:100%;margin:.4rem 0 1rem}
.box th{background:#dfe4e8;text-align:left;padding:.3rem .5rem;border-bottom:1px solid #c3cad0}.box td{padding:.3rem .5rem;border-bottom:1px solid #eceff1;vertical-align:top}
.box pre{background:#263238;color:#eceff1;padding:.6rem;border-radius:3px;overflow-x:auto;white-space:pre-wrap;word-break:break-all;font:12px/1.4 ui-monospace,Menlo,Consolas,monospace}
.box code{font:12px ui-monospace,Menlo,Consolas,monospace}.dest{width:min(36rem,100%)}
`;

/** The one script: row selection (click, Ctrl/Cmd, Shift), search toggle, details side panel, closing the date menu. Works without it (checkboxes and plain links). */
export const EXPLORE_JS = String.raw`(function () {
  var form = document.getElementById("fsform");
  var rows = [].slice.call(document.querySelectorAll("tr[data-row]"));
  var last = -1;
  function boxOf(r) { return r.querySelector("input[type=checkbox]"); }
  function paint() { rows.forEach(function (r) { var b = boxOf(r); r.classList.toggle("sel", !!(b && b.checked)); }); updateButtons(); }
  function updateButtons() {
    var n = rows.filter(function (r) { var b = boxOf(r); return b && b.checked; }).length;
    [].forEach.call(document.querySelectorAll("[data-needs]"), function (b) {
      var need = b.getAttribute("data-needs");
      var ok = need === "one" ? n === 1 : n > 0;
      if (ok) b.removeAttribute("disabled"); else b.setAttribute("disabled", "disabled");
    });
  }
  rows.forEach(function (r, i) {
    r.addEventListener("click", function (e) {
      if (e.target.closest("a") && !e.ctrlKey && !e.metaKey && !e.shiftKey) return;
      if (e.target.tagName === "INPUT") { last = i; paint(); return; }
      var b = boxOf(r);
      if (e.shiftKey && last >= 0) {
        var lo = Math.min(last, i), hi = Math.max(last, i);
        if (!e.ctrlKey && !e.metaKey) rows.forEach(function (x) { boxOf(x).checked = false; });
        for (var k = lo; k <= hi; k++) boxOf(rows[k]).checked = true;
      } else if (e.ctrlKey || e.metaKey) {
        b.checked = !b.checked; last = i;
      } else {
        var only = b.checked && rows.filter(function (x) { return boxOf(x).checked; }).length === 1;
        rows.forEach(function (x) { boxOf(x).checked = false; });
        b.checked = !only; last = i;
      }
      e.preventDefault();
      paint();
    });
  });
  var all = document.getElementById("selall");
  if (all) all.addEventListener("change", function () { rows.forEach(function (r) { boxOf(r).checked = all.checked; }); paint(); });
  var sb = document.getElementById("sbtn"), box = document.getElementById("sbox");
  if (sb && box) sb.addEventListener("click", function () { box.classList.toggle("show"); if (box.classList.contains("show")) box.querySelector("input[type=text]").focus(); });
  var panel = document.getElementById("panel"), dbtn = document.getElementById("dbtn");
  if (panel && dbtn && form) dbtn.addEventListener("click", function (e) {
    e.preventDefault();
    var p = rows.filter(function (r) { return boxOf(r).checked; }).map(function (r) { return boxOf(r).value; })[0];
    if (!p) return;
    var q = new URLSearchParams({ view: form.view.value, at: form.at.value, p: p, frag: "1" });
    fetch("details?" + q.toString(), { credentials: "same-origin" }).then(function (r) { return r.text(); }).then(function (t) {
      panel.innerHTML = '<p><a href="#" id="pclose">Close</a></p>' + t; panel.classList.add("show");
      document.getElementById("pclose").addEventListener("click", function (ev) { ev.preventDefault(); panel.classList.remove("show"); });
    });
  });
  document.addEventListener("click", function (e) {
    [].forEach.call(document.querySelectorAll("details.dd[open]"), function (d) { if (!d.contains(e.target)) d.removeAttribute("open"); });
  });
  paint();
})();
`;
