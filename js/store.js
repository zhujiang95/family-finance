/* ===== 家庭收支 family-finance · 数据存储层 =====
 * localStorage 即时写兜底；宿主模式（window.XJ 存在，../../js/sync.js 提供 XJSync）
 * 按 seq 分区协议同步四分区：finance.salary（工资条）/ finance.expense（记账）/
 *   finance.favor（人情来往）/ finance.utility（水电燃账单 + 阶梯价配置）。
 * 独立运行（直接打开模块页）为纯 localStorage，无服务器配置。
 * 数据模型：
 *   salary  = { id, job(工作名≤20), month('YYYY-MM'), actual(实发数字),
 *               gross:[{ name, amount }], deduct:[{ name, amount }], note, ts }
 *   expense = { id, date('YYYY-MM-DD'), type:'expense'|'income', cat(枚举), amount, note(≤50),
 *               refId(来源标记，水电燃镜像='ffu:'+账单id，其余为''), ts }
 *   favor   = { id, date('YYYY-MM-DD'), person(≤20), event(枚举), dir:'out'|'in', amount, note(≤50), ts }
 *   utility = { id, kind:'water'|'elec'|'gas', ym('YYYY-MM'), amount(实缴), usage(用量|null),
 *               payDate('YYYY-MM-DD'|''), note(≤80), deviceId, ts, del, delTs }
 *   utility 中 id 以 'cfg:' 开头的是阶梯价配置：{ id:'cfg:kind', cfg:1, kind, base(基础额度),
 *               tiers:[{ up(用量上限|null=无限), price }] }（水/电/燃各一条，随分区同步）。
 *   账单缴费后自动镜像一条支出到 finance.expense（refId 关联，改/删同步，不重复记账）。
 * 多端合并：各分区按 id 并集（本地条目优先，远端新增追加末尾）；utility 追加删除态胜出。
 * 备份导出：AndroidBridge.saveBackup(json, fileName)
 */
