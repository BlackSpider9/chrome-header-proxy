const $ = function (id) { return document.getElementById(id); };
let state = null;      // 完整配置 { activeProfile, profiles }
let statusCache = null;

function setMsg(text, kind) {
  const el = $("msg");
  el.textContent = text || "";
  el.className = kind || "";
}

function esc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/"/g, "&quot;")
    .replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function currentProfile() {
  return state.profiles[state.activeProfile];
}

function rowNode(h) {
  h = normalizeHeader(h);
  const div = document.createElement("div");
  div.className = "row" + (h.enabled ? "" : " offrow");
  // 项目环境标记：只在内部保留，界面上不显示
  if (h.autoEnv === true) div.dataset.autoEnv = "1";
  div.innerHTML =
    '<div><input type="checkbox" class="h-on"' + (h.enabled ? " checked" : "") +
      ' title="取消勾选表示该行失效（不写入浏览器规则）"></div>' +
    '<div><select class="h-target">' +
      '<option value="request"' + (h.target !== "response" ? " selected" : "") + '>请求头</option>' +
      '<option value="response"' + (h.target === "response" ? " selected" : "") + '>响应头</option>' +
    '</select></div>' +
    '<div><input type="text" class="h-name" value="' + esc(h.name) + '" placeholder="X-Custom-Header"></div>' +
    '<div><input type="text" class="h-value" value="' + esc(h.value) + '" placeholder="值"></div>' +
    '<div><select class="h-op">' +
      '<option value="set"' + (h.operation === "set" ? " selected" : "") + '>覆盖/设置</option>' +
      '<option value="append"' + (h.operation === "append" ? " selected" : "") + '>追加</option>' +
      '<option value="remove"' + (h.operation === "remove" ? " selected" : "") + '>删除</option>' +
    '</select></div>' +
    '<div><button class="del danger mini" title="删除">×</button></div>' +
    '<div class="h-note"><input type="text" class="h-desc" value="' + esc(h.description) +
      '" placeholder="备注：这条规则的用途（可选）"></div>';

  const onBox = div.querySelector(".h-on");
  const valueInput = div.querySelector(".h-value");

  function syncOff() {
    div.classList.toggle("offrow", !onBox.checked);
    onBox.title = onBox.checked ? "点击设为失效" : "该行已失效，勾选后重新生效";
  }
  function syncRemove() {
    const isRemove = div.querySelector(".h-op").value === "remove";
    valueInput.disabled = isRemove;
    if (isRemove) valueInput.value = "";
  }

  onBox.addEventListener("change", function () { syncOff(); validateLive(); });
  div.querySelector(".del").addEventListener("click", function () { div.remove(); validateLive(); });
  div.querySelector(".h-op").addEventListener("change", function () { syncRemove(); validateLive(); });

  syncOff();
  syncRemove();
  return div;
}

function renderHeaderRows(prof) {
  const list = $("headerList");
  list.innerHTML = "";
  (prof.headers || []).forEach(function (h) { list.appendChild(rowNode(h)); });
}

function renderProfileSelect() {
  const sel = $("profileSelect");
  sel.innerHTML = "";
  Object.keys(state.profiles).forEach(function (id) {
    const opt = document.createElement("option");
    opt.value = id;
    opt.textContent = state.profiles[id].name;
    if (id === state.activeProfile) opt.selected = true;
    sel.appendChild(opt);
  });
}

function renderForm() {
  const prof = currentProfile();
  $("enabled").checked = !!prof.enabled;
  $("urlFilter").value = prof.urlFilter || "";
  const p = prof.proxy || DEFAULT_PROXY;
  $("proxyMode").value = p.mode || "none";
  $("proxyScheme").value = p.scheme || "http";
  $("proxyHost").value = p.host || "";
  $("proxyPort").value = p.port || "";
  $("proxyBypass").value = p.bypass || "";
  renderHeaderRows(prof);
  $("redirectEnabled").checked = prof.redirectEnabled !== false;
  $("redirectsJson").value = JSON.stringify(prof.redirects || [], null, 2);
  renderRedirectList();
  validateLive();
}

