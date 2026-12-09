importScripts("shared.js");

const HEADER_RULE_ID = 1;      // 请求头/响应头修改规则
const REDIRECT_ID_BASE = 1000; // 1000+ 资源代理重定向规则
const CORS_ID_BASE = 2000;     // 2000+ 跨域响应头规则
const MAX_RULES = 4900;        // 浏览器动态规则上限约 5000，留余量

const ALL_TYPES = ["main_frame", "sub_frame", "stylesheet", "script", "image", "font", "object",
  "xmlhttprequest", "ping", "csp_report", "media", "websocket", "other"];
// websocket 无法被 declarativeNetRequest 重定向
const REDIRECT_TYPES = ALL_TYPES.filter(function (t) { return t !== "websocket"; });

let pendingApply = null;

async function loadConfig() {
  const got = await chrome.storage.local.get("config");
  return normalizeConfig(got.config);
}

function toRuleItems(list) {
  return (list || [])
    .filter(isHeaderActive)
    .map(function (h) {
      const item = { header: h.name.trim(), operation: h.operation || "set" };
      if (item.operation !== "remove") item.value = h.value == null ? "" : String(h.value);
      return item;
    });
}

function splitByTarget(list) {
  return {
    request: (list || []).filter(function (h) { return h.target !== "response"; }),
    response: (list || []).filter(function (h) { return h.target === "response"; })
  };
}

// 跨域需要的响应头：重定向后浏览器按目标地址做 CORS 校验
function corsHeaderItems() {
  return [
    { header: "Access-Control-Allow-Origin", operation: "set", value: "*" },
    { header: "Access-Control-Allow-Methods", operation: "set", value: "GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS" },
    { header: "Access-Control-Allow-Headers", operation: "set", value: "*" },
    { header: "Access-Control-Expose-Headers", operation: "set", value: "*" },
    { header: "Cross-Origin-Resource-Policy", operation: "set", value: "cross-origin" }
  ];
}

// 把多个目标正则合并成少量规则，避免每条代理各占一条 CORS 规则
function chunkRegex(list, limit) {
  const chunks = [];
  let cur = "";
  list.forEach(function (f) {
    const piece = "(?:" + f + ")";
    if (cur && (cur.length + 1 + piece.length) > limit) {
      chunks.push(cur);
      cur = piece;
    } else {
      cur = cur ? cur + "|" + piece : piece;
    }
  });
  if (cur) chunks.push(cur);
  return chunks;
}

