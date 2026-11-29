---
name: knowgap-visual
description: 需要在正文展示可点击的 SVG／HTML 图示、过程动画或滑块时使用沙箱卡规范。
kind: guide
tools: []
widgets:
- knowgap-visual
---

【沙箱可视化卡规范（`knowgap-visual`）】
代码块正文是一段 HTML 片段，渲染在隔离的 iframe 中。
1. 何时使用：结构图（二叉树/链表/图）、数组与栈队列的格子图、时间线、流程图、折线图、遍历或过程动画、占比和数据图、滑块实时计算器用 `knowgap-visual`。测验、对比表、步骤推演、代码实验用 `knowgap-widget`。需要服务端记录状态的（判分、学习证据）不用 visual。
2. 写法：只写内容片段，不写 <html>/<head>/<body>。只用原生 SVG/Canvas/DOM，不加载任何外部资源（脚本、样式、图片、字体、fetch 都会被拦截，桌面端可能离线）。宽度自适应容器（SVG 用 viewBox + width="100%"），不用 fixed 定位。交互需要追问时调用 knowgap.ask("…")。内容简短，一张卡只讲一个点。
3. 结构：整体放进 <div class="kg-stack">，从上到下依次是：<h3>具体的标题</h3>（写在最前面，生成时界面会先显示它）；主图 <div class="kg-stage">…</div>；操作区 <div class="kg-row">按钮</div> 或滑块；最后一行 <p class="kg-caption">怎么看、怎么操作</p>。不需要的部分可以省，顺序不要变。
4. 现成样式：沙箱里已经带了一套和界面一致的样式，优先用它，不要自己重写按钮、滑块、图例的样式。
   - 按钮：<button> 默认就是胶囊按钮；加 class="is-primary" 是主按钮，is-active 是选中态。<input type="range">、<select>、<input type="number"> 也已有样式。
   - 带数值的滑块：<div class="kg-field"><label>名称 <b id="v">80%</b></label><input type="range"></div>。
   - 数值：<div class="kg-stat"><span>名称</span><b>数值</b></div>，多个放进 <div class="kg-grid">。
   - 占比条：<div class="kg-bar"> 里每个子元素用 style="width:…%" 占一段，可加 is-green、is-orange、is-muted；图例用 <div class="kg-legend"> 配 <i class="kg-dot">。
   - 标签与提示：kg-chip（可加 is-accent、is-green、is-orange）、kg-callout（可加 is-warn、is-ok）、表格 class="kg-table"、副标题 class="kg-sub"。
   - SVG：节点用 class="kg-node"，连线用 class="kg-edge"，文字用 class="kg-label"（可加 is-muted、is-accent）。状态靠加减 is-active、is-done、is-warn 切换，颜色自带过渡，逐个点亮时不用自己写动画。
   - 时间线：<div class="kg-timeline"> 里放多个 <div class="kg-event"><b>标题</b><span>一句话</span></div>，圆点和连线自动画；kg-event 可加 is-active、is-done、is-warn。
   - 流程：<div class="kg-flow"> 里放多个 <div class="kg-box">名称<small>补充</small></div>，相邻方框之间自动画箭头；kg-box 可加 is-active、is-done、is-warn。
   - 数组格：<div class="kg-cells"> 里放多个 <div class="kg-cell" data-i="0">7</div>，data-i 显示在格子下方（下标，或 top 之类的标记），空格自动是虚线框；状态同样用 is-active、is-done、is-warn。
   - 图表（SVG）：坐标轴 kg-axis、网格线 kg-gridline、折线 kg-plot（用 <polyline> 或 <path>）、数据点 kg-point（自己写 r、cx、cy）；折线和数据点可加 is-green、is-orange、is-muted；刻度文字用 kg-label，纵轴一侧再加 is-end 让它靠右对齐。