function collectProfile() {
  const headers = Array.prototype.slice.call(document.querySelectorAll("#headerList .row")).map(function (r) {
    return normalizeHeader({
      name: r.querySelector(".h-name").value,
      value: r.querySelector(".h-value").value,
      operation: r.querySelector(".h-op").value,
      target: r.querySelector(".h-target").value,
      enabled: r.querySelector(".h-on").checked,
      description: r.querySelector(".h-desc").value,
      autoEnv: r.dataset.autoEnv === "1"
    });
  }).filter(function (h) { return h.name; });
  return {
    name: currentProfile().name,
    enabled: $("enabled").checked,
    urlFilter: $("urlFilter").value.trim() || "|http",
    headers: headers,
    redirects: readRedirects().list,
    redirectEnabled: $("redirectEnabled").checked,
    proxy: {
      mode: $("proxyMode").value,
      scheme: $("proxyScheme").value,
      host: $("proxyHost").value.trim(),
      port: Number($("proxyPort").value) || 0,
      bypass: $("proxyBypass").value.trim()
    }
  };
}

function renderIssueList(ul, errors, warnings) {
  if (!ul) return;
  ul.innerHTML = "";
  (errors || []).forEach(function (t) {
    const li = document.createElement("li");
    li.className = "bad";
    li.textContent = "错误：" + t;
    ul.appendChild(li);
  });
  (warnings || []).forEach(function (t) {
    const li = document.createElement("li");
    li.className = "warn";
    li.textContent = "提示：" + t;
    ul.appendChild(li);
  });
}

// 问题分三处展示：请求头/响应头卡片、资源代理卡片、代理设置卡片
function validateLive() {
  const prof = collectProfile();
  const groups = validateProfileGroups(prof);
  // 资源代理 JSON 写错时单独提示在资源代理卡片下，避免被当成“没有规则”
  const rd = readRedirects();
  if (rd.error) groups.errors.redirects.unshift(rd.error);
  $("redirectsJson").classList.toggle("bad", !!rd.error);

  renderIssueList($("issues"), groups.errors.headers, groups.warnings.headers);
  renderIssueList($("redirectIssues"), groups.errors.redirects, groups.warnings.redirects);
  renderIssueList($("proxyIssues"), groups.errors.proxy, groups.warnings.proxy);

  return flattenIssues(groups);
}

function renderStatus(st) {
  if (!st || !st.updatedAt) { $("statusLine").textContent = ""; return; }
  const parts = ["上次应用：" + new Date(st.updatedAt).toLocaleString(),
    "方案「" + (st.profileName || "-") + "」"];
  if (st.enabled === false) {
    parts.push("方案已停用，规则未生效");
  } else {
    parts.push("请求头 " + (st.requestCount || 0) + " 条" +
      (st.autoCount ? "（含自动附加 " + st.autoCount + " 条）" : ""));
    if (st.responseCount) parts.push("响应头 " + st.responseCount + " 条");
    if (st.redirectEnabled === false) parts.push("资源代理已关闭");
    else if (st.redirectCount) parts.push("资源代理 " + st.redirectCount + " 条");
    if (st.disabledCount) parts.push("失效 " + st.disabledCount + " 条");
  }
  parts.push(st.proxyActive ? "代理 " + (st.proxyAddress || "已启用") : "直连");
  if (st.ok === false) parts.push("应用失败：" + st.error);
  $("statusLine").textContent = parts.join(" · ");
  $("statusLine").className = st.ok === false ? "hint bad" : "hint";
}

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

async function bootstrap() {
  try {
    const res = await send({ type: "state" });
    state = normalizeConfig(res.config);
    statusCache = res.status;
    renderProfileSelect();
    renderForm();
    renderStatus(statusCache);
  } catch (e) {
    setMsg("加载配置失败：" + e.message, "bad");
  }
}

async function persist(successText) {
  const res = validateLive();
  if (res.errors.length) {
    setMsg("请先修正错误：" + res.errors[0], "bad");
    return false;
  }
  const prof = collectProfile();
  const cfg = { activeProfile: state.activeProfile, profiles: Object.assign({}, state.profiles) };
  cfg.profiles[state.activeProfile] = prof;
  try {
    const out = await send({ type: "saveConfig", config: cfg });
    state = out.config;
    statusCache = out.status;
    renderProfileSelect();
    renderStatus(statusCache);
    setMsg(successText || "已保存并应用", out.status && out.status.ok === false ? "bad" : "ok");
    return true;
  } catch (e) {
    setMsg("保存失败：" + e.message, "bad");
    return false;
  }
}

