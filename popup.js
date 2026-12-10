const $ = function (id) { return document.getElementById(id); };
let state = null;
let pinned = null;   // 点击固定展示的那一行 key

function send(msg) {
  return new Promise(function (resolve, reject) {
    chrome.runtime.sendMessage(msg, function (res) {
      const err = chrome.runtime.lastError;
      if (err) return reject(new Error(err.message));
      if (!res) return reject(new Error("后台无响应"));
      if (res.ok === false) return reject(new Error(res.error || "未知错误"));
      resolve(res);
    });
  });
}

function rowCount(list, target) {
  return list.filter(function (h) {
    if (!h.name || h.enabled === false) return false;
    return target === "response" ? h.target === "response" : h.target !== "response";
  }).length;
}

function paint() {
  const cfg = state.config;
  const prof = cfg.profiles[cfg.activeProfile];
  const st = state.status || {};

  const sel = $("profile");
  const prev = sel.value;
  sel.innerHTML = "";
  Object.keys(cfg.profiles).forEach(function (id) {
    const opt = document.createElement("option");
    opt.value = id;
    opt.textContent = cfg.profiles[id].name;
    if (id === cfg.activeProfile) opt.selected = true;
    sel.appendChild(opt);
  });
  if (prev && cfg.profiles[prev] && prev !== cfg.activeProfile) sel.value = cfg.activeProfile;

  const on = !!prof.enabled;
  $("state").textContent = on ? "已启用" : "已停用";
  $("state").className = on ? "on" : "off";
  $("toggle").textContent = on ? "停用" : "启用";

  // 只统计生效中的行；失效行单独显示条数
  const count = function (target) {
    if (!on) return "0 条";
    return rowCount(prof.headers || [], target) + " 条";
  };
  const autoCount = on ? deriveAutoHeaders(prof).length : 0;
  $("req").textContent = on
    ? (rowCount(prof.headers || [], "request") + autoCount) + " 条"
    : "0 条";
  $("resp").textContent = count("response");

  // 资源代理：受独立开关控制，只影响 URL 替换
  const redirectAll = prof.redirects || [];
  const rOn = prof.redirectEnabled !== false;
  const redirectOn = on && rOn ? redirectAll.filter(function (r) { return isRedirectActive(r); }).length : 0;
  const redirectOff = redirectAll.filter(function (r) { return !isRedirectActive(r) || r.enabled === false; }).length;
  if (!on) {
    $("redirect").textContent = "0 条";
    $("redirect").className = "";
  } else if (!rOn) {
    $("redirect").textContent = "已关闭";
    $("redirect").className = "off";
  } else {
    $("redirect").textContent = redirectOn + " 条" + (redirectOff ? "（失效 " + redirectOff + "）" : "");
    $("redirect").className = redirectOn ? "on" : "";
  }
  // 方案停用时，资源代理开关一律灰显且禁用，避免误操作
  const rt = $("redirectToggle");
  rt.textContent = rOn ? "开" : "关";
  if (!on) {
    rt.className = "sw" + (rOn ? " on" : "") + " disabled";
    rt.disabled = true;
    rt.title = "方案已停用，资源代理开关不可操作";
  } else {
    rt.className = "sw" + (rOn ? " on" : "");
    rt.disabled = false;
    rt.title = rOn ? "资源代理：已开启（点击关闭，仅影响 URL 替换）" : "资源代理：已关闭（点击开启，仅影响 URL 替换）";
  }

  const offHeaders = (prof.headers || []).filter(function (h) { return h.name && h.enabled === false; }).length;
  const offCount = offHeaders + redirectAll.filter(function (r) { return r.enabled === false; }).length;
  $("off").textContent = offCount + " 条";
  $("off").className = offCount ? "off" : "";

  const p = prof.proxy || {};
  $("proxy").textContent = (on && p.mode !== "none" && p.host)
    ? (p.scheme || "http") + "://" + p.host + ":" + (p.port || "")
    : "直连";

  $("err").textContent = st.ok === false ? "应用失败：" + st.error : "";

  if (pinned) showTip(pinned);   // 固定展示时内容跟着刷新
}

// ---------- 悬停明细 ----------
const OP_LABEL = { set: "覆盖", append: "追加", remove: "删除" };

function tipLine(box, text, cls) {
  const d = document.createElement("div");
  d.className = "tline" + (cls ? " " + cls : "");
  d.textContent = text;
  box.appendChild(d);
}

