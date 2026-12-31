/* ===== 家庭收支 family-finance · 页面交互 =====
 * 五个标签页：工资（工资条录入 + 即时核对）/ 记账（收支流水 + 分类占比）/ 人情（来往账 + 按人汇总）/
 *   水电燃（水/电/燃账单 + 阶梯价 + 月度趋势 + 自动同步记账）/ 我的。
 * 工资核对：应发合计−扣款合计=理论实发；差异=实发−理论实发；=0 绿色 ✓，≠0 红色提示。
 */
(function () {
  'use strict';

  var VERSION = window.FF.version;
  var S = window.FF.store;

  var state = { tab: 'salary', salMode: 'table', expMode: 'table', favorYear: 'all', favorMode: 'list', utilKind: 'water', utilYear: String(new Date().getFullYear()) }; // salMode/expMode: table(月份×项目总览) | list(按月卡片)

  var CAT_ICONS = {
    '餐饮': '🍜', '交通': '🚌', '购物': '🛍️', '居住': '🏠', '医疗': '💊',
    '教育': '📚', '娱乐': '🎮', '人情': '🎁', '其他': '📦'
  };
  var EVT_ICONS = { '婚礼': '💒', '生日': '🎂', '满月': '🍼', '乔迁': '🏡', '探望': '🤝', '丧事': '🕯️', '其他': '📮' };
  // 水电燃：tab 文案 / 图标（种类名与用量单位取自 store 的 UTIL_KINDS）
  var UTIL_TAB = { water: { tab: '水', icon: '💧' }, elec: { tab: '电', icon: '⚡' }, gas: { tab: '燃气', icon: '🔥' } };

  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }

  // 金额格式化：¥ + 千分位 + 两位小数（负数带 -）
  function fmt(n) {
    n = +n || 0;
    var neg = n < -0.004;
    var v = Math.abs(n).toFixed(2);
    var p = v.split('.');
    p[0] = p[0].replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return (neg ? '-' : '') + '¥' + p[0] + '.' + p[1];
  }
  function monthLabel(m) {
    var p = String(m || '').split('-');
    return p[0] + '年' + parseInt(p[1], 10) + '月';
  }
  // 表格单元格用：千分位两位小数，无 ¥ 符号
  function fmtN(n) {
    n = +n || 0;
    var neg = n < -0.004;
    var v = Math.abs(n).toFixed(2);
    var p = v.split('.');
    p[0] = p[0].replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return (neg ? '-' : '') + p[0] + '.' + p[1];
  }
  function dayLabel(d) {
    var p = String(d || '').split('-');
    return p[1] + '-' + p[2];
  }
  // 近 24 个月（含当月），倒序；编辑旧记录时补上其月份
  function monthOptions(sel) {
    var n = new Date();
    var out = [];
    for (var i = 0; i < 24; i++) {
      var d = new Date(n.getFullYear(), n.getMonth() - i, 1);
      out.push(d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2));
    }
    if (sel && out.indexOf(sel) < 0) out.unshift(sel);
    var html = '';
    out.forEach(function (m) {
      html += '<option value="' + m + '"' + (m === sel ? ' selected' : '') + '>' + monthLabel(m) + '</option>';
    });
    return html;
  }

  var toastTimer = null;
  function toast(msg) {
    var t = $('toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.classList.remove('show'); }, 1800);
  }

  /* ---------- 弹层 / 确认框 ---------- */
  function openSheet(html) {
    // 换新 sheetBody 节点：丢弃上一次弹层遗留的监听器
    var old = $('sheetBody');
    var fresh = old.cloneNode(false);
    fresh.innerHTML = html;
    old.parentNode.replaceChild(fresh, old);
    $('sheetMask').classList.add('show');
  }
  function closeSheet() {
    $('sheetMask').classList.remove('show');
    $('sheetBody').innerHTML = '';
  }
  var confirmCb = null;
  function confirmDo(title, msg, danger, cb) {
    $('modalTitle').textContent = title;
    $('modalMsg').textContent = msg;
    var ok = $('modalOk');
    ok.classList.toggle('danger', !!danger);
    confirmCb = cb;
    $('modalMask').classList.add('show');
  }
  function closeModal() {
    $('modalMask').classList.remove('show');
    confirmCb = null;
  }

  /* ---------- 渲染：工资页 ---------- */
  // 月份×项目 总览表（对照 Excel 工资记录表）：行=月份倒序（同人多月合并，×N 人数角标），
  // 列=月份(冻结)/实发/应发各项+合计/应扣各项+合计/差异；底部合计、月均两行。只读，编辑走列表。
  function salaryTableHtml() {
    var byM = {};
    S.salary.forEach(function (r) {
      var o = byM[r.month] || (byM[r.month] = { jobs: 0, gross: {}, deduct: {}, actual: 0, g: 0, d: 0 });
      o.jobs++;
      o.actual += r.actual;
      r.gross.forEach(function (it) { o.gross[it.name] = (o.gross[it.name] || 0) + it.amount; o.g += it.amount; });
      r.deduct.forEach(function (it) { o.deduct[it.name] = (o.deduct[it.name] || 0) + it.amount; o.d += it.amount; });
    });
    var months = Object.keys(byM).sort().reverse();
    if (!months.length) return '';
    // 项目列按累计总额降序（工资/保险等大项排前，接近 Excel 列序）
    var gTot = {}, dTot = {};
    months.forEach(function (m) {
      var o = byM[m];
      for (var k in o.gross) gTot[k] = (gTot[k] || 0) + o.gross[k];
      for (var k2 in o.deduct) dTot[k2] = (dTot[k2] || 0) + o.deduct[k2];
    });
    var gNames = Object.keys(gTot).sort(function (a, b) { return gTot[b] - gTot[a]; });
    var dNames = Object.keys(dTot).sort(function (a, b) { return dTot[b] - dTot[a]; });

    function cell(v, cls) {
      if (!v) return '<td class="n dim">—</td>';
      return '<td class="n' + (cls ? ' ' + cls : '') + '">' + fmtN(v) + '</td>';
    }
    var h = '<div class="ff-tbl-wrap"><table class="ff-tbl"><thead>';
    // 双行表头不用 rowspan：第二行行首放两个空占位 th（与月份/实发列位对应），
    // 否则第二行首个项目 th 也会命中 th:first-child 粘性规则，叠盖实发列并挤压换行（2.1.33 实踩）
    h += '<tr><th class="c-mo">月份</th><th>实发</th><th colspan="' + gNames.length + '">应发工资</th><th class="sec">应发合计</th><th colspan="' + dNames.length + '">应扣项</th><th class="sec">应扣合计</th><th>差异</th></tr>';
    h += '<tr><th class="c-mo"></th><th></th>';
    gNames.forEach(function (n) { h += '<th>' + esc(n) + '</th>'; });
    h += '<th class="sec"></th>';
    dNames.forEach(function (n) { h += '<th>' + esc(n) + '</th>'; });
    h += '<th class="sec"></th><th></th></tr></thead><tbody>';

    var T = { actual: 0, g: 0, d: 0, gross: {}, deduct: {} };
    months.forEach(function (m) {
      var o = byM[m];
      T.actual += o.actual; T.g += o.g; T.d += o.d;
      for (var k in o.gross) T.gross[k] = (T.gross[k] || 0) + o.gross[k];
      for (var k2 in o.deduct) T.deduct[k2] = (T.deduct[k2] || 0) + o.deduct[k2];
      var diff = Math.round((o.actual - (o.g - o.d)) * 100) / 100;
      var diffCell = Math.abs(diff) < 0.005 ? '<td class="n ok">✓</td>' : '<td class="n bad">' + fmtN(diff) + '</td>';
      h += '<tr><td class="mo">' + m + (o.jobs > 1 ? ' <i>×' + o.jobs + '</i>' : '') + '</td>' + cell(o.actual);
      gNames.forEach(function (n) { h += cell(o.gross[n]); });
      h += cell(o.g, 'sec');
      dNames.forEach(function (n) { h += cell(o.deduct[n]); });
      h += cell(o.d, 'sec') + diffCell + '</tr>';
    });
    function sumRow(label, vals, cls) {
      var r = '<tr class="' + cls + '"><td class="mo">' + label + '</td>';
      vals.forEach(function (v) { r += cell(v); });
      return r + '</tr>';
    }
    var tot = [T.actual].concat(gNames.map(function (n) { return T.gross[n] || 0; })).concat([T.g])
      .concat(dNames.map(function (n) { return T.deduct[n] || 0; })).concat([T.d]);
    h += sumRow('合计', tot, 'sum');
    var n = months.length;
    h += sumRow('月均', tot.map(function (v) { return Math.round(v / n * 100) / 100; }), 'avg');
    h += '</tbody></table></div><div class="ff-tbl-hint">只读总览 · 增改请切「列表」</div>';
    return h;
  }
  function diffBadge(rec) {
    var g = 0, d = 0;
    rec.gross.forEach(function (r) { g += r.amount; });
    rec.deduct.forEach(function (r) { d += r.amount; });
    var diff = Math.round((rec.actual - (g - d)) * 100) / 100;
    if (Math.abs(diff) < 0.005) return '<span class="diff-badge ok">✓ 一致</span>';
    return '<span class="diff-badge bad">差 ' + fmt(diff) + '</span>';
  }
  function renderSalary() {
    var tm = S.thisMonth();
    var ty = tm.slice(0, 4);
    var sumM = 0, sumY = 0;
    S.salary.forEach(function (r) {
      if (r.month === tm) sumM += r.actual;
      if (r.month.slice(0, 4) === ty) sumY += r.actual;
    });
    $('statMonth').textContent = fmt(sumM);
    $('statYear').textContent = fmt(sumY);
    $('salModeTbl').classList.toggle('on', state.salMode === 'table');
    $('salModeList').classList.toggle('on', state.salMode === 'list');

    var wrap = $('salaryWrap');
    if (!S.salary.length) {
      wrap.innerHTML = '<div class="empty-tip"><div class="empty-art">💵</div>' +
        '还没有工资记录<br>点右下角「＋ 工资」录入工资条</div>';
      return;
    }
    if (state.salMode === 'table') {
      wrap.innerHTML = salaryTableHtml();
      $('dataVer').textContent = S.metaSalary.ver || '';
      return;
    }
    // 按月分组倒序
    var groups = {};
    S.salary.forEach(function (r) {
      (groups[r.month] = groups[r.month] || []).push(r);
    });
    var months = Object.keys(groups).sort().reverse();
    var html = '';
    months.forEach(function (m) {
      var arr = groups[m].slice().sort(function (a, b) { return a.job < b.job ? -1 : a.job > b.job ? 1 : 0; });
      var sum = 0;
      arr.forEach(function (r) { sum += r.actual; });
      html += '<div class="mo-head">' + monthLabel(m) + '<span class="mo-sum">实发合计 ' + fmt(sum) + '</span></div>';
      html += '<div class="rec-card">';
      arr.forEach(function (r) {
        html += '<div class="rec-row" data-sid="' + r.id + '">' +
          '<div class="rec-main"><div class="rec-name">' + esc(r.job) + '</div>' +
          (r.note ? '<div class="rec-sub">' + esc(r.note) + '</div>' : '') + '</div>' +
          '<div class="rec-right"><div class="rec-amt">' + fmt(r.actual) + '</div>' + diffBadge(r) + '</div>' +
          '</div>';
      });
      html += '</div>';
    });
    wrap.innerHTML = html;
    $('dataVer').textContent = S.metaSalary.ver || '';
  }

  /* ---------- 渲染：记账页 ---------- */
  // 月份×分类 总览表：行=月份倒序，列=月份(冻结)/收入/支出/结余/支出分类各项；底部合计、月均
  function expenseTableHtml() {
    var byM = {};
    S.expense.forEach(function (r) {
      var m = r.date.slice(0, 7);
      var o = byM[m] || (byM[m] = { inc: 0, out: 0, cat: {} });
      if (r.type === 'income') o.inc += r.amount;
      else { o.out += r.amount; o.cat[r.cat] = (o.cat[r.cat] || 0) + r.amount; }
    });
    var months = Object.keys(byM).sort().reverse();
    if (!months.length) return '';
    // 分类列：CAT_ICONS 固定顺序优先，自定义分类按名称追加
    var catSet = {};
    months.forEach(function (m) { for (var k in byM[m].cat) catSet[k] = 1; });
    var order = Object.keys(CAT_ICONS);
    var cats = Object.keys(catSet).sort(function (a, b) {
      var ia = order.indexOf(a), ib = order.indexOf(b);
      if (ia >= 0 && ib >= 0) return ia - ib;
      if (ia >= 0) return -1;
      if (ib >= 0) return 1;
      return a < b ? -1 : 1;
    });
    function cell(v) {
      if (!v) return '<td class="n dim">—</td>';
      return '<td class="n">' + fmtN(v) + '</td>';
    }
    var T = { inc: 0, out: 0, cat: {} };
    months.forEach(function (m) {
      var o = byM[m];
      T.inc += o.inc; T.out += o.out;
      for (var k in o.cat) T.cat[k] = (T.cat[k] || 0) + o.cat[k];
    });
    var h = '<div class="ff-tbl-wrap"><table class="ff-tbl"><thead><tr><th>月份</th><th>收入</th><th>支出</th><th>结余</th>';
    cats.forEach(function (c) { h += '<th>' + esc(c) + '</th>'; });
    h += '</tr></thead><tbody>';
    months.forEach(function (m) {
      var o = byM[m];
      h += '<tr><td class="mo">' + m + '</td>' + cell(o.inc) + cell(o.out) +
        cell(Math.round((o.inc - o.out) * 100) / 100);
      cats.forEach(function (c) { h += cell(o.cat[c]); });
      h += '</tr>';
    });
    function sumRow(label, vals, cls) {
      var r = '<tr class="' + cls + '"><td class="mo">' + label + '</td>';
      vals.forEach(function (v) { r += cell(v); });
      return r + '</tr>';
    }
    var tot = [T.inc, T.out, Math.round((T.inc - T.out) * 100) / 100]
      .concat(cats.map(function (c) { return T.cat[c] || 0; }));
    h += sumRow('合计', tot, 'sum');
    var n = months.length;
    h += sumRow('月均', tot.map(function (v) { return Math.round(v / n * 100) / 100; }), 'avg');
    h += '</tbody></table></div><div class="ff-tbl-hint">只读总览 · 记一笔请点「＋ 记账」或切「列表」</div>';
    return h;
  }
  function renderExpense() {
    var tm = S.thisMonth();
    var income = 0, expense = 0;
    var catSum = {};
    S.expense.forEach(function (r) {
      if (r.date.slice(0, 7) !== tm) return;
      if (r.type === 'income') income += r.amount;
      else {
        expense += r.amount;
        catSum[r.cat] = (catSum[r.cat] || 0) + r.amount;
      }
    });
    $('expIncome').textContent = fmt(income);
    $('expExpense').textContent = fmt(expense);
    $('expBalance').textContent = fmt(income - expense);

    // 分类占比：本月支出按分类横向条形
    var cats = Object.keys(catSum).sort(function (a, b) { return catSum[b] - catSum[a]; });
    var barHtml = '';
    if (!cats.length) {
      barHtml = '<div class="cat-empty">本月暂无支出</div>';
    } else {
      cats.forEach(function (c) {
        var pct = expense > 0 ? Math.round(catSum[c] / expense * 100) : 0;
        barHtml += '<div class="cat-bar"><div class="cb-top">' + CAT_ICONS[c] + ' ' + esc(c) +
          '<span class="cb-amt">' + fmt(catSum[c]) + ' · ' + pct + '%</span></div>' +
          '<div class="bar-track"><div class="bar-fill" style="width:' + Math.max(pct, 2) + '%"></div></div></div>';
      });
    }
    $('catBars').innerHTML = barHtml;
    $('expModeTbl').classList.toggle('on', state.expMode === 'table');
    $('expModeList').classList.toggle('on', state.expMode === 'list');

    var wrap = $('expenseWrap');
    if (!S.expense.length) {
      wrap.innerHTML = '<div class="empty-tip"><div class="empty-art">🧾</div>' +
        '还没有账目<br>点右下角「＋ 记账」记一笔</div>';
      return;
    }
    if (state.expMode === 'table') {
      wrap.innerHTML = expenseTableHtml();
      return;
    }
    var groups = {};
    S.expense.forEach(function (r) {
      (groups[r.date.slice(0, 7)] = groups[r.date.slice(0, 7)] || []).push(r);
    });
    var months = Object.keys(groups).sort().reverse();
    var html = '';
    months.forEach(function (m) {
      var arr = groups[m].slice().sort(function (a, b) {
        return a.date === b.date ? b.ts - a.ts : (a.date < b.date ? 1 : -1);
      });
      var o = 0, i = 0;
      arr.forEach(function (r) { if (r.type === 'income') i += r.amount; else o += r.amount; });
      html += '<div class="mo-head">' + monthLabel(m) +
        '<span class="mo-sum">支 ' + fmt(o) + ' · 收 ' + fmt(i) + '</span></div>';
      html += '<div class="rec-card">';
      arr.forEach(function (r) {
        html += '<div class="rec-row" data-eid="' + r.id + '">' +
          '<span class="cat-chip">' + CAT_ICONS[r.cat] + '</span>' +
          '<div class="rec-main"><div class="rec-name">' + esc(r.cat) +
          (r.note ? '<span class="rec-sub" style="display:inline;font-weight:400"> · ' + esc(r.note) + '</span>' : '') + '</div>' +
          '<div class="rec-sub">' + dayLabel(r.date) + '</div></div>' +
          '<div class="rec-right"><div class="rec-amt ' + (r.type === 'income' ? 'in' : 'out') + '">' +
          (r.type === 'income' ? '+' + fmt(r.amount) : fmt(r.amount)) +
          '</div></div></div>';
      });
      html += '</div>';
    });
    wrap.innerHTML = html;
  }

  /* ---------- 渲染：人情页 ---------- */
  function favorYears() {
    var ys = {};
    S.favor.forEach(function (r) { ys[r.date.slice(0, 4)] = 1; });
    return Object.keys(ys).sort().reverse();
  }
  function favorFiltered() {
    var arr = S.favor.slice();
    if (state.favorYear !== 'all') {
      arr = arr.filter(function (r) { return r.date.slice(0, 4) === state.favorYear; });
    }
    arr.sort(function (a, b) {
      return a.date === b.date ? b.ts - a.ts : (a.date < b.date ? 1 : -1);
    });
    return arr;
  }
  function renderFavor() {
    // 年份下拉（全部 / 数据年份倒序）
    var sel = $('favorYearSel');
    var cur = state.favorYear;
    var ys = favorYears();
    if (cur !== 'all' && ys.indexOf(cur) < 0) { state.favorYear = cur = 'all'; }
    var html = '<option value="all"' + (cur === 'all' ? ' selected' : '') + '>全部年份</option>';
    ys.forEach(function (y) {
      html += '<option value="' + y + '"' + (y === cur ? ' selected' : '') + '>' + y + '年</option>';
    });
    sel.innerHTML = html;
    $('modeList').classList.toggle('on', state.favorMode === 'list');
    $('modePerson').classList.toggle('on', state.favorMode === 'person');

    var wrap = $('favorWrap');
    if (!S.favor.length) {
      wrap.innerHTML = '<div class="empty-tip"><div class="empty-art">🎁</div>' +
        '还没有人情记录<br>点右下角「＋ 人情」记一笔</div>';
      return;
    }
    var arr = favorFiltered();
    if (!arr.length) {
      wrap.innerHTML = '<div class="empty-tip"><div class="empty-art">🔍</div>该年份暂无人情记录</div>';
      return;
    }

    if (state.favorMode === 'list') {
      html = '<div class="rec-card">';
      arr.forEach(function (r) {
        html += '<div class="rec-row" data-vid="' + r.id + '">' +
          '<span class="cat-chip">' + EVT_ICONS[r.event] + '</span>' +
          '<div class="rec-main"><div class="rec-name">' + esc(r.person) +
          '<span class="rec-tag" style="margin-left:6px">' + esc(r.event) + '</span></div>' +
          '<div class="rec-sub">' + dayLabel(r.date) + (r.note ? ' · ' + esc(r.note) : '') +
          ' · ' + (r.dir === 'out' ? '我们出' : '我们收') + '</div></div>' +
          '<div class="rec-right"><div class="rec-amt ' + (r.dir === 'out' ? 'give' : 'in') + '">' +
          (r.dir === 'out' ? '-' : '+') + fmt(r.amount) + '</div></div></div>';
      });
      html += '</div>';
    } else {
      // 按人汇总：累计出 / 累计收 / 净额（收−出）/ 最近一笔
      var ppl = {};
      arr.forEach(function (r) {
        var p = ppl[r.person] = ppl[r.person] || { out: 0, inn: 0, last: '' };
        if (r.dir === 'out') p.out += r.amount; else p.inn += r.amount;
        if (r.date > p.last) p.last = r.date;
      });
      var names = Object.keys(ppl).sort(function (a, b) { return ppl[b].out + ppl[b].inn - (ppl[a].out + ppl[a].inn); });
      html = '';
      names.forEach(function (n) {
        var p = ppl[n];
        var net = Math.round((p.inn - p.out) * 100) / 100;
        var cls = Math.abs(net) < 0.005 ? 'zero' : net > 0 ? 'pos' : 'neg';
        html += '<div class="rec-card"><div class="rec-row">' +
          '<span class="cat-chip">👤</span>' +
          '<div class="rec-main"><div class="rec-name">' + esc(n) + '</div>' +
          '<div class="rec-sub">出 ' + fmt(p.out) + ' · 收 ' + fmt(p.inn) +
          (p.last ? ' · 最近 ' + p.last : '') + '</div></div>' +
          '<div class="rec-right"><div class="person-net ' + cls + '">净 ' + fmt(net) + '</div>' +
          '<div class="rec-sub" style="text-align:right">收−出</div></div></div></div>';
      });
    }
    wrap.innerHTML = html;
  }

  /* ---------- 渲染：水电燃页 ---------- */
  function utilKindInfo(k) {
    for (var i = 0; i < S.UTIL_KINDS.length; i++) if (S.UTIL_KINDS[i].k === k) return S.UTIL_KINDS[i];
    return S.UTIL_KINDS[0];
  }
  function utilYearList() {
    var ys = {};
    S.utilBills(state.utilKind).forEach(function (b) { ys[b.ym.slice(0, 4)] = 1; });
    ys[String(new Date().getFullYear())] = 1;
    return Object.keys(ys).sort().reverse();
  }
  // 单价 = 金额÷用量；无用量显示 —
  function utilPriceTxt(amount, usage, unit) {
    if (!(usage > 0) || !(amount > 0)) return '—';
    return '¥' + (Math.round(amount / usage * 100) / 100).toFixed(2) + '/' + unit;
  }
  // 涨跌箭头：null/无基数 → —；涨红跌绿（费用口径）
  function utilPctSpan(p) {
    if (p === null || p === undefined || isNaN(p)) return '<span class="tp-flat">—</span>';
    if (Math.abs(p) < 0.05) return '<span class="tp-flat">0.0%</span>';
    var up = p > 0;
    return '<span class="' + (up ? 'tp-up' : 'tp-down') + '">' + (up ? '▲' : '▼') + ' ' + Math.abs(p).toFixed(1) + '%</span>';
  }
  // 折线下方的同比 / 环比 / 均价文字行（口径：参照月）
  function utilTrendLines(st, ref, ki) {
    var html = '<div class="trend-lines">';
    if (!ref) {
      return html + '<div class="tl-row"><span class="tl-k">暂无缴费记录，暂无同比 / 环比</span></div></div>';
    }
    var m = parseInt(ref.ym.slice(5), 10);
    html += '<div class="tl-row"><span class="tl-k">' + m + '月同比（vs 去年同月）</span>' + utilPctSpan(ref.yoyPct) + '</div>' +
      '<div class="tl-row"><span class="tl-k">' + m + '月环比（vs 上月）</span>' + utilPctSpan(ref.momPct) + '</div>' +
      '<div class="tl-row"><span class="tl-k">全年均价（总费用÷总用量）</span><span class="tp-flat">' +
      (st.avgPrice != null ? st.avgPrice.toFixed(2) + ' 元/' + ki.unit : '—') + '</span></div></div>';
    return html;
  }
  // 本年 12 个月金额折线（纯手写 SVG，参照 car-care lineChartHtml 适配）
  function utilChartHtml(ki, st, ref) {
    var title = state.utilYear + ' 年' + ki.cn + '走势（元/月）';
    var vals = st.months.map(function (x) { return x.amount; });
    var has = vals.some(function (v) { return v > 0; });
    if (!has) {
      return '<div class="trend-card"><div class="trend-title">' + title + '</div>' +
        '<div class="chart-empty">今年暂无缴费记录</div>' + utilTrendLines(st, ref, ki) + '</div>';
    }
    var W = 320, H = 150;
    var x0 = 30, x1 = 296, yTop = 14, yBot = 110, yM = 130;
    var n = 12;
    var max = Math.max.apply(null, vals);
    function xPos(i) { return x0 + (x1 - x0) * i / (n - 1); }
    function yPos(v) { return max <= 0 ? (yTop + yBot) / 2 : yBot - v / max * (yBot - yTop); }
    function tickTxt(v) { return String(Math.round(v * 10) / 10); }
    var svg = '<svg viewBox="0 0 ' + W + ' ' + H + '" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="' + esc(ki.cn) + '月度缴费折线图">';
    var i;
    for (i = 0; i < 4; i++) {
      var gy = yTop + (yBot - yTop) * i / 3;
      if (i > 0) svg += '<line x1="' + x0 + '" y1="' + gy + '" x2="' + x1 + '" y2="' + gy + '" stroke="var(--line)" stroke-dasharray="3 3"/>';
      svg += '<text x="' + (x0 - 5) + '" y="' + (gy + 3) + '" text-anchor="end" font-size="9" fill="var(--muted)">' + tickTxt(max * (3 - i) / 3) + '</text>';
    }
    svg += '<line x1="' + x0 + '" y1="' + yTop + '" x2="' + x0 + '" y2="' + yBot + '" stroke="var(--line)"/>';
    svg += '<line x1="' + x0 + '" y1="' + yBot + '" x2="' + x1 + '" y2="' + yBot + '" stroke="var(--line)"/>';
    for (i = 0; i < n; i++) {
      if (i % 2 === 0) svg += '<text x="' + xPos(i).toFixed(1) + '" y="' + yM + '" text-anchor="middle" font-size="9" fill="var(--muted)">' + (i + 1) + '月</text>';
    }
    var pts = [];
    for (i = 0; i < n; i++) pts.push(xPos(i).toFixed(1) + ',' + yPos(vals[i]).toFixed(1));
    svg += '<polyline points="' + pts.join(' ') + '" fill="none" stroke="var(--primary)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>';
    for (i = 0; i < n; i++) {
      svg += '<circle cx="' + xPos(i).toFixed(1) + '" cy="' + yPos(vals[i]).toFixed(1) + '" r="2.4" fill="var(--primary)" stroke="var(--surface)" stroke-width="1"/>';
    }
    // 参照月数值标注
    if (ref) {
      var ri = parseInt(ref.ym.slice(5), 10) - 1;
      svg += '<text x="' + Math.min(xPos(ri), x1 - 2).toFixed(1) + '" y="' + Math.max(yPos(vals[ri]) - 8, yTop + 2).toFixed(1) +
        '" text-anchor="end" font-size="10" font-weight="700" fill="var(--primary-deep)">' + tickTxt(vals[ri]) + '</text>';
    }
    svg += '</svg>';
    return '<div class="trend-card"><div class="trend-title">' + title + '</div>' +
      '<div class="chart-box">' + svg + '</div>' + utilTrendLines(st, ref, ki) + '</div>';
  }
  function renderUtility() {
    var ki = utilKindInfo(state.utilKind);
    document.querySelectorAll('#utilKindSeg button').forEach(function (b) {
      b.classList.toggle('on', b.dataset.ukind === state.utilKind);
    });
    var sel = $('utilYearSel');
    var ys = utilYearList();
    if (ys.indexOf(state.utilYear) < 0) state.utilYear = ys[0];
    var yh = '';
    ys.forEach(function (y) {
      yh += '<option value="' + y + '"' + (y === state.utilYear ? ' selected' : '') + '>' + y + '年</option>';
    });
    sel.innerHTML = yh;

    var st = S.utilStats(state.utilKind, state.utilYear);
    $('utilYearAmt').textContent = fmt(st.totalAmount);
    $('utilAvg').textContent = st.avgPrice != null ? st.avgPrice.toFixed(2) : '—';
    $('utilAvgName').textContent = '均价 元/' + ki.unit;
    // 参照月：选中年为当年 → 本月；否则取有记录的最近月
    var tm = S.thisMonth();
    var ref = null;
    if (tm.slice(0, 4) === state.utilYear) ref = st.months[parseInt(tm.slice(5), 10) - 1];
    else for (var i = 11; i >= 0; i--) { if (st.months[i].amount > 0) { ref = st.months[i]; break; } }
    $('utilMonthAmt').textContent = fmt(ref ? ref.amount : 0);
    $('utilMonthName').textContent = ref ? parseInt(ref.ym.slice(5), 10) + '月缴费' : '本月缴费';

    var wrap = $('utilWrap');
    var bills = S.utilBills(state.utilKind).filter(function (b) { return b.ym.slice(0, 4) === state.utilYear; });
    var html = utilChartHtml(ki, st, ref);
    if (!bills.length) {
      wrap.innerHTML = html + '<div class="empty-tip"><div class="empty-art">' + UTIL_TAB[state.utilKind].icon + '</div>' +
        state.utilYear + ' 年暂无' + ki.cn + '记录<br>点右下角「＋ 记缴费」录入账单</div>';
      return;
    }
    var groups = {};
    bills.forEach(function (r) { (groups[r.ym] = groups[r.ym] || []).push(r); });
    var months = Object.keys(groups).sort().reverse();
    months.forEach(function (m) {
      var arr = groups[m];
      var sum = 0, usg = 0;
      arr.forEach(function (r) { sum += r.amount; if (r.usage > 0) usg += r.usage; });
      html += '<div class="mo-head">' + monthLabel(m) +
        '<span class="mo-sum">合计 ' + fmt(Math.round(sum * 100) / 100) +
        (usg > 0 ? ' · 用量 ' + (Math.round(usg * 100) / 100) + ' ' + ki.unit : '') + '</span></div>';
      html += '<div class="rec-card">';
      arr.forEach(function (r) {
        html += '<div class="rec-row" data-uid="' + r.id + '">' +
          '<span class="cat-chip">' + UTIL_TAB[r.kind].icon + '</span>' +
          '<div class="rec-main"><div class="rec-name">' + esc(ki.cn) +
          (r.note ? '<span class="rec-sub" style="display:inline;font-weight:400"> · ' + esc(r.note) + '</span>' : '') + '</div>' +
          '<div class="rec-sub">用量 ' + (r.usage > 0 ? r.usage + ' ' + ki.unit : '—') +
          ' · 单价 ' + utilPriceTxt(r.amount, r.usage, ki.unit) +
          ' · ' + (r.payDate ? '缴于 ' + r.payDate.slice(5) : '未标记缴费日') + '</div></div>' +
          '<div class="rec-right"><div class="rec-amt out">' + fmt(r.amount) + '</div>' +
          '<span class="rec-edit">编辑</span></div></div>';
      });
      html += '</div>';
    });
    wrap.innerHTML = html;
  }

  /* ---------- 渲染：我的页 ---------- */
  function renderMe() {
    var server = window.XJ ? window.XJ.getServer() : '';
    var syncOn = window.XJSync && window.XJSync.state.on;
    $('meServer').textContent = server || '（本机模式）';
    $('meSyncState').textContent = syncOn ? '已连接，自动同步中' : '本地模式（未连接数据中心）';
    $('meVer').textContent = VERSION;
    $('dataVer').textContent = S.metaSalary.ver || '';
  }

  function render() {
    document.querySelectorAll('.tabbar button').forEach(function (b) {
      b.classList.toggle('on', b.dataset.tab === state.tab);
    });
    document.querySelectorAll('.view').forEach(function (v) {
      v.classList.toggle('active', v.id === 'view-' + state.tab);
    });
    var fab = $('fab');
    if (state.tab === 'salary') { fab.style.display = ''; fab.textContent = '＋ 工资'; }
    else if (state.tab === 'expense') { fab.style.display = ''; fab.textContent = '＋ 记账'; }
    else if (state.tab === 'favor') { fab.style.display = ''; fab.textContent = '＋ 人情'; }
    else if (state.tab === 'utility') { fab.style.display = ''; fab.textContent = '＋ 记缴费'; }
    else fab.style.display = 'none';
    if (state.tab === 'salary') renderSalary();
    else if (state.tab === 'expense') renderExpense();
    else if (state.tab === 'favor') renderFavor();
    else if (state.tab === 'utility') renderUtility();
    else renderMe();
  }

  /* ---------- 工资表单（添加 / 编辑，含即时核对） ---------- */
  function salRowHTML(name, amt) {
    return '<div class="sal-row">' +
      '<input class="sr-name" maxlength="30" placeholder="项目名" value="' + esc(name || '') + '">' +
      '<input class="sr-amt" type="number" step="0.01" inputmode="decimal" placeholder="0.00" value="' + (amt ? amt : '') + '">' +
      '<button type="button" class="sr-rm" data-act="rmRow">✕</button></div>';
  }
  function fillSalRows(containerId, tpl, rows) {
    var html = '';
    tpl.forEach(function (n) {
      var v = 0;
      rows.forEach(function (r) { if (r.name === n) v = r.amount; });
      html += salRowHTML(n, v);
    });
    // 模板之外的自定义行也带上
    rows.forEach(function (r) {
      if (tpl.indexOf(r.name) < 0) html += salRowHTML(r.name, r.amount);
    });
    $(containerId).innerHTML = html;
  }
  function readSalRows(containerId) {
    var rows = [];
    $(containerId).querySelectorAll('.sal-row').forEach(function (row) {
      var name = row.querySelector('.sr-name').value.trim().slice(0, 30);
      if (!name) return;
      var amt = parseFloat(row.querySelector('.sr-amt').value);
      rows.push({ name: name, amount: isNaN(amt) ? 0 : Math.round(amt * 100) / 100 });
    });
    return rows;
  }
  function sumRows(containerId) {
    var s = 0;
    $(containerId).querySelectorAll('.sal-row').forEach(function (row) {
      var amt = parseFloat(row.querySelector('.sr-amt').value);
      if (!isNaN(amt)) s += amt;
    });
    return Math.round(s * 100) / 100;
  }
  // 即时核对：应发合计 / 扣款合计 / 理论实发 / 差异
  function calcSalaryCheck() {
    var g = sumRows('fGrossRows');
    var d = sumRows('fDeductRows');
    var theory = Math.round((g - d) * 100) / 100;
    $('chkGross').textContent = fmt(g);
    $('chkDeduct').textContent = fmt(d);
    $('chkTheory').textContent = fmt(theory);
    var box = $('chkDiff');
    var raw = $('fActual').value.trim();
    if (raw === '') {
      box.className = 'chk-result idle';
      box.textContent = '输入实发金额后自动核对';
      return;
    }
    var actual = parseFloat(raw);
    if (isNaN(actual)) {
      box.className = 'chk-result idle';
      box.textContent = '实发金额格式不对';
      return;
    }
    var diff = Math.round((actual - theory) * 100) / 100;
    if (Math.abs(diff) < 0.005) {
      box.className = 'chk-result ok';
      box.textContent = '✓ 与工资条一致';
    } else {
      box.className = 'chk-result bad';
      box.textContent = '差异 ' + (diff > 0 ? '+' : '') + fmt(diff) + '，请核对';
    }
  }

  function sheetSalary(rec) {
    var isEdit = !!rec;
    openSheet(
      '<div class="f-title">' + (isEdit ? '编辑工资条' : '记工资') + '</div>' +
      '<div class="f-sub">逐项填入工资条金额，底部自动核对差异</div>' +
      '<div class="f-row2">' +
      '<div class="f-field"><label>月份</label><select id="fMonth" class="f-select-in">' +
      monthOptions(isEdit ? rec.month : S.thisMonth()) + '</select></div>' +
      '<div class="f-field"><label>工作名</label><input id="fJob" class="f-input" maxlength="20" placeholder="如：工作A" value="' + esc(isEdit ? rec.job : '') + '"></div>' +
      '</div>' +
      '<div class="f-field"><label>应发项</label><div class="sal-sec">' +
      '<div class="sal-sec-title">应发合计项目<button type="button" class="sal-add" data-act="addRow" data-target="fGrossRows">＋ 加一行</button></div>' +
      '<div id="fGrossRows"></div></div></div>' +
      '<div class="f-field"><label>扣款项</label><div class="sal-sec">' +
      '<div class="sal-sec-title">扣款合计项目<button type="button" class="sal-add" data-act="addRow" data-target="fDeductRows">＋ 加一行</button></div>' +
      '<div id="fDeductRows"></div></div></div>' +
      '<div class="f-field"><label>实发金额（工资条上的到手数）</label><input id="fActual" class="f-input" type="number" step="0.01" inputmode="decimal" placeholder="0.00" value="' + (isEdit && rec.actual ? rec.actual : '') + '"></div>' +
      '<div class="chk-area">' +
      '<div class="chk-line">应发合计<b id="chkGross">¥0.00</b></div>' +
      '<div class="chk-line">扣款合计<b id="chkDeduct">¥0.00</b></div>' +
      '<div class="chk-line theory">理论实发（应发−扣款）<b id="chkTheory">¥0.00</b></div>' +
      '<div class="chk-result idle" id="chkDiff">输入实发金额后自动核对</div>' +
      '</div>' +
      '<div class="f-field"><label>备注</label><input id="fNote" class="f-input" maxlength="100" placeholder="选填" value="' + esc(isEdit ? rec.note : '') + '"></div>' +
      (isEdit ? '<div class="f-acts2"><button id="fDelete" class="btn danger">删除</button></div>' : '') +
      '<button id="fSave" class="btn primary block f-submit">保存</button>'
    );
    fillSalRows('fGrossRows', S.GROSS_TPL, isEdit ? rec.gross : []);
    fillSalRows('fDeductRows', S.DEDUCT_TPL, isEdit ? rec.deduct : []);
    calcSalaryCheck();

    var body = $('sheetBody');
    body.addEventListener('input', function (e) {
      if (e.target.closest('.sal-row') || e.target === $('fActual')) calcSalaryCheck();
    });
    body.addEventListener('click', function (e) {
      var add = e.target.closest('[data-act="addRow"]');
      if (add) {
        $(add.dataset.target).insertAdjacentHTML('beforeend', salRowHTML('', ''));
        return;
      }
      var rm = e.target.closest('[data-act="rmRow"]');
      if (rm) {
        rm.closest('.sal-row').remove();
        calcSalaryCheck();
      }
    });
    $('fSave').addEventListener('click', function () {
      var raw = $('fActual').value.trim();
      var actual = parseFloat(raw);
      if (raw === '' || isNaN(actual)) { toast('请填写实发金额'); return; }
      var data = {
        month: $('fMonth').value,
        job: $('fJob').value.trim() || '工资',
        actual: Math.round(actual * 100) / 100,
        gross: readSalRows('fGrossRows'),
        deduct: readSalRows('fDeductRows'),
        note: $('fNote').value.trim()
      };
      if (isEdit) S.salaryUpdate(rec.id, data);
      else S.salaryAdd(data);
      closeSheet();
      toast(isEdit ? '已保存工资条' : '已记一笔工资');
    });
    if (isEdit) {
      $('fDelete').addEventListener('click', function () {
        confirmDo('删除工资条', '将删除 ' + monthLabel(rec.month) + '「' + rec.job + '」并同步到其他设备，确定？', true, function () {
          S.salaryRemove(rec.id);
          closeSheet();
          toast('已删除');
        });
      });
    }
  }

  /* ---------- 记账表单 ---------- */
  function sheetExpense(rec) {
    var isEdit = !!rec;
    var type = isEdit ? rec.type : 'expense';
    var cat = isEdit ? rec.cat : '餐饮';
    var catHtml = '';
    S.CATS.forEach(function (c) {
      catHtml += '<button type="button" data-ecat="' + c + '"' + (c === cat ? ' class="on"' : '') + '>' + CAT_ICONS[c] + ' ' + c + '</button>';
    });
    // 人情联动字段（仅新增模式）：分类=人情 时显示，保存后同步记入人情来往
    var favorEvtHtml = '';
    if (!isEdit) {
      S.EVENTS.forEach(function (ev) {
        favorEvtHtml += '<option value="' + ev + '"' + (ev === '其他' ? ' selected' : '') + '>' + ev + '</option>';
      });
    }
    openSheet(
      '<div class="f-title">' + (isEdit ? '编辑账目' : '记一笔') + '</div>' +
      '<div class="f-field"><label>类型</label><div class="type-chips">' +
      '<button type="button" data-etype="expense"' + (type === 'expense' ? ' class="on expense"' : '') + '>支出</button>' +
      '<button type="button" data-etype="income"' + (type === 'income' ? ' class="on income"' : '') + '>收入</button></div></div>' +
      '<div class="f-field"><label>分类</label><div class="grid-chips">' + catHtml + '</div></div>' +
      (!isEdit ?
      '<div id="fFavorExtra" style="display:none">' +
      '<div class="f-row2">' +
      '<div class="f-field"><label>人情对象</label><input id="fFavorPerson" class="f-input" maxlength="20" placeholder="张三（留空记未记名）"></div>' +
      '<div class="f-field"><label>事件</label><select id="fFavorEvent" class="f-select-in">' + favorEvtHtml + '</select></div>' +
      '</div>' +
      '<div class="f-sub" style="padding-bottom:0">保存后将同时记入人情来往</div>' +
      '</div>' : '') +
      '<div class="f-row2">' +
      '<div class="f-field"><label>日期</label><input id="fDate" class="f-input" type="date" value="' + (isEdit ? rec.date : S.todayStr()) + '"></div>' +
      '<div class="f-field"><label>金额</label><input id="fAmount" class="f-input" type="number" step="0.01" inputmode="decimal" placeholder="0.00" value="' + (isEdit && rec.amount ? rec.amount : '') + '"></div>' +
      '</div>' +
      '<div class="f-field"><label>备注</label><input id="fNote" class="f-input" maxlength="50" placeholder="选填，≤50字" value="' + esc(isEdit ? rec.note : '') + '"></div>' +
      (isEdit ? '<div class="f-acts2"><button id="fDelete" class="btn danger">删除</button></div>' : '') +
      '<button id="fSave" class="btn primary block f-submit">保存</button>'
    );
    var body = $('sheetBody');
    body.addEventListener('click', function (e) {
      var t = e.target.closest('[data-etype]');
      if (t) {
        type = t.dataset.etype;
        body.querySelectorAll('[data-etype]').forEach(function (x) {
          x.className = x === t ? ('on ' + type) : '';
        });
        return;
      }
      var c = e.target.closest('[data-ecat]');
      if (c) {
        cat = c.dataset.ecat;
        body.querySelectorAll('[data-ecat]').forEach(function (x) { x.classList.toggle('on', x === c); });
        var extra = $('fFavorExtra');
        if (extra) extra.style.display = cat === '人情' ? '' : 'none';
      }
    });
    $('fSave').addEventListener('click', function () {
      var amt = parseFloat($('fAmount').value);
      if (isNaN(amt) || amt <= 0) { toast('请填写正确的金额'); return; }
      var data = {
        date: $('fDate').value || S.todayStr(),
        type: type,
        cat: cat,
        amount: Math.round(amt * 100) / 100,
        note: $('fNote').value.trim()
      };
      if (isEdit) {
        S.expenseUpdate(rec.id, data);
      } else {
        var eid = S.expenseAdd(data);
        var favorOk = false;
        if (eid && cat === '人情') {
          try {
            favorOk = !!S.favorAdd({
              date: data.date,
              person: ($('fFavorPerson') && $('fFavorPerson').value.trim()) || '未记名',
              event: $('fFavorEvent') ? $('fFavorEvent').value : '其他',
              dir: type === 'income' ? 'in' : 'out',
              amount: data.amount,
              note: '来自记账' + (data.note ? '·' + data.note : '')
            });
          } catch (e2) { favorOk = false; }
        }
        var msg = type === 'income' ? '已记收入 ' + fmt(data.amount) : '已记支出 ' + fmt(data.amount);
        closeSheet();
        toast(favorOk ? msg + '，已同时记入人情来往'
          : (cat === '人情' ? msg + '（人情来往未记上：存储空间不足）' : msg));
        return;
      }
      closeSheet();
      toast('已保存');
    });
    if (isEdit) {
      $('fDelete').addEventListener('click', function () {
        confirmDo('删除账目', '将删除该笔「' + rec.cat + ' ' + fmt(rec.amount) + '」并同步到其他设备，确定？', true, function () {
          S.expenseRemove(rec.id);
          closeSheet();
          toast('已删除');
        });
      });
    }
  }

  /* ---------- 人情表单 ---------- */
  function sheetFavor(rec) {
    var isEdit = !!rec;
    var evt = isEdit ? rec.event : '婚礼';
    var dir = isEdit ? rec.dir : 'out';
    var evtHtml = '';
    S.EVENTS.forEach(function (ev) {
      evtHtml += '<button type="button" data-fevent="' + ev + '"' + (ev === evt ? ' class="on"' : '') + '>' + EVT_ICONS[ev] + ' ' + ev + '</button>';
    });
    openSheet(
      '<div class="f-title">' + (isEdit ? '编辑人情' : '记人情') + '</div>' +
      '<div class="f-row2">' +
      '<div class="f-field"><label>日期</label><input id="fDate" class="f-input" type="date" value="' + (isEdit ? rec.date : S.todayStr()) + '"></div>' +
      '<div class="f-field"><label>人名</label><input id="fPerson" class="f-input" maxlength="20" placeholder="如：张三" value="' + esc(isEdit ? rec.person : '') + '"></div>' +
      '</div>' +
      '<div class="f-field"><label>事件</label><div class="grid-chips">' + evtHtml + '</div></div>' +
      '<div class="f-field"><label>方向</label><div class="type-chips">' +
      '<button type="button" data-fdir="out"' + (dir === 'out' ? ' class="on expense"' : '') + '>我们出</button>' +
      '<button type="button" data-fdir="in"' + (dir === 'in' ? ' class="on income"' : '') + '>我们收</button></div></div>' +
      '<div class="f-field"><label>金额</label><input id="fAmount" class="f-input" type="number" step="0.01" inputmode="decimal" placeholder="0.00" value="' + (isEdit && rec.amount ? rec.amount : '') + '"></div>' +
      '<div class="f-field"><label>备注</label><input id="fNote" class="f-input" maxlength="50" placeholder="选填，≤50字" value="' + esc(isEdit ? rec.note : '') + '"></div>' +
      (isEdit ? '<div class="f-acts2"><button id="fDelete" class="btn danger">删除</button></div>' : '') +
      '<button id="fSave" class="btn primary block f-submit">保存</button>'
    );
    var body = $('sheetBody');
    body.addEventListener('click', function (e) {
      var d = e.target.closest('[data-fdir]');
      if (d) {
        dir = d.dataset.fdir;
        body.querySelectorAll('[data-fdir]').forEach(function (x) {
          x.className = x === d ? ('on ' + (dir === 'out' ? 'expense' : 'income')) : '';
        });
        return;
      }
      var ev = e.target.closest('[data-fevent]');
      if (ev) {
        evt = ev.dataset.fevent;
        body.querySelectorAll('[data-fevent]').forEach(function (x) { x.classList.toggle('on', x === ev); });
      }
    });
    $('fSave').addEventListener('click', function () {
      var person = $('fPerson').value.trim();
      if (!person) { toast('请填写人名'); return; }
      var amt = parseFloat($('fAmount').value);
      if (isNaN(amt) || amt <= 0) { toast('请填写正确的金额'); return; }
      var data = {
        date: $('fDate').value || S.todayStr(),
        person: person,
        event: evt,
        dir: dir,
        amount: Math.round(amt * 100) / 100,
        note: $('fNote').value.trim()
      };
      if (isEdit) S.favorUpdate(rec.id, data);
      else S.favorAdd(data);
      closeSheet();
      toast(isEdit ? '已保存' : '已记人情');
    });
    if (isEdit) {
      $('fDelete').addEventListener('click', function () {
        confirmDo('删除人情', '将删除「' + rec.person + ' ' + rec.event + '」并同步到其他设备，确定？', true, function () {
          S.favorRemove(rec.id);
          closeSheet();
          toast('已删除');
        });
      });
    }
  }

  /* ---------- 水电燃：缴费表单（添加 / 编辑） ---------- */
  function sheetUtilityForm(rec) {
    var isEdit = !!rec;
    var kind = isEdit ? rec.kind : state.utilKind;
    var ki = utilKindInfo(kind);
    var chipHtml = '';
    Object.keys(UTIL_TAB).forEach(function (k) {
      chipHtml += '<button type="button" data-uikind="' + k + '"' + (k === kind ? ' class="on"' : '') + '>' +
        UTIL_TAB[k].icon + ' ' + UTIL_TAB[k].tab + '</button>';
    });
    openSheet(
      '<div class="f-title">' + (isEdit ? '编辑缴费记录' : '记录缴费') + '</div>' +
      '<div class="f-sub">保存后自动同步一笔支出到「记账」，不重复记账</div>' +
      '<div class="f-field"><label>类型</label><div class="grid-chips grid-chips3">' + chipHtml + '</div></div>' +
      '<div class="f-row2">' +
      '<div class="f-field"><label>账单月份</label><input id="fUym" class="f-input" type="month" value="' + (isEdit ? rec.ym : S.thisMonth()) + '"></div>' +
      '<div class="f-field"><label>实缴金额</label><input id="fUAmount" class="f-input" type="number" step="0.01" inputmode="decimal" placeholder="0.00" value="' + (isEdit && rec.amount ? rec.amount : '') + '"></div>' +
      '</div>' +
      '<div class="f-row2">' +
      '<div class="f-field"><label id="fUUsageLbl">用量（' + ki.unit + '，选填）</label><input id="fUUsage" class="f-input" type="number" step="0.01" inputmode="decimal" placeholder="不知道可留空" value="' + (isEdit && rec.usage != null ? rec.usage : '') + '"></div>' +
      '<div class="f-field"><label>缴费日期（选填）</label><input id="fUPayDate" class="f-input" type="date" value="' + (isEdit ? rec.payDate : '') + '"></div>' +
      '</div>' +
      '<div class="f-field"><label>备注</label><input id="fUNote" class="f-input" maxlength="80" placeholder="选填，≤80字" value="' + esc(isEdit ? rec.note : '') + '"></div>' +
      (isEdit ? '<div class="f-acts2"><button id="fUDelete" class="btn danger">删除</button></div>' : '') +
      '<button id="fUSave" class="btn primary block f-submit">保存</button>'
    );
    var body = $('sheetBody');
    body.addEventListener('click', function (e) {
      var c = e.target.closest('[data-uikind]');
      if (!c) return;
      kind = c.dataset.uikind;
      ki = utilKindInfo(kind);
      body.querySelectorAll('[data-uikind]').forEach(function (x) { x.classList.toggle('on', x === c); });
      $('fUUsageLbl').textContent = '用量（' + ki.unit + '，选填）';
    });
    $('fUSave').addEventListener('click', function () {
      var ym = $('fUym').value.trim();
      if (!/^\d{4}-\d{2}$/.test(ym)) { toast('请填写账单月份（格式 2026-01）'); return; }
      var amt = parseFloat($('fUAmount').value);
      if (isNaN(amt) || amt <= 0) { toast('请填写正确的实缴金额'); return; }
      var usageRaw = $('fUUsage').value.trim();
      var usage = usageRaw === '' ? null : parseFloat(usageRaw);
      if (usage !== null && (isNaN(usage) || usage < 0)) { toast('用量格式不对'); return; }
      // 用量填 0 会被存储层归一为「未记用量」（null）：明确提示，避免用户以为 0 被记录
      if (usage === 0) { toast('用量 0 将按「未记用量」保存'); }
      var data = {
        kind: kind,
        ym: ym,
        amount: Math.round(amt * 100) / 100,
        usage: usage === null ? null : Math.round(usage * 100) / 100,
        payDate: $('fUPayDate').value || '',
        note: $('fUNote').value.trim()
      };
      if (isEdit) S.billUpdate(rec.id, data);
      else S.billAdd(data);
      closeSheet();
      toast(isEdit ? '已保存，记账已同步更新' : '已记缴费，并同步到记账');
    });
    if (isEdit) {
      $('fUDelete').addEventListener('click', function () {
        confirmDo('删除缴费记录', '将删除 ' + monthLabel(rec.ym) + '「' + ki.cn + ' ' + fmt(rec.amount) + '」，记账中的同步条目一并删除，并同步到其他设备，确定？', true, function () {
          S.billRemove(rec.id);
          closeSheet();
          toast('已删除');
        });
      });
    }
  }

  /* ---------- 水电燃：阶梯价格配置 ---------- */
  function utilTierRow(t) {
    t = t || {};
    return '<div class="sal-row">' +
      '<input class="sr-amt" data-tup type="number" step="0.01" inputmode="decimal" placeholder="用量上限(留空=不限)" value="' + (t.up != null ? t.up : '') + '">' +
      '<input class="sr-amt" data-tprice type="number" step="0.0001" inputmode="decimal" placeholder="单价" value="' + (t.price != null ? t.price : '') + '">' +
      '<button type="button" class="sr-rm" data-act="rmTier">✕</button></div>';
  }
  function sheetUtilCfg() {
    var ki = utilKindInfo(state.utilKind);
    var cfg = S.utilCfg(state.utilKind);
    openSheet(
      '<div class="f-title">阶梯价格 · ' + ki.cn + '</div>' +
      '<div class="f-sub">基础额度内按一档计价，超出按高档计价；仅作参考展示，不影响记账金额</div>' +
      '<div class="f-field"><label>基础额度（' + ki.unit + '）</label>' +
      '<input id="fUBase" class="f-input" type="number" step="0.01" inputmode="decimal" value="' + cfg.base + '"></div>' +
      '<div class="f-field"><label>阶梯单价（元/' + ki.unit + '）</label><div class="sal-sec">' +
      '<div class="sal-sec-title">各档用量上限与单价<button type="button" class="sal-add" data-act="addTier">＋ 加一档</button></div>' +
      '<div id="fUTiers"></div></div></div>' +
      '<button id="fUCfgSave" class="btn primary block f-submit">保存</button>'
    );
    var th = '';
    cfg.tiers.forEach(function (t) { th += utilTierRow(t); });
    $('fUTiers').innerHTML = th;
    var body = $('sheetBody');
    body.addEventListener('click', function (e) {
      if (e.target.closest('[data-act="addTier"]')) {
        $('fUTiers').insertAdjacentHTML('beforeend', utilTierRow({}));
        return;
      }
      var rm = e.target.closest('[data-act="rmTier"]');
      if (rm) rm.closest('.sal-row').remove();
    });
    $('fUCfgSave').addEventListener('click', function () {
      var base = parseFloat($('fUBase').value);
      if (isNaN(base) || base < 0) { toast('请填写正确的基础额度'); return; }
      var tiers = [];
      var bad = false;
      document.querySelectorAll('#fUTiers .sal-row').forEach(function (row) {
        var upRaw = row.querySelector('[data-tup]').value.trim();
        var prRaw = row.querySelector('[data-tprice]').value.trim();
        var price = parseFloat(prRaw);
        if (prRaw === '' || isNaN(price) || price < 0) { bad = true; return; }
        tiers.push({ up: upRaw === '' ? null : parseFloat(upRaw), price: Math.round(price * 10000) / 10000 });
      });
      if (bad || !tiers.length) { toast('每一档都要填单价'); return; }
      tiers.sort(function (a, b) {
        return (a.up === null ? Infinity : a.up) - (b.up === null ? Infinity : b.up);
      });
      S.utilCfgSave(state.utilKind, tiers, Math.round(base * 100) / 100);
      closeSheet();
      toast('已保存阶梯价格');
    });
  }

  /* ---------- 备份 ---------- */
  function exportBackup() {
    var name = 'family-finance_' + S.todayStr().replace(/-/g, '') + '_v' + VERSION + '.json';
    var json = JSON.stringify(S.exportJSON(), null, 2);
    if (window.AndroidBridge && window.AndroidBridge.saveBackup) {
      try {
        window.AndroidBridge.saveBackup(json, name);
        toast('已保存到 bak 目录：' + name);
        return;
      } catch (e) { /* 回退浏览器下载 */ }
    }
    var blob = new Blob([json], { type: 'application/json' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 3000);
    toast('已下载备份文件');
  }

  function bindImport() {
    $('importInput').addEventListener('change', function () {
      var file = this.files[0];
      this.value = '';
      if (!file) return;
      var reader = new FileReader();
      reader.onload = function () {
        var obj = null;
        try { obj = JSON.parse(reader.result); } catch (e) { /* 忽略 */ }
        if (!obj || (!Array.isArray(obj.salary) && !Array.isArray(obj.expense) &&
          !Array.isArray(obj.favor) && !Array.isArray(obj.utility))) {
          toast('备份文件格式不对');
          return;
        }
        confirmDo('导入备份', '将按 id 并集合并到现有数据（不覆盖已有内容），确定？', false, function () {
          S.importJSON(obj);
          toast('导入完成');
        });
      };
      reader.readAsText(file, 'utf-8');
    });
  }

  /* ---------- 事件绑定 ---------- */
  function bind() {
    document.querySelectorAll('.tabbar button').forEach(function (b) {
      b.addEventListener('click', function () {
        state.tab = b.dataset.tab;
        render();
      });
    });

    $('fab').addEventListener('click', function () {
      if (state.tab === 'salary') sheetSalary(null);
      else if (state.tab === 'expense') sheetExpense(null);
      else if (state.tab === 'favor') sheetFavor(null);
      else if (state.tab === 'utility') sheetUtilityForm(null);
    });

    $('btnHome').addEventListener('click', function () {
      if (window.XJ) location.href = '../../index.html';
    });

    // 工资页：点行编辑
    $('salaryWrap').addEventListener('click', function (e) {
      var row = e.target.closest('[data-sid]');
      if (!row) return;
      var rec = S.salaryGet(row.dataset.sid);
      if (rec) sheetSalary(rec);
    });

    // 记账页：点行编辑
    $('expenseWrap').addEventListener('click', function (e) {
      var row = e.target.closest('[data-eid]');
      if (!row) return;
      var rec = S.expenseGet(row.dataset.eid);
      if (rec) sheetExpense(rec);
    });

    // 人情页：年份筛选 / 模式切换 / 点行编辑
    $('favorYearSel').addEventListener('change', function () {
      state.favorYear = this.value;
      renderFavor();
    });
    $('modeList').addEventListener('click', function () {
      state.favorMode = 'list';
      renderFavor();
    });
    $('modePerson').addEventListener('click', function () {
      state.favorMode = 'person';
      renderFavor();
    });

    // 工资/记账页：表格(月份×项目总览) ↔ 列表 切换
    $('salModeTbl').addEventListener('click', function () { state.salMode = 'table'; renderSalary(); });
    $('salModeList').addEventListener('click', function () { state.salMode = 'list'; renderSalary(); });
    $('expModeTbl').addEventListener('click', function () { state.expMode = 'table'; renderExpense(); });
    $('expModeList').addEventListener('click', function () { state.expMode = 'list'; renderExpense(); });
    $('favorWrap').addEventListener('click', function (e) {
      var row = e.target.closest('[data-vid]');
      if (!row) return;
      var rec = S.favorGet(row.dataset.vid);
      if (rec) sheetFavor(rec);
    });

    // 水电燃页：类型切换 / 年份筛选 / 记录缴费 / 阶梯配置 / 点行编辑
    document.querySelectorAll('#utilKindSeg button').forEach(function (b) {
      b.addEventListener('click', function () {
        state.utilKind = b.dataset.ukind;
        renderUtility();
      });
    });
    $('utilYearSel').addEventListener('change', function () {
      state.utilYear = this.value;
      renderUtility();
    });
    $('btnUtilRecord').addEventListener('click', function () { sheetUtilityForm(null); });
    $('btnUtilCfg').addEventListener('click', function () { sheetUtilCfg(); });
    $('utilWrap').addEventListener('click', function (e) {
      var row = e.target.closest('[data-uid]');
      if (!row) return;
      var rec = S.utilBillGet(row.dataset.uid);
      if (rec && !rec.del) sheetUtilityForm(rec);
    });

    // 我的页
    $('opHome').addEventListener('click', function () {
      if (window.XJ) location.href = '../../index.html';
    });
    $('opExport').addEventListener('click', exportBackup);
    $('opImport').addEventListener('click', function () { $('importInput').click(); });
    $('opClear').addEventListener('click', function () {
      confirmDo('清空数据', '将删除全部工资、记账、人情与水电燃记录并同步到其他设备（阶梯价恢复默认），确定？', true, function () {
        S.clearAll();
        toast('已清空');
      });
    });

    bindImport();

    // 弹层关闭
    $('sheetMask').addEventListener('click', function (e) {
      if (e.target === this) closeSheet();
    });
    $('modalCancel').addEventListener('click', closeModal);
    $('modalOk').addEventListener('click', function () {
      var cb = confirmCb;
      closeModal();
      if (cb) cb();
    });
  }

  function init() {
    bind();
    render();
    S.onChange = render;
    if (window.XJSync) {
      window.XJSync.onChange = render;
      window.XJSync.init();
    }
    window.addEventListener('focus', render);
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) render();
    });
  }

  document.addEventListener('DOMContentLoaded', init);
})();