// ---------- 添加项目环境 ----------
// 常量与模板定义在 shared.js（ENV_HEADER_NAME / ENV_TEMPLATE / ENV_AUTO_HEADER）

// 环境标 → 规则值：模板 mc-sys-aenv=${环境标} 中的 ${环境标} 用实际环境标替换，即 mc-sys-aenv=dev
function envHeaderValue(tag) {
  return ENV_TEMPLATE.replace("${环境标}", String(tag).trim());
}

function envDialogOpen() {
  return $("envMask").classList.contains("show");
}

function openEnvDialog() {
  $("envTag").value = "";
  $("envDesc").value = "";
  $("envEnabled").checked = true;
  $("envMsg").textContent = "";
  $("envMask").classList.add("show");
  setTimeout(function () { $("envTag").focus(); }, 0);
}

function closeEnvDialog() {
  $("envMask").classList.remove("show");
}

function envRows() {
  return Array.prototype.slice.call(document.querySelectorAll("#headerList .row")).filter(function (r) {
    return r.querySelector(".h-name").value.trim().toLowerCase() === ENV_HEADER_NAME.toLowerCase();
  });
}

function saveEnvRow() {
  const tag = $("envTag").value.trim();
  const desc = $("envDesc").value.trim();
  if (!tag) { $("envMsg").textContent = "请填写环境标"; $("envTag").focus(); return; }
  if (/\$\{|\}/.test(tag)) { $("envMsg").textContent = "环境标里不要再包含 ${ } 或花括号"; return; }

  const value = envHeaderValue(tag);
  const dup = envRows().some(function (r) {
    return r.querySelector(".h-value").value.trim() === value &&
      r.querySelector(".h-target").value === "request" &&
      r.querySelector(".h-op").value === "set" &&
      r.querySelector(".h-on").checked;
  });
  if (dup && !confirm("已存在内容相同的 " + ENV_HEADER_NAME + " 规则（" + value + "），仍要再添加一条吗？")) return;

  const row = rowNode({
    name: ENV_HEADER_NAME, value: value, operation: "set", target: "request",
    enabled: $("envEnabled").checked, description: desc, autoEnv: true
  });
  row.classList.add("envrow");
  $("headerList").appendChild(row);
  if (typeof row.scrollIntoView === "function") row.scrollIntoView({ block: "nearest" });
  closeEnvDialog();
  validateLive();
  setMsg("已添加项目环境「" + tag + "」" + (row.querySelector(".h-on").checked ? "" : "（已设为失效）") +
    "，点「保存并应用」后生效", $("envEnabled").checked ? "ok" : "warn");
}

$("addEnv").addEventListener("click", openEnvDialog);
$("envCancel").addEventListener("click", closeEnvDialog);
$("envSave").addEventListener("click", saveEnvRow);
$("envMask").addEventListener("click", function (e) { if (e.target === $("envMask")) closeEnvDialog(); });
$("envTag").addEventListener("keydown", function (e) { if (e.key === "Enter") { e.preventDefault(); saveEnvRow(); } });
$("envDesc").addEventListener("keydown", function (e) { if (e.key === "Enter") { e.preventDefault(); saveEnvRow(); } });
document.addEventListener("keydown", function (e) {
  if (e.key === "Escape" && envDialogOpen()) closeEnvDialog();
});

$("addHeader").addEventListener("click", function () {
  $("headerList").appendChild(rowNode({ name: "", value: "", operation: "set", target: "request", enabled: true, description: "" }));
  validateLive();
});
$("headerList").addEventListener("input", validateLive);
$("headerList").addEventListener("change", validateLive);

$("reload").addEventListener("click", function () { bootstrap(); setMsg(""); });

$("save").addEventListener("click", async function () {
  const ok = await persist("已保存并应用");
  if (ok) setTimeout(function () { setMsg(""); }, 1500);
});

$("profileSelect").addEventListener("change", async function (e) {
  const target = e.target.value;
  if (target === state.activeProfile) return;
  // 先保存当前方案的编辑，再切换
  const saved = await persist("已切换到 " + (state.profiles[target] ? state.profiles[target].name : target));
  if (!saved) { e.target.value = state.activeProfile; return; }
  try {
    const res = await send({ type: "setProfile", id: target });
    state.activeProfile = target;
    statusCache = res.status;
    renderProfileSelect();
    renderForm();
    renderStatus(statusCache);
    setMsg("已切换到「" + state.profiles[target].name + "」", "ok");
  } catch (err) {
    setMsg("切换失败：" + err.message, "bad");
  }
});