function buildResourceRules(prof) {
  // 资源代理有独立开关：方案启用且开关打开才下发
  const redirectOn = !!prof.enabled && prof.redirectEnabled !== false;
  const list = redirectOn ? (prof.redirects || []) : [];
  const rules = [];
  const targets = [];
  let redirectCount = 0;
  let skipped = 0;

  list.forEach(function (r) {
    if (!r || r.enabled === false) { skipped++; return; }
    if (!r.from || !r.to) { skipped++; return; }
    // 非法正则直接跳过，避免整份规则下发失败
    if (regexIssue(r.from)) { skipped++; return; }
    if (!/^https?:\/\//i.test(dnrSubstitution(r.to))) { skipped++; return; }

    rules.push({
      id: REDIRECT_ID_BASE + redirectCount,
      priority: 10,
      action: { type: "redirect", redirect: { regexSubstitution: dnrSubstitution(r.to) } },
      condition: {
        regexFilter: r.from,
        isUrlFilterCaseSensitive: false,
        resourceTypes: REDIRECT_TYPES
      }
    });
    redirectCount++;

    if (r.cors !== false) {
      const filter = redirectTargetFilter(r.to);
      if (filter.length <= MAX_REGEX_LEN) targets.push(filter);
    }
  });

  const chunks = chunkRegex(targets, MAX_REGEX_LEN - 100);
  chunks.forEach(function (filter, i) {
    rules.push({
      id: CORS_ID_BASE + i,
      priority: 9,
      action: { type: "modifyHeaders", responseHeaders: corsHeaderItems() },
      condition: {
        regexFilter: filter,
        isUrlFilterCaseSensitive: false,
        resourceTypes: ALL_TYPES
      }
    });
  });

  return {
    rules: rules,
    redirectCount: redirectCount,
    corsCount: chunks.length,
    skipped: skipped,
    redirectEnabled: redirectOn
  };
}

async function applyHeaderRules(prof) {
  const old = await chrome.declarativeNetRequest.getDynamicRules();
  // 方案停用时整份规则不下发；单行 enabled=false 的行同样跳过
  const active = prof.enabled ? (prof.headers || []) : [];
  const groups = splitByTarget(active);
  const requestHeaders = toRuleItems(groups.request);
  const responseHeaders = toRuleItems(groups.response);
  // 项目环境：Eagleeye-Userdata 只在下发时动态附加，不落配置文件、不显示在规则列表
  const autoHeaders = prof.enabled ? deriveAutoHeaders(prof) : [];
  autoHeaders.forEach(function (a) {
    requestHeaders.push({ header: a.name, operation: a.operation, value: a.value });
  });

  const addRules = [];
  if (requestHeaders.length || responseHeaders.length) {
    const action = { type: "modifyHeaders" };
    if (requestHeaders.length) action.requestHeaders = requestHeaders;
    if (responseHeaders.length) action.responseHeaders = responseHeaders;
    addRules.push({
      id: HEADER_RULE_ID,
      priority: 1,
      action: action,
      condition: { urlFilter: prof.urlFilter || "|http", resourceTypes: ALL_TYPES }
    });
  }

  const res = buildResourceRules(prof);
  res.rules.forEach(function (r) { addRules.push(r); });

  if (addRules.length > MAX_RULES) {
    throw new Error("需要下发 " + addRules.length + " 条规则，超过浏览器上限（约 " + MAX_RULES +
      " 条），请精简资源代理规则");
  }

  await chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds: old.map(function (r) { return r.id; }),
    addRules: addRules
  });

  const all = (prof.headers || []).filter(function (h) { return !!h && !!h.name; });
  const redirectOn = res.redirectEnabled;
  const disabled = all.filter(function (h) { return h.enabled === false; });
  const redirectAll = prof.redirects || [];
  const redirectOff = redirectAll.filter(function (r) { return !isRedirectActive(r) || r.enabled === false; }).length;
  return {
    requestCount: requestHeaders.length,
    autoCount: autoHeaders.length,
    responseCount: responseHeaders.length,
    disabledCount: prof.enabled ? disabled.length : all.length,
    redirectCount: res.redirectCount,
    corsCount: res.corsCount,
    redirectSkipped: res.skipped,
    redirectEnabled: res.redirectEnabled,
    redirectDisabled: redirectOn ? redirectOff : redirectAll.length
  };
}