function showTip(key) {
  const tip = $("tip");
  if (!state) return;
  const cfg = state.config;
  const prof = cfg.profiles[cfg.activeProfile];
  const st = state.status || {};
  const on = !!prof.enabled;
  const headers = prof.headers || [];
  const redirects = prof.redirects || [];
  tip.innerHTML = "";

  const title = function (t) {
    const d = document.createElement("div");
    d.className = "ttl";
    d.textContent = t;
    tip.appendChild(d);
  };
  const headerLine = function (h) {
    const where = h.target === "response" ? "响应" : "请求";
    const val = h.operation === "remove" ? "(删除)" : (h.value === "" ? "(空值)" : h.value);
    return where + " · " + h.name + " = " + val + " · " + (OP_LABEL[h.operation] || h.operation) +
      (h.description ? " · " + h.description : "");
  };

  if (key === "profile") {
    title("方案列表");
    Object.keys(cfg.profiles).forEach(function (id) {
      tipLine(tip, (id === cfg.activeProfile ? "● " : "○ ") + cfg.profiles[id].name, id === cfg.activeProfile ? "good" : "");
    });
    tipLine(tip, "共 " + Object.keys(cfg.profiles).length + " 个方案", "dim");
  } else if (key === "state") {
    title("当前状态");
    tipLine(tip, "方案：" + prof.name);
    tipLine(tip, "开关：" + (on ? "已启用" : "已停用"), on ? "good" : "bad");
    tipLine(tip, "URL 过滤：" + (prof.urlFilter || "|http"), "dim");
    if (st.updatedAt) tipLine(tip, "上次应用：" + new Date(st.updatedAt).toLocaleString(), "dim");
    if (st.ok === false) tipLine(tip, "应用失败：" + st.error, "bad");
  } else if (key === "req" || key === "resp") {
    const target = key === "resp" ? "response" : "request";
    const list = headers.filter(function (h) {
      return h.name && h.enabled !== false &&
        (target === "response" ? h.target === "response" : h.target !== "response");
    });
    const autos = target === "request" && on ? deriveAutoHeaders(prof) : [];
    title((target === "response" ? "响应头" : "请求头") + "（" + (on ? list.length + autos.length : 0) + " 条生效）");
    if (!on) tipLine(tip, "方案已停用，规则未下发", "bad");
    list.forEach(function (h) { tipLine(tip, headerLine(h), on ? "" : "dim"); });
    autos.forEach(function (h) { tipLine(tip, "请求 · " + h.name + " = " + h.value + " · 自动附加", "good"); });
    if (!list.length && !autos.length) tipLine(tip, "没有配置", "dim");
  } else if (key === "redirect") {
    const rOn = prof.redirectEnabled !== false;
    title("资源代理（" + redirects.length + " 条）");
    tipLine(tip, "开关：" + (rOn ? "已开启" : "已关闭") + "（只控制是否走 URL 替换）", rOn ? "good" : "bad");
    if (!on) tipLine(tip, "方案整体停用中，规则未下发", "bad");
    else if (!rOn) tipLine(tip, "开关关闭，URL 替换规则不会下发；请求头与网络代理不受影响", "dim");
    redirects.forEach(function (r) {
      tipLine(tip, r.from + "  →  " + r.to +
        (r.cors === false ? " · 不补跨域头" : "") + (r.description ? " · " + r.description : ""),
        r.enabled === false || !on || !rOn ? "dim" : "");
    });
    if (!redirects.length) tipLine(tip, "没有配置", "dim");
  } else if (key === "off") {
    title("失效规则");
    let n = 0;
    headers.forEach(function (h) {
      if (h.name && h.enabled === false) { n++; tipLine(tip, headerLine(h), "dim"); }
    });
    redirects.forEach(function (r) {
      if (r.enabled === false) { n++; tipLine(tip, r.from + "  →  " + r.to, "dim"); }
    });
    if (!n) tipLine(tip, "没有失效的规则", "dim");
    if (!on) tipLine(tip, "方案整体停用中，全部规则都不生效", "bad");
  } else if (key === "proxy") {
    const p = prof.proxy || {};
    title("代理设置");
    if (!on || p.mode === "none" || !p.host) {
      tipLine(tip, "不使用代理（直连）", "dim");
    } else {
      tipLine(tip, "模式：固定代理服务器");
      tipLine(tip, "地址：" + (p.scheme || "http") + "://" + p.host + ":" + (p.port || ""));
      tipLine(tip, "绕过：" + (p.bypass || "无"), "dim");
    }
    if (st.proxyActive) tipLine(tip, "已生效：" + (st.proxyAddress || "已启用"), "good");
  }
  tip.classList.add("show");
}

function hideTip(key) {
  if (pinned && pinned === key) return;
  $("tip").classList.remove("show");
}

Array.prototype.forEach.call(document.querySelectorAll("[data-tip]"), function (row) {
  const key = row.dataset.tip;
  row.addEventListener("mouseenter", function () { showTip(key); });
  row.addEventListener("mouseleave", function () { hideTip(key); });
  // 点击固定 / 取消固定，方便在弹窗里细看
  row.addEventListener("click", function (e) {
    if (e.target.tagName === "SELECT" || e.target.tagName === "BUTTON") return;
    pinned = pinned === key ? null : key;
    if (pinned) showTip(key); else $("tip").classList.remove("show");
    Array.prototype.forEach.call(document.querySelectorAll("[data-tip]"), function (r) {
      r.classList.toggle("active", r.dataset.tip === pinned);
    });
  });
});

async function refresh() {
  try {
    const res = await send({ type: "state" });
    state = { config: res.config, status: res.status };
    paint();
  } catch (e) {
    $("err").textContent = "读取失败：" + e.message;
  }
}

$("profile").addEventListener("change", async function (e) {
  try {
    const res = await send({ type: "setProfile", id: e.target.value });
    state.status = res.status;
    await refresh();
  } catch (err) {
    $("err").textContent = "切换失败：" + err.message;
  }
});

$("toggle").addEventListener("click", async function () {
  const cfg = state.config;
  const prof = cfg.profiles[cfg.activeProfile];
  try {
    await send({ type: "setEnabled", enabled: !prof.enabled });
    await refresh();
  } catch (err) {
    $("err").textContent = "操作失败：" + err.message;
  }
});

$("redirectToggle").addEventListener("click", async function (e) {
  e.stopPropagation();
  if (!state) return;
  const cfg = state.config;
  const prof = cfg.profiles[cfg.activeProfile];
  if (!prof.enabled) return;   // 方案停用时不响应
  try {
    await send({ type: "setRedirectEnabled", enabled: prof.redirectEnabled === false });
    await refresh();
  } catch (err) {
    $("err").textContent = "切换资源代理失败：" + err.message;
  }
});

$("open").addEventListener("click", function () { chrome.runtime.openOptionsPage(); });

refresh();