$("newProfile").addEventListener("click", async function () {
  const name = (prompt("新方案名称", "新方案") || "").trim();
  if (!name) return;
  const id = "p_" + Date.now().toString(36);
  const saved = await persist("已保存当前方案");
  if (!saved) return;
  state.profiles[id] = normalizeProfile({ name: name }, name);
  try {
    const out = await send({ type: "saveConfig", config: state });
    state = out.config;
    const res = await send({ type: "setProfile", id: id });
    state.activeProfile = id;
    statusCache = res.status;
    renderProfileSelect();
    renderForm();
    renderStatus(statusCache);
    setMsg("已创建并切换到「" + name + "」", "ok");
  } catch (e) {
    setMsg("创建失败：" + e.message, "bad");
  }
});

$("copyProfile").addEventListener("click", async function () {
  // 先把当前方案的编辑落盘，复制出来的才是界面上看到的内容
  const saved = await persist("已保存当前方案");
  if (!saved) return;
  const src = state.profiles[state.activeProfile];
  const base = String(src.name || "方案").replace(/\s*副本\s*\d*$/, "");
  const existing = Object.keys(state.profiles).map(function (k) { return state.profiles[k].name; });
  let name = base + " 副本";
  let n = 2;
  while (existing.indexOf(name) >= 0) { name = base + " 副本" + n; n++; }
  const id = "p_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  try {
    state.profiles[id] = normalizeProfile(JSON.parse(JSON.stringify(src)), name);
    state.profiles[id].name = name;
    const out = await send({ type: "saveConfig", config: state });
    state = out.config;
    const res = await send({ type: "setProfile", id: id });
    state.activeProfile = id;
    statusCache = res.status;
    renderProfileSelect();
    renderForm();
    renderStatus(statusCache);
    setMsg("已复制为「" + name + "」并切换（新方案默认启用）", "ok");
  } catch (e) {
    setMsg("复制失败：" + e.message, "bad");
  }
});

$("renameProfile").addEventListener("click", async function () {
  const prof = currentProfile();
  const name = (prompt("方案名称", prof.name) || "").trim();
  if (!name || name === prof.name) return;
  prof.name = name;
  await persist("已重命名");
  renderProfileSelect();
});

$("deleteProfile").addEventListener("click", async function () {
  const ids = Object.keys(state.profiles);
  if (ids.length <= 1) { setMsg("至少保留一个方案", "bad"); return; }
  const prof = currentProfile();
  if (!confirm("删除方案「" + prof.name + "」？此操作不可撤销。")) return;
  delete state.profiles[state.activeProfile];
  const next = Object.keys(state.profiles)[0];
  state.activeProfile = next;
  try {
    const out = await send({ type: "saveConfig", config: state });
    state = out.config;
    await send({ type: "setProfile", id: next });
    await bootstrap();
    setMsg("已删除方案", "ok");
  } catch (e) {
    setMsg("删除失败：" + e.message, "bad");
  }
});