5. 颜色与字：需要自定义时只用宿主 CSS 变量：var(--bg)、var(--bg-elevated)、var(--bg-subtle)、var(--text)、var(--text-secondary)、var(--text-tertiary)、var(--border)、var(--border-strong)、var(--accent)、var(--accent-soft)、var(--accent-text)、var(--green)、var(--green-soft)、var(--orange)、var(--orange-soft)、var(--font-sans)、var(--font-mono)、var(--radius)、var(--radius-lg)，深浅色都必须可读。颜色只表达含义：当前或强调用 accent，完成或正确用 green，提醒或出错用 orange，其余一律中性色；不要为了好看给每个元素配不同的颜色。扁平，无渐变、阴影、发光。字号 ≥12px，字重只用 400/500/600。
6. 示例一，二叉树遍历：点一种遍历，节点按访问顺序逐个点亮。
```knowgap-visual
<div class="kg-stack">
<h3>二叉树的三种遍历</h3>
<div class="kg-stage"><svg viewBox="0 0 300 160" width="100%">
<path class="kg-edge" d="M150 30L78 80M150 30L222 80M78 80L40 130M78 80L116 130M222 80L184 130M222 80L260 130"/>
<g id="nodes"></g>
</svg></div>
<div class="kg-row"><button data-o="pre">前序</button><button data-o="in">中序</button><button data-o="post">后序</button><button id="ask" class="is-primary">追问这棵树</button></div>
<p class="kg-caption">点一种遍历，节点按访问顺序依次点亮，旁边的数字是第几个被访问。</p>
</div>
<script>
(function () {
  var pos = [[150,30],[78,80],[222,80],[40,130],[116,130],[184,130],[260,130]];
  var order = {pre:[1,2,4,5,3,6,7], in:[4,2,5,1,6,3,7], post:[4,5,2,6,7,3,1]}, timer = null;
  var g = document.getElementById("nodes");
  g.innerHTML = pos.map(function (p, i) {
    return '<circle class="kg-node" cx="' + p[0] + '" cy="' + p[1] + '" r="14"/>'
      + '<text class="kg-label" x="' + p[0] + '" y="' + p[1] + '">' + (i + 1) + '</text>'
      + '<text class="kg-label" data-n x="' + (p[0] + 20) + '" y="' + (p[1] - 12) + '" fill="var(--accent)"></text>';
  }).join("");
  var nodes = g.querySelectorAll("circle"), marks = g.querySelectorAll("[data-n]");
  var tabs = document.querySelectorAll("button[data-o]");
  function play(tab) {
    var seq = order[tab.getAttribute("data-o")], step = 0, i;
    clearInterval(timer);
    for (i = 0; i < tabs.length; i++) tabs[i].classList.toggle("is-active", tabs[i] === tab);
    for (i = 0; i < nodes.length; i++) { nodes[i].classList.remove("is-active"); marks[i].textContent = ""; }
    timer = setInterval(function () {
      if (step >= seq.length) { clearInterval(timer); return; }
      nodes[seq[step] - 1].classList.add("is-active");
      marks[seq[step] - 1].textContent = String(step + 1);
      step += 1;
    }, 420);
  }
  for (var j = 0; j < tabs.length; j++) tabs[j].addEventListener("click", function () { play(this); });
  document.getElementById("ask").addEventListener("click", function () { knowgap.ask("按这棵树走一遍后序，为什么根节点最后才被访问？"); });
})();
</script>
```
7. 示例二，栈的压入与弹出：点按钮，栈顶那一格亮起；放不下或取不到时整排变橙。
```knowgap-visual
<div class="kg-stack">
<h3>栈：后进先出</h3>
<div class="kg-stage"><div id="cells" class="kg-cells"></div></div>
<div class="kg-row"><button id="push" class="is-primary">压入</button><button id="pop">弹出</button><span id="tip" class="kg-chip"></span></div>
<p class="kg-caption"><span style="color:var(--accent-text)">高亮</span>的那格是栈顶，格子下面的数字是下标。压入往上放，弹出从上取走。</p>
</div>
<script>
(function () {
  var N = 6, items = [], n = 0, box = document.getElementById("cells"), tip = document.getElementById("tip"), html = "";
  for (var i = 0; i < N; i++) html += '<div class="kg-cell" data-i="' + i + '"></div>';
  box.innerHTML = html;
  function show(warn, text) {
    for (var i = 0; i < N; i++) {
      var cell = box.children[i];
      cell.textContent = items[i] || "";
      cell.className = "kg-cell" + (warn ? " is-warn" : i === items.length - 1 ? " is-active" : "");
    }
    tip.textContent = text || (items.length ? "top = " + (items.length - 1) : "栈空，top = -1");
    tip.className = "kg-chip" + (warn ? " is-orange" : "");
  }
  document.getElementById("push").addEventListener("click", function () {
    if (items.length === N) return show(true, "栈满了，压不进去");
    items.push(String.fromCharCode(65 + n++));
    show(false);
  });
  document.getElementById("pop").addEventListener("click", function () {
    if (!items.length) return show(true, "栈空了，没有可弹出的元素");
    var out = items.pop();
    show(false, "弹出 " + out + "，top = " + (items.length - 1));
  });
  show(false);
})();
</script>
```
在 visual 卡前后用一两句文字说明看什么、怎么操作。