window.FF = window.FF || {};
window.FF.version = '1.4.2';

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
  var SEC_UTILITY = 'finance.utility';
  var KEY_UTILITY = 'ff_utility_v1';
  var KEY_META_UTILITY = 'ff_meta_utility_v1';

  var CATS = ['餐饮', '交通', '购物', '居住', '医疗', '教育', '娱乐', '人情', '其他'];
  var EVENTS = ['婚礼', '生日', '满月', '乔迁', '探望', '丧事', '其他'];
  // 工资条模板（应发项 / 扣款项），新增记录时预置
  var GROSS_TPL = ['应发工资', '岗位工资', '月度绩效', '加班费', '高温补贴', '取暖费', '年终奖', '其他', '医疗报销'];
  var DEDUCT_TPL = ['失业保险', '医疗保险', '住房公积金', '企业年金', '个人所得税', '工会费', '其他'];
  // 水电燃：种类与默认阶梯价（基础额度内一档价 / 超出二档价，UI 可改）
  var UTIL_KINDS = [
    { k: 'water', cn: '水费', unit: '吨', base: 216, price1: 3.5, price2: 4.9 },
    { k: 'elec', cn: '电费', unit: '度', base: 2880, price1: 0.52, price2: 0.78 },
    { k: 'gas', cn: '燃气费', unit: 'm³', base: 360, price1: 3.0, price2: 3.9 }
  ];
  // 水电燃镜像支出所用的记账分类（CATS 中最贴近的一类）
  var MIRROR_CAT = '居住';

  function emptyMeta() { return { ver: '', ts: 0, dirty: false }; }

  function loadJSON(key, fallback) {
    try {
      var raw = localStorage.getItem(key);
      if (raw != null) return JSON.parse(raw);
    } catch (e) { /* 忽略损坏数据 */ }
    return fallback;
  }
  function saveJSON(key, val) {
    // 返回落盘结果（2026-12-31 体检）：配额满时调用方（favorAdd 等）才能如实提示而非假成功
    try { localStorage.setItem(key, JSON.stringify(val)); return true; }
    catch (e) { if (store.onQuota) store.onQuota(); return false; }
  }
  function genVer() {
    var n = new Date();
    function p(x) { x = String(x); return x.length < 2 ? '0' + x : x; }
    return 'v' + n.getFullYear() + p(n.getMonth() + 1) + p(n.getDate()) +
      p(n.getHours()) + p(n.getMinutes()) + p(n.getSeconds()) +
      Math.random().toString(36).slice(2, 6);
  }
  function newId() {
    // 随机段 1e12：多端同毫秒新建时旧 1e4 段碰撞概率偏高，id 撞车会被并集合并吞记录
    return 'f' + Date.now().toString(36) + Math.floor(Math.random() * 1e12).toString(36);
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
      refId: String(e.refId || ''),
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
  // 用量：空/非法 → null（未记用量），否则非负两位小数
  function normUsage(v) {
    if (v === '' || v == null || isNaN(+v)) return null;
    var n = Math.round(+v * 100) / 100;
    return n > 0 ? n : null;
  }
  function utilKindOf(k) {
    for (var i = 0; i < UTIL_KINDS.length; i++) if (UTIL_KINDS[i].k === k) return UTIL_KINDS[i];
    return null;
  }
  function defCfgOf(kind) {
    var x = utilKindOf(kind);
    if (!x) return null;
    return {
      id: 'cfg:' + x.k, cfg: 1, kind: x.k, base: x.base,
      tiers: [{ up: x.base, price: x.price1 }, { up: null, price: x.price2 }]
    };
  }
  function normBill(u) {
    u = u || {};
    return {
      id: String(u.id || ''),
      kind: utilKindOf(u.kind) ? u.kind : 'water',
      ym: /^\d{4}-\d{2}$/.test(u.ym) ? u.ym : thisMonth(),
      amount: money(u.amount),
      usage: normUsage(u.usage),
      payDate: /^\d{4}-\d{2}-\d{2}$/.test(u.payDate) ? u.payDate : '',
      note: String(u.note || '').trim().slice(0, 80),
      deviceId: String(u.deviceId || ''),
      ts: +u.ts || 0,
      del: u.del ? 1 : 0,
      delTs: +u.delTs || 0
    };
  }
  function normCfg(c) {
    c = c || {};
    var kind = utilKindOf(c.kind) ? c.kind : 'water';
    var tiers = (Array.isArray(c.tiers) ? c.tiers : []).map(function (t) {
      t = t || {};
      return {
        up: (t.up === '' || t.up == null || isNaN(+t.up)) ? null : Math.max(0, Math.round(+t.up * 100) / 100),
        price: Math.max(0, Math.round(+(t.price || 0) * 10000) / 10000)
      };
    }).filter(function (t, i, arr) {
      // 只保留最后一个"无限档"，其余空上限视为无意义丢弃
      if (t.up === null) return i === arr.length - 1;
      return true;
    });
    if (!tiers.length) tiers = defCfgOf(kind).tiers.map(function (t) { return { up: t.up, price: t.price }; });
    return {
      id: String(c.id || 'cfg:' + kind),
      cfg: 1,
      kind: kind,
      base: Math.max(0, Math.round(+(c.base || 0) * 100) / 100),
      tiers: tiers,
      ts: +c.ts || 0
    };
  }
  function isCfgRec(r) { return !!r && (r.cfg === 1 || /^cfg:/.test(String(r.id || ''))); }
  function normUtility(r) { return isCfgRec(r) ? normCfg(r) : normBill(r); }

  /* ---------- 主体 ---------- */
  var store = {
    salary: [],
    expense: [],
    favor: [],
    utility: [],
    metaSalary: emptyMeta(),
    metaExpense: emptyMeta(),
    metaFavor: emptyMeta(),
    metaUtility: emptyMeta(),
    onChange: null,
    onQuota: null,
    CATS: CATS,
    EVENTS: EVENTS,
    GROSS_TPL: GROSS_TPL,
    DEDUCT_TPL: DEDUCT_TPL,
    UTIL_KINDS: UTIL_KINDS,
    todayStr: todayStr,
    thisMonth: thisMonth,
    genVer: genVer,
    newId: newId
  };
  window.FF.store = store;

  function persistSalary() {
    return saveJSON(KEY_SALARY, store.salary) && saveJSON(KEY_META_SALARY, store.metaSalary);
  }
  function persistExpense() {
    return saveJSON(KEY_EXPENSE, store.expense) && saveJSON(KEY_META_EXPENSE, store.metaExpense);
  }
  function persistFavor() {
    return saveJSON(KEY_FAVOR, store.favor) && saveJSON(KEY_META_FAVOR, store.metaFavor);
  }
  function persistUtility() {
    return saveJSON(KEY_UTILITY, store.utility) && saveJSON(KEY_META_UTILITY, store.metaUtility);
  }

  // 确保 water/elec/gas 三条阶梯价配置存在（缺失时用默认值补齐，静默写入）
  function ensureCfg() {
    var added = false;
    UTIL_KINDS.forEach(function (x) {
      var id = 'cfg:' + x.k, has = false;
      for (var i = 0; i < store.utility.length; i++) {
        if (store.utility[i].id === id) { has = true; break; }
      }
      if (!has) {
        var d = defCfgOf(x.k);
        d.ts = Date.now();
        store.utility.push(normCfg(d));
        added = true;
      }
    });
    return added;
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
  store.adoptUtility = function (data, ts, ver) {
    store.utility = (Array.isArray(data) ? data : []).map(normUtility).filter(function (r) { return r.id; });
    ensureCfg(); // 远端旧数据（无 utility 分区 / 无 cfg）落地后补默认配置
    store.metaUtility = { ver: ver || genVer(), ts: ts || 0, dirty: false };
    persistUtility();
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
    var rawU = loadJSON(KEY_UTILITY, []);
    store.utility = (Array.isArray(rawU) ? rawU : []).map(normUtility).filter(function (r) { return r.id; });
    var cfgAdded = ensureCfg(); // 首次加载写入默认阶梯价
    var mU = loadJSON(KEY_META_UTILITY, null);
    store.metaUtility = (mU && typeof mU.ts === 'number') ? mU : emptyMeta();
    if (store.metaUtility.dirty === undefined) store.metaUtility.dirty = false;
    if (cfgAdded) persistUtility();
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
    if (!store.metaUtility.ver) {
      store.metaUtility = { ver: genVer(), ts: Date.now(), dirty: store.utility.length > 0 };
      saveJSON(KEY_META_UTILITY, store.metaUtility);
    }
  };

  // 数据版本刷新 + 标脏（所有写操作都经此持久化并触发防抖推送）
  function bump(which) {
    var meta = { ver: genVer(), ts: Date.now(), dirty: true };
    var ok = true;
    if (which === 'salary') { store.metaSalary = meta; ok = persistSalary(); }
    else if (which === 'expense') { store.metaExpense = meta; ok = persistExpense(); }
    else if (which === 'utility') { store.metaUtility = meta; ok = persistUtility(); }
    else { store.metaFavor = meta; ok = persistFavor(); }
    if (window.XJSync) {
      var sec = which === 'salary' ? SEC_SALARY : which === 'expense' ? SEC_EXPENSE :
        which === 'utility' ? SEC_UTILITY : SEC_FAVOR;
      window.XJSync.markDirty(sec);
    }
    if (store.onChange) store.onChange(); // 本地写操作即时刷新 UI
    return ok; // 落盘结果：favorAdd 据此如实返回，写失败不假成功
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
  // utility：unionById 合并后追加"删除态胜出"处理（同 id 一方已逻辑删除则保留删除侧，防旧端复活）
  function mergeUtility(remote) {
    var out = mergeArr(store.utility, remote, normUtility);
    var idx = {};
    out.forEach(function (x, i) { idx[x.id] = i; });
    (Array.isArray(remote) ? remote : []).map(normUtility).forEach(function (r) {
      if (!r.id) return;
      var i = idx[r.id];
      if (i === undefined) return;
      var l = out[i];
      if ((l.del ? 1 : 0) !== (r.del ? 1 : 0)) {
        // 删除态不是无条件胜出：删除时间晚于对方最后编辑（delTs >= ts）才保留删除侧，
        // 否则「B 删除、A 之后编辑同一条」会静默吞掉 A 的编辑（同 recipe unionDelWin 口径）
        if (l.del) { if ((l.delTs || 0) >= (r.ts || 0)) out[i] = l; }
        else { if ((r.delTs || 0) >= (l.ts || 0)) out[i] = r; }
      }
    });
    return out;
  }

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
    if (!bump('favor')) {
      store.favor.pop(); // 写盘失败回滚内存并如实报失败（原实现恒返回 id，UI 假提示成功）
      return null;
    }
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

  /* ---------- 水电燃：镜像到记账（事件驱动，不做全量对账） ---------- */
  // 账单增/改/删时同步 finance.expense 中 refId='ffu:'+账单id 的条目，保证不重复记账
  function mirrorToExpense(bill) {
    var refId = 'ffu:' + bill.id;
    var found = -1;
    for (var i = 0; i < store.expense.length; i++) {
      if (store.expense[i].refId === refId) { found = i; break; }
    }
    // 删除账单 → 镜像支出条目一并移除
    if (bill.del) {
      if (found >= 0) { store.expense.splice(found, 1); bump('expense'); }
      return;
    }
    if (found < 0 && !(bill.amount > 0)) return; // 无既有镜像且金额无效时不必镜像
    var n = normExpense({
      id: found >= 0 ? store.expense[found].id : ('fue-' + bill.id),
      date: bill.payDate || bill.ym + '-28',
      type: 'expense',
      cat: MIRROR_CAT,
      amount: bill.amount,
      note: '水电燃·' + (utilKindOf(bill.kind) || { cn: bill.kind }).cn,
      refId: refId,
      ts: found >= 0 ? store.expense[found].ts : Date.now()
    });
    if (found >= 0) store.expense[found] = n; // 原位更新（id 稳定，不新增条目）
    else store.expense.push(n);
    bump('expense');
  }

  /* ---------- 水电燃 CRUD / 阶梯价 / 统计 ---------- */
  // 账单列表（不含配置，不含已删），按月份倒序
  store.utilBills = function (kind) {
    var out = store.utility.filter(function (u) {
      return !isCfgRec(u) && !u.del && (kind ? u.kind === kind : true);
    });
    out.sort(function (a, b) { return a.ym === b.ym ? b.ts - a.ts : (a.ym < b.ym ? 1 : -1); });
    return out;
  };
  store.utilBillGet = function (id) {
    for (var i = 0; i < store.utility.length; i++) {
      var u = store.utility[i];
      if (u.id === id && !isCfgRec(u)) return u;
    }
    return null;
  };
  store.utilCfg = function (kind) {
    var d = defCfgOf(kind) || defCfgOf('water');
    var fallback = { base: d.base, tiers: d.tiers.map(function (t) { return { up: t.up, price: t.price }; }) };
    for (var i = 0; i < store.utility.length; i++) {
      var c = store.utility[i];
      if (isCfgRec(c) && c.kind === kind) {
        return { base: c.base, tiers: c.tiers.map(function (t) { return { up: t.up, price: t.price }; }) };
      }
    }
    return fallback;
  };
  store.utilCfgSave = function (kind, tiers, base) {
    if (!defCfgOf(kind)) return;
    var n = normCfg({ id: 'cfg:' + kind, cfg: 1, kind: kind, base: base, tiers: tiers, ts: Date.now() });
    var found = false;
    for (var i = 0; i < store.utility.length; i++) {
      if (isCfgRec(store.utility[i]) && store.utility[i].kind === kind) {
        store.utility[i] = n;
        found = true;
        break;
      }
    }
    if (!found) store.utility.push(n);
    bump('utility');
  };
  store.billAdd = function (data) {
    var r = normBill({
      id: newId(), kind: data.kind, ym: data.ym, amount: data.amount, usage: data.usage,
      payDate: data.payDate, note: data.note, deviceId: data.deviceId, ts: Date.now()
    });
    store.utility.push(r);
    bump('utility');
    mirrorToExpense(r);
    return r.id;
  };
  store.billUpdate = function (id, patch) {
    var cur = store.utilBillGet(id);
    if (!cur || cur.del) return;
    var n = normBill({
      id: cur.id,
      kind: patch.kind !== undefined ? patch.kind : cur.kind,
      ym: patch.ym !== undefined ? patch.ym : cur.ym,
      amount: patch.amount !== undefined ? patch.amount : cur.amount,
      usage: patch.usage !== undefined ? patch.usage : cur.usage,
      payDate: patch.payDate !== undefined ? patch.payDate : cur.payDate,
      note: patch.note !== undefined ? patch.note : cur.note,
      deviceId: cur.deviceId,
      // 编辑刷新 ts：合并按 ts 判新旧 + 删除态按 delTs>=ts 仲裁，不刷新会被旧删除/旧版本吞掉
      ts: Date.now(), del: cur.del, delTs: cur.delTs
    });
    for (var i = 0; i < store.utility.length; i++) {
      if (store.utility[i].id === id && !isCfgRec(store.utility[i])) { store.utility[i] = n; break; }
    }
    bump('utility');
    mirrorToExpense(n);
  };
  // 逻辑删除（del/delTs 墓碑），合并时删除态胜出
  store.billRemove = function (id) {
    var cur = store.utilBillGet(id);
    if (!cur || cur.del) return;
    cur.del = 1;
    cur.delTs = Date.now();
    bump('utility');
    mirrorToExpense(cur);
  };
  // 年度统计：12 个月金额/用量 + 同比（vs 去年同月）+ 环比（vs 上月）+ 年均价（Σ费用÷Σ用量）
  store.utilStats = function (kind, year) {
    year = String(year);
    var all = {};
    store.utility.forEach(function (u) {
      if (isCfgRec(u) || u.del || u.kind !== kind) return;
      var o = all[u.ym] = all[u.ym] || { a: 0, u: 0 };
      o.a += u.amount;
      if (u.usage > 0) o.u += u.usage;
    });
    function cell(y, m) { return all[y + '-' + pad2(m)] || null; }
    var months = [];
    for (var m = 1; m <= 12; m++) {
      var c = cell(year, m);
      var amount = c ? Math.round(c.a * 100) / 100 : 0;
      var usage = c ? Math.round(c.u * 100) / 100 : 0;
      var p = cell(+year - 1, m);
      var pm = m === 1 ? cell(+year - 1, 12) : cell(year, m - 1);
      months.push({
        ym: year + '-' + pad2(m),
        amount: amount,
        usage: usage,
        yoyPct: (p && p.a > 0) ? Math.round((amount - p.a) / p.a * 1000) / 10 : null,
        momPct: (pm && pm.a > 0) ? Math.round((amount - pm.a) / pm.a * 1000) / 10 : null
      });
    }
    var ta = 0, tu = 0;
    months.forEach(function (x) { ta += x.amount; if (x.usage > 0) tu += x.usage; });
    return {
      months: months,
      totalAmount: Math.round(ta * 100) / 100,
      totalUsage: Math.round(tu * 100) / 100,
      avgPrice: tu > 0 ? Math.round(ta / tu * 10000) / 10000 : null
    };
  };
  // 配置是否与出厂默认一致（isEmpty 判定用）
  function cfgIsDefault(c) {
    var d = defCfgOf(c.kind);
    if (!d) return false;
    if (Math.abs(c.base - d.base) > 0.001) return false;
    if (c.tiers.length !== d.tiers.length) return false;
    for (var i = 0; i < d.tiers.length; i++) {
      var a = c.tiers[i], b = d.tiers[i];
      if ((a.up === null) !== (b.up === null)) return false;
      if (a.up !== null && Math.abs(a.up - b.up) > 0.001) return false;
      if (Math.abs(a.price - b.price) > 0.0001) return false;
    }
    return true;
  }
  // utility 分区是否为空：无有效账单（已删账单不算）且三条配置均为默认值
  function utilIsEmpty(d) {
    var arr = Array.isArray(d) ? d : [];
    for (var i = 0; i < arr.length; i++) {
      var r = arr[i];
      if (!r || !r.id) continue;
      if (isCfgRec(r)) {
        if (!cfgIsDefault(normCfg(r))) return false;
      } else if (!normBill(r).del) {
        return false;
      }
    }
    return true;
  }

  /* ---------- 备份 ---------- */
  store.exportJSON = function () {
    return {
      app: 'mini-family',
      module: 'family-finance',
      version: window.FF.version,
      exportedAt: new Date().toISOString(),
      salary: store.salary,
      expense: store.expense,
      favor: store.favor,
      utility: store.utility
    };
  };
  // 导入按 id 并集合并（同 id 本地优先），不覆盖现有数据；旧备份无 utility 键时跳过该分区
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
    if (Array.isArray(obj.utility)) {
      store.utility = mergeUtility(obj.utility);
      ensureCfg();
      bump('utility');
      touched = true;
    }
    return touched;
  };
  store.clearAll = function () {
    store.salary = [];
    store.expense = [];
    store.favor = [];
    store.utility = [];
    ensureCfg(); // 配置恢复出厂默认
    bump('salary');
    bump('expense');
    bump('favor');
    bump('utility');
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
    window.XJSync.register(SEC_UTILITY, {
      read: function () { return { ver: store.metaUtility.ver, ts: store.metaUtility.ts, data: store.utility }; },
      write: function (data, ts, ver) { store.adoptUtility(data, ts, ver); },
      isDirty: function () { return store.metaUtility.dirty === true; },
      setDirty: function (v) {
        store.metaUtility.dirty = !!v;
        saveJSON(KEY_META_UTILITY, store.metaUtility);
      },
      isEmpty: function (d) { return utilIsEmpty(d); },
      merge: function (remote) { return mergeUtility(remote); }
    });
  }

  store.load();
})();