$("exportBtn").addEventListener("click", async function () {
  const saved = await persist("已导出");
  if (!saved) return;
  const data = JSON.stringify({ version: 3, activeProfile: state.activeProfile, profiles: state.profiles }, null, 2);
  const blob = new Blob([data], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "proxy-header-profiles-" + new Date().toISOString().slice(0, 10) + ".json";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(function () { URL.revokeObjectURL(url); }, 2000);
  setMsg("已导出配置文件", "ok");
});

$("importBtn").addEventListener("click", function () {
  $("importFile").value = "";
  $("importFile").click();
});

$("importFile").addEventListener("change", function (e) {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = async function () {
    let parsed;
    try {
      parsed = JSON.parse(String(reader.result));
    } catch (err) {
      setMsg("导入失败：不是有效的 JSON", "bad");
      return;
    }
    const incoming = normalizeConfig(parsed);
    const count = Object.keys(incoming.profiles).length;
    if (!confirm("导入将覆盖当前 " + Object.keys(state.profiles).length + " 个方案，替换为 " + count + " 个方案，继续？")) return;
    try {
      const out = await send({ type: "saveConfig", config: incoming });
      state = out.config;
      await send({ type: "setProfile", id: state.activeProfile });
      await bootstrap();
      setMsg("已导入 " + count + " 个方案", "ok");
    } catch (err) {
      setMsg("导入失败：" + err.message, "bad");
    }
  };
  reader.readAsText(file);
});

["enabled", "urlFilter", "proxyMode", "proxyScheme", "proxyHost", "proxyPort", "proxyBypass"]
  .forEach(function (id) { $(id).addEventListener("input", validateLive); });

// ---------- 浏览器资源代理（URL 替换 / Map Local） ----------
// 配置形态：JSON 数组，元素 { from: 正则, to: 目标地址模板, enabled?, cors?, description? }
function readRedirects() {
  const raw = $("redirectsJson").value.trim();
  if (!raw) return { list: [], error: "" };
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    return { list: [], error: "资源代理配置不是合法 JSON：" + (e && e.message ? e.message : String(e)) };
  }
  if (!Array.isArray(parsed)) {
    return { list: [], error: '资源代理配置必须是 JSON 数组，例如 [{"from":"^https?://a/(.*)$","to":"http://127.0.0.1:8080/$1"}]' };
  }
  return { list: parsed.map(normalizeRedirect), error: "" };
}

const REDIRECT_SAMPLE = [{
  from: "^https?://app\\.example\\.com/static/(.*)$",
  to: "http://127.0.0.1:8080/static/$1",
  enabled: true,
  cors: true,
  description: "线上静态资源指向本地开发服务器"
}];

function writeRedirects(list) {
  $("redirectsJson").value = JSON.stringify(list, null, 2);
  renderRedirectList();
  validateLive();
}

function renderRedirectList() {
  const box = $("redirectList");
  const tip = $("redirectSummary");
  const rd = readRedirects();
  box.innerHTML = "";
  if (rd.error) {
    tip.textContent = rd.error;
    tip.className = "hint bad";
    return;
  }
  tip.className = "hint";
  const switchOff = !$("redirectEnabled").checked;
  if (!rd.list.length) {
    tip.textContent = "当前没有资源代理规则（空数组）。";
    return;
  }
  const on = rd.list.filter(function (r) { return r.enabled !== false; }).length;
  tip.textContent = "共 " + rd.list.length + " 条，生效 " + on + " 条" +
    (rd.list.length - on ? "，失效 " + (rd.list.length - on) + " 条" : "") +
    (switchOff ? "；资源代理开关已关闭，保存后不会下发任何 URL 替换规则"
      : "（需点底部「保存并应用」才下发）");
  rd.list.forEach(function (r, i) {
    const row = document.createElement("div");
    row.className = "rrow" + (r.enabled === false ? " offrow" : "");
    row.innerHTML = '<label class="switch" title="取消勾选表示该条资源代理失效"><input type="checkbox" class="r-on"' +
      (r.enabled !== false ? " checked" : "") + "></label>" +
      "<code>" + esc(r.from) + "</code>" +
      '<span class="arrow">→</span><code>' + esc(r.to) + "</code>" +
      (r.cors === false ? '<span class="rdesc">不补跨域头</span>' : "") +
      (r.description ? '<span class="rdesc">' + esc(r.description) + "</span>" : "");
    row.querySelector(".r-on").addEventListener("change", function (e) {
      const list = readRedirects().list;
      if (!list[i]) return;
      list[i].enabled = e.target.checked;
      writeRedirects(list);
    });
    box.appendChild(row);
  });
}

$("redirectsJson").addEventListener("input", function () { renderRedirectList(); validateLive(); });
$("redirectEnabled").addEventListener("change", function () {
  renderRedirectList();
  validateLive();
  setMsg($("redirectEnabled").checked ? "资源代理开关：已开启（保存并应用后下发）" : "资源代理开关：已关闭（保存并应用后不再下发 URL 替换）",
    $("redirectEnabled").checked ? "ok" : "warn");
});
$("redirectSample").addEventListener("click", function () {
  writeRedirects(REDIRECT_SAMPLE);
  setMsg("已填入示例，把域名和地址改成你自己的再保存", "ok");
});
$("redirectFormat").addEventListener("click", function () {
  const rd = readRedirects();
  if (rd.error) { setMsg(rd.error, "bad"); return; }
  writeRedirects(rd.list);
  setMsg("已格式化", "ok");
});

bootstrap();