async function applyProxy(prof) {
  const p = prof.proxy || {};
  const host = String(p.host || "").trim();
  if (!prof.enabled || p.mode === "none" || !host) {
    await chrome.proxy.settings.clear({ scope: "regular" });
    return { active: false };
  }
  const value = {
    mode: "fixed_servers",
    rules: {
      singleProxy: {
        scheme: String(p.scheme || "http").toLowerCase(),
        host: host.replace(/^[a-z]+:\/\//i, "").split("/")[0].split(":")[0],
        port: Number(p.port) || 80
      },
      bypassList: String(p.bypass || "").split(",").map(function (s) { return s.trim(); }).filter(Boolean)
    }
  };
  await chrome.proxy.settings.set({ value: value, scope: "regular" });
  return { active: true, address: value.rules.singleProxy.scheme + "://" + value.rules.singleProxy.host + ":" + value.rules.singleProxy.port };
}

// 图标随启用状态变色：启用为绿色，停用为灰色（与默认图标一致）
function iconPaths(enabled) {
  const suffix = enabled ? "green" : "gray";
  const path = {};
  [16, 32, 48, 128].forEach(function (s) {
    path[String(s)] = "icons/icon-" + suffix + "-" + s + ".png";
  });
  return path;
}

async function updateIcon(enabled) {
  try {
    if (chrome && chrome.action && chrome.action.setIcon) {
      await chrome.action.setIcon({ path: iconPaths(enabled) });
      return enabled ? "green" : "gray";
    }
  } catch (e) {
    // 图标失败不能影响规则下发
    console.warn("[icon]", e);
  }
  return "";
}

async function applyAll() {
  const cfg = await loadConfig();
  const prof = cfg.profiles[cfg.activeProfile];
  const status = {
    ok: true,
    error: "",
    profileId: cfg.activeProfile,
    profileName: prof.name,
    enabled: prof.enabled,
    updatedAt: new Date().toISOString(),
    requestCount: 0,
    autoCount: 0,
    responseCount: 0,
    disabledCount: 0,
    redirectCount: 0,
    corsCount: 0,
    redirectSkipped: 0,
    redirectEnabled: prof.redirectEnabled !== false,
    redirectDisabled: 0,
    proxyActive: false,
    proxyAddress: "",
    iconColor: ""
  };
  try {
    const h = await applyHeaderRules(prof);
    status.requestCount = h.requestCount;
    status.autoCount = h.autoCount;
    status.responseCount = h.responseCount;
    status.disabledCount = h.disabledCount;
    status.redirectCount = h.redirectCount;
    status.corsCount = h.corsCount;
    status.redirectSkipped = h.redirectSkipped;
    status.redirectEnabled = h.redirectEnabled;
    status.redirectDisabled = h.redirectDisabled;
    const px = await applyProxy(prof);
    status.proxyActive = px.active;
    status.proxyAddress = px.address || "";
  } catch (e) {
    status.ok = false;
    status.error = (e && e.message ? e.message : String(e)) +
      (prof.redirects && prof.redirects.length ? "（若与资源代理有关，请检查正则是否被浏览器接受）" : "");
    console.error("[apply]", e);
  }
  status.iconColor = await updateIcon(prof.enabled);
  await chrome.storage.local.set({ status: status });
  return status;
}

function requestApply() {
  if (pendingApply) return pendingApply;
  pendingApply = applyAll().finally(function () { pendingApply = null; });
  return pendingApply;
}

async function saveConfig(rawConfig) {
  const cfg = normalizeConfig(rawConfig);
  await chrome.storage.local.set({ config: cfg });
  const status = await requestApply();
  return { config: cfg, status: status };
}

async function getState() {
  const got = await chrome.storage.local.get(["config", "status"]);
  return { config: normalizeConfig(got.config), status: got.status || null };
}

async function setEnabled(enabled) {
  const state = await getState();
  const cfg = state.config;
  cfg.profiles[cfg.activeProfile].enabled = !!enabled;
  await chrome.storage.local.set({ config: cfg });
  return requestApply();
}

async function setRedirectEnabled(enabled) {
  const state = await getState();
  const cfg = state.config;
  cfg.profiles[cfg.activeProfile].redirectEnabled = !!enabled;
  await chrome.storage.local.set({ config: cfg });
  return requestApply();
}

async function setActiveProfile(id) {
  const state = await getState();
  const cfg = state.config;
  if (!cfg.profiles[id]) throw new Error("方案不存在：" + id);
  cfg.activeProfile = id;
  await chrome.storage.local.set({ config: cfg });
  return requestApply();
}

chrome.runtime.onInstalled.addListener(function () { requestApply(); });
chrome.runtime.onStartup.addListener(function () { requestApply(); });

chrome.runtime.onMessage.addListener(function (msg, _sender, reply) {
  const fail = function (e) { reply({ ok: false, error: e && e.message ? e.message : String(e) }); };
  if (!msg || !msg.type) return false;

  if (msg.type === "apply") { requestApply().then(function (s) { reply({ ok: true, status: s }); }, fail); return true; }
  if (msg.type === "state") { getState().then(function (s) { reply(Object.assign({ ok: true }, s)); }, fail); return true; }
  if (msg.type === "saveConfig") { saveConfig(msg.config).then(function (s) { reply(Object.assign({ ok: true }, s)); }, fail); return true; }
  if (msg.type === "setEnabled") { setEnabled(msg.enabled).then(function (s) { reply({ ok: true, status: s }); }, fail); return true; }
  if (msg.type === "setRedirectEnabled") { setRedirectEnabled(msg.enabled).then(function (s) { reply({ ok: true, status: s }); }, fail); return true; }
  if (msg.type === "setProfile") { setActiveProfile(msg.id).then(function (s) { reply({ ok: true, status: s }); }, fail); return true; }
  return false;
});
