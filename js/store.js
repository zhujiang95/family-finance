/* ===== 家庭收支 family-finance · 数据存储层 =====
 * localStorage 即时写兜底；宿主模式（window.XJ 存在，../../js/sync.js 提供 XJSync）
 * 按 seq 分区协议同步三分区：finance.salary（工资条）/ finance.expense（记账）/ finance.favor（人情来往）。
 * 独立运行（直接打开模块页）为纯 localStorage，无服务器配置。
 * 数据模型：
 *   salary  = { id, job(工作名≤20), month('YYYY-MM'), actual(实发数字),
 *               gross:[{ name, amount }], deduct:[{ name, amount }], note, ts }
 *   expense = { id, date('YYYY-MM-DD'), type:'expense'|'income', cat(枚举), amount, note(≤50), ts }
 *   favor   = { id, date('YYYY-MM-DD'), person(≤20), event(枚举), dir:'out'|'in', amount, note(≤50), ts }
 * 多端合并：三分区均按 id 并集（本地条目优先，远端新增追加末尾）。
 * 备份导出：AndroidBridge.saveBackup(json, fileName)
 */
window.FF = window.FF || {};
window.FF.version = '1.2.0';

(function () {
  'use strict';

  var SEC_SALARY = 'finance.salary';
  var SEC_EXPENSE = 'finance.expense';
  var SEC_FAVOR = 'finance.favor';
  var KEY_SALARY = 'ff_salary_v1';
  var KEY_META_SALARY = 'ff_meta_salary_v1';
  var KEY_EXPENSE = 'ff_expense_v1';
  var KEY_META_EXPENSE = 'ff_meta_expense_v1';
  var KEY_FAVOR = 'ff_favor_v1';
  var KEY_META_FAVOR = 'ff_meta_favor_v1';

  var CATS = ['餐饮', '交通', '购物', '居住', '医疗', '教育', '娱乐', '人情', '其他'];
  var EVENTS = ['婚礼', '生日', '满月', '乔迁', '探望', '丧事', '其他'];
  // 工资条模板（应发项 / 扣款项），新增记录时预置
  var GROSS_TPL = ['应发工资', '岗位工资', '月度绩效', '加班费', '高温补贴', '取暖费', '年终奖', '其他', '医疗报销'];
  var DEDUCT_TPL = ['失业保险', '医疗保险', '住房公积金', '企业年金', '个人所得税', '工会费', '其他'];

  function emptyMeta() { return { ver: '', ts: 0, dirty: false }; }

  function loadJSON(key, fallback) {
    try {
      var raw = localStorage.getItem(key);
      if (raw != null) return JSON.parse(raw);
    } catch (e) { /* 忽略损坏数据 */ }
    return fallback;
  }
  function saveJSON(key, val) {
    try { localStorage.setItem(key, JSON.stringify(val)); }
    catch (e) { if (store.onQuota) store.onQuota(); }
  }
  function genVer() {
    var n = new Date();
    function p(x) { x = String(x); return x.length < 2 ? '0' + x : x; }
    return 'v' + n.getFullYear() + p(n.getMonth() + 1) + p(n.getDate()) +
      p(n.getHours()) + p(n.getMinutes()) + p(n.getSeconds()) +
      Math.random().toString(36).slice(2, 6);
  }
  function newId() {
    return 'f' + Date.now().toString(36) + Math.floor(Math.random() * 1e4).toString(36);
  }
  function pad2(x) { x = String(x); return x.length < 2 ? '0' + x : x; }
  function todayStr() {
    var n = new Date();
    return n.getFullYear() + '-' + pad2(n.getMonth() + 1) + '-' + pad2(n.getDate());
  }
  function thisMonth() {
    var n = new Date();
    return n.getFullYear() + '-' + pad2(n.getMonth() + 1);
  }
  // 金额数字兜底：保留两位小数，非法 → 0
  function money(v) {
    var n = Math.round(+v * 100) / 100;
    return isNaN(n) ? 0 : n;
  }
  function normRows(arr) {
    return (Array.isArray(arr) ? arr : []).map(function (r) {
      r = r || {};
      return { name: String(r.name || '').trim().slice(0, 30), amount: money(r.amount) };
    }).filter(function (r) { return r.name; });
  }

  /* ---------- 规范化 ---------- */
  function normSalary(s) {
    s = s || {};
    return {
      id: String(s.id || ''),
      job: String(s.job || '').trim().slice(0, 20) || '工资',
      month: /^\d{4}-\d{2}$/.test(s.month) ? s.month : thisMonth(),
      actual: money(s.actual),
      gross: normRows(s.gross),
      deduct: normRows(s.deduct),
      note: String(s.note || '').trim().slice(0, 100),
      ts: +s.ts || 0
    };
  }
  function normExpense(e) {
    e = e || {};
    return {
      id: String(e.id || ''),
      date: /^\d{4}-\d{2}-\d{2}$/.test(e.date) ? e.date : todayStr(),
      type: e.type === 'income' ? 'income' : 'expense',
      cat: CATS.indexOf(e.cat) >= 0 ? e.cat : '其他',
      amount: money(e.amount),
      note: String(e.note || '').trim().slice(0, 50),
      ts: +e.ts || 0
    };
  }
  function normFavor(f) {
    f = f || {};
    return {
      id: String(f.id || ''),
      date: /^\d{4}-\d{2}-\d{2}$/.test(f.date) ? f.date : todayStr(),
      person: String(f.person || '').trim().slice(0, 20) || '未记名',
      event: EVENTS.indexOf(f.event) >= 0 ? f.event : '其他',
      dir: f.dir === 'in' ? 'in' : 'out',
      amount: money(f.amount),
      note: String(f.note || '').trim().slice(0, 50),
      ts: +f.ts || 0
    };
  }

  /* ---------- 主体 ---------- */
  var store = {
    salary: [],
    expense: [],
    favor: [],
    metaSalary: emptyMeta(),
    metaExpense: emptyMeta(),
    metaFavor: emptyMeta(),
    onChange: null,
    onQuota: null,
    CATS: CATS,
    EVENTS: EVENTS,
    GROSS_TPL: GROSS_TPL,
    DEDUCT_TPL: DEDUCT_TPL,
    todayStr: todayStr,
    thisMonth: thisMonth,
    genVer: genVer,
    newId: newId
  };
  window.FF.store = store;

  function persistSalary() {
    saveJSON(KEY_SALARY, store.salary);
    saveJSON(KEY_META_SALARY, store.metaSalary);
  }
  function persistExpense() {
    saveJSON(KEY_EXPENSE, store.expense);
    saveJSON(KEY_META_EXPENSE, store.metaExpense);
  }
  function persistFavor() {
    saveJSON(KEY_FAVOR, store.favor);
    saveJSON(KEY_META_FAVOR, store.metaFavor);
  }

  // 远端数据落地（seq 分区协议 write）
  store.adoptSalary = function (data, ts, ver) {
    store.salary = (Array.isArray(data) ? data : []).map(normSalary).filter(function (r) { return r.id; });
    store.metaSalary = { ver: ver || genVer(), ts: ts || 0, dirty: false };
    persistSalary();
    if (store.onChange) store.onChange();
  };
  store.adoptExpense = function (data, ts, ver) {
    store.expense = (Array.isArray(data) ? data : []).map(normExpense).filter(function (r) { return r.id; });
    store.metaExpense = { ver: ver || genVer(), ts: ts || 0, dirty: false };
    persistExpense();
    if (store.onChange) store.onChange();
  };
  store.adoptFavor = function (data, ts, ver) {
    store.favor = (Array.isArray(data) ? data : []).map(normFavor).filter(function (r) { return r.id; });
    store.metaFavor = { ver: ver || genVer(), ts: ts || 0, dirty: false };
    persistFavor();
    if (store.onChange) store.onChange();
  };

  store.load = function () {
    var rawS = loadJSON(KEY_SALARY, []);
    store.salary = (Array.isArray(rawS) ? rawS : []).map(normSalary).filter(function (r) { return r.id; });
    var mS = loadJSON(KEY_META_SALARY, null);
    store.metaSalary = (mS && typeof mS.ts === 'number') ? mS : emptyMeta();
    if (store.metaSalary.dirty === undefined) store.metaSalary.dirty = false;
    var rawE = loadJSON(KEY_EXPENSE, []);
    store.expense = (Array.isArray(rawE) ? rawE : []).map(normExpense).filter(function (r) { return r.id; });
    var mE = loadJSON(KEY_META_EXPENSE, null);
    store.metaExpense = (mE && typeof mE.ts === 'number') ? mE : emptyMeta();
    if (store.metaExpense.dirty === undefined) store.metaExpense.dirty = false;
    var rawF = loadJSON(KEY_FAVOR, []);
    store.favor = (Array.isArray(rawF) ? rawF : []).map(normFavor).filter(function (r) { return r.id; });
    var mF = loadJSON(KEY_META_FAVOR, null);
    store.metaFavor = (mF && typeof mF.ts === 'number') ? mF : emptyMeta();
    if (store.metaFavor.dirty === undefined) store.metaFavor.dirty = false;
    // 存量数据补版本号：只生成本地版本号；有存量时标脏等待上传
    if (!store.metaSalary.ver) {
      store.metaSalary = { ver: genVer(), ts: Date.now(), dirty: store.salary.length > 0 };
      saveJSON(KEY_META_SALARY, store.metaSalary);
    }
    if (!store.metaExpense.ver) {
      store.metaExpense = { ver: genVer(), ts: Date.now(), dirty: store.expense.length > 0 };
      saveJSON(KEY_META_EXPENSE, store.metaExpense);
    }
    if (!store.metaFavor.ver) {
      store.metaFavor = { ver: genVer(), ts: Date.now(), dirty: store.favor.length > 0 };
      saveJSON(KEY_META_FAVOR, store.metaFavor);
    }
  };

  // 数据版本刷新 + 标脏（所有写操作都经此持久化并触发防抖推送）
  function bump(which) {
    var meta = { ver: genVer(), ts: Date.now(), dirty: true };
    if (which === 'salary') { store.metaSalary = meta; persistSalary(); }
    else if (which === 'expense') { store.metaExpense = meta; persistExpense(); }
    else { store.metaFavor = meta; persistFavor(); }
    if (window.XJSync) {
      window.XJSync.markDirty(which === 'salary' ? SEC_SALARY : which === 'expense' ? SEC_EXPENSE : SEC_FAVOR);
    }
    if (store.onChange) store.onChange(); // 本地写操作即时刷新 UI
  }

  /* ---------- 冲突合并 ---------- */
  // 通用按 id 并集（本地优先，远端新增追加末尾）
  function mergeArr(local, remote, normFn) {
    var L = (Array.isArray(local) ? local : []).map(normFn).filter(function (r) { return r.id; });
    var R = (Array.isArray(remote) ? remote : []).map(normFn).filter(function (r) { return r.id; });
    if (window.XJSync) return window.XJSync.unionById(L, R);
    var seen = {}, out = L.slice();
    L.forEach(function (x) { seen[x.id] = 1; });
    R.forEach(function (x) { if (!seen[x.id]) { out.push(x); seen[x.id] = 1; } });
    return out;
  }
  function mergeSalary(remote) { return mergeArr(store.salary, remote, normSalary); }
  function mergeExpense(remote) { return mergeArr(store.expense, remote, normExpense); }
  function mergeFavor(remote) { return mergeArr(store.favor, remote, normFavor); }

  /* ---------- 工资 CRUD ---------- */
  store.salaryAdd = function (data) {
    var r = normSalary({
      id: newId(), job: data.job, month: data.month, actual: data.actual,
      gross: data.gross, deduct: data.deduct, note: data.note, ts: Date.now()
    });
    store.salary.push(r);
    bump('salary');
    return r.id;
  };
  store.salaryUpdate = function (id, patch) {
    var cur = store.salaryGet(id);
    if (!cur) return;
    var n = normSalary({
      id: cur.id,
      job: patch.job !== undefined ? patch.job : cur.job,
      month: patch.month !== undefined ? patch.month : cur.month,
      actual: patch.actual !== undefined ? patch.actual : cur.actual,
      gross: patch.gross !== undefined ? patch.gross : cur.gross,
      deduct: patch.deduct !== undefined ? patch.deduct : cur.deduct,
      note: patch.note !== undefined ? patch.note : cur.note,
      ts: cur.ts
    });
    for (var i = 0; i < store.salary.length; i++) {
      if (store.salary[i].id === id) { store.salary[i] = n; break; }
    }
    bump('salary');
  };
  store.salaryRemove = function (id) {
    store.salary = store.salary.filter(function (r) { return r.id !== id; });
    bump('salary');
  };
  store.salaryGet = function (id) {
    for (var i = 0; i < store.salary.length; i++) if (store.salary[i].id === id) return store.salary[i];
    return null;
  };

  /* ---------- 记账 CRUD ---------- */
  store.expenseGet = function (id) {
    for (var i = 0; i < store.expense.length; i++) if (store.expense[i].id === id) return store.expense[i];
    return null;
  };
  store.expenseAdd = function (data) {
    var r = normExpense({
      id: newId(), date: data.date, type: data.type, cat: data.cat,
      amount: data.amount, note: data.note, ts: Date.now()
    });
    store.expense.push(r);
    bump('expense');
    return r.id;
  };
  store.expenseUpdate = function (id, patch) {
    var cur = store.expenseGet(id);
    if (!cur) return;
    var n = normExpense({
      id: cur.id,
      date: patch.date !== undefined ? patch.date : cur.date,
      type: patch.type !== undefined ? patch.type : cur.type,
      cat: patch.cat !== undefined ? patch.cat : cur.cat,
      amount: patch.amount !== undefined ? patch.amount : cur.amount,
      note: patch.note !== undefined ? patch.note : cur.note,
      ts: cur.ts
    });
    for (var i = 0; i < store.expense.length; i++) {
      if (store.expense[i].id === id) { store.expense[i] = n; break; }
    }
    bump('expense');
  };
  store.expenseRemove = function (id) {
    store.expense = store.expense.filter(function (r) { return r.id !== id; });
    bump('expense');
  };

  /* ---------- 人情 CRUD ---------- */
  store.favorGet = function (id) {
    for (var i = 0; i < store.favor.length; i++) if (store.favor[i].id === id) return store.favor[i];
    return null;
  };
  store.favorAdd = function (data) {
    var r = normFavor({
      id: newId(), date: data.date, person: data.person, event: data.event,
      dir: data.dir, amount: data.amount, note: data.note, ts: Date.now()
    });
    store.favor.push(r);
    bump('favor');
    return r.id;
  };
  store.favorUpdate = function (id, patch) {
    var cur = store.favorGet(id);
    if (!cur) return;
    var n = normFavor({
      id: cur.id,
      date: patch.date !== undefined ? patch.date : cur.date,
      person: patch.person !== undefined ? patch.person : cur.person,
      event: patch.event !== undefined ? patch.event : cur.event,
      dir: patch.dir !== undefined ? patch.dir : cur.dir,
      amount: patch.amount !== undefined ? patch.amount : cur.amount,
      note: patch.note !== undefined ? patch.note : cur.note,
      ts: cur.ts
    });
    for (var i = 0; i < store.favor.length; i++) {
      if (store.favor[i].id === id) { store.favor[i] = n; break; }
    }
    bump('favor');
  };
  store.favorRemove = function (id) {
    store.favor = store.favor.filter(function (r) { return r.id !== id; });
    bump('favor');
  };

  /* ---------- 备份 ---------- */
  store.exportJSON = function () {
    return {
      app: 'mini-family',
      module: 'family-finance',
      version: window.FF.version,
      exportedAt: new Date().toISOString(),
      salary: store.salary,
      expense: store.expense,
      favor: store.favor
    };
  };
  // 导入按 id 并集合并（同 id 本地优先），不覆盖现有数据
  store.importJSON = function (obj) {
    if (!obj || typeof obj !== 'object') return false;
    var touched = false;
    if (Array.isArray(obj.salary)) {
      store.salary = mergeSalary(obj.salary);
      bump('salary');
      touched = true;
    }
    if (Array.isArray(obj.expense)) {
      store.expense = mergeExpense(obj.expense);
      bump('expense');
      touched = true;
    }
    if (Array.isArray(obj.favor)) {
      store.favor = mergeFavor(obj.favor);
      bump('favor');
      touched = true;
    }
    return touched;
  };
  store.clearAll = function () {
    store.salary = [];
    store.expense = [];
    store.favor = [];
    bump('salary');
    bump('expense');
    bump('favor');
  };

  /* ---------- 同步接入 ---------- */
  if (window.XJSync) {
    window.XJSync.register(SEC_SALARY, {
      read: function () { return { ver: store.metaSalary.ver, ts: store.metaSalary.ts, data: store.salary }; },
      write: function (data, ts, ver) { store.adoptSalary(data, ts, ver); },
      isDirty: function () { return store.metaSalary.dirty === true; },
      setDirty: function (v) {
        store.metaSalary.dirty = !!v;
        saveJSON(KEY_META_SALARY, store.metaSalary);
      },
      isEmpty: function (d) { return !Array.isArray(d) || d.length === 0; },
      merge: function (remote) { return mergeSalary(remote); }
    });
    window.XJSync.register(SEC_EXPENSE, {
      read: function () { return { ver: store.metaExpense.ver, ts: store.metaExpense.ts, data: store.expense }; },
      write: function (data, ts, ver) { store.adoptExpense(data, ts, ver); },
      isDirty: function () { return store.metaExpense.dirty === true; },
      setDirty: function (v) {
        store.metaExpense.dirty = !!v;
        saveJSON(KEY_META_EXPENSE, store.metaExpense);
      },
      isEmpty: function (d) { return !Array.isArray(d) || d.length === 0; },
      merge: function (remote) { return mergeExpense(remote); }
    });
    window.XJSync.register(SEC_FAVOR, {
      read: function () { return { ver: store.metaFavor.ver, ts: store.metaFavor.ts, data: store.favor }; },
      write: function (data, ts, ver) { store.adoptFavor(data, ts, ver); },
      isDirty: function () { return store.metaFavor.dirty === true; },
      setDirty: function (v) {
        store.metaFavor.dirty = !!v;
        saveJSON(KEY_META_FAVOR, store.metaFavor);
      },
      isEmpty: function (d) { return !Array.isArray(d) || d.length === 0; },
      merge: function (remote) { return mergeFavor(remote); }
    });
  }

  store.load();
})();
