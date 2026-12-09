// 共用默认值与配置规范化：background（importScripts）与设置页共用
const DEFAULT_PROXY = { mode: "none", scheme: "http", host: "", port: 8080, bypass: "localhost,127.0.0.1" };
const HEADER_OPS = ["set", "append", "remove"];
// Chrome 保留头，declarativeNetRequest 无法修改
const RESERVED_HEADERS = ["host", "connection", "content-length", "transfer-encoding",
  "upgrade", "keep-alive", "proxy-authorization", "te", "trailer", "expect"];

// 资源代理（URL 替换）上限，来自 declarativeNetRequest 对 regexFilter 的长度限制
const MAX_REGEX_LEN = 2000;

function defaultProfile(name) {
  return {
    name: name || "默认方案",
    enabled: true,
    urlFilter: "|http",
    headers: [{ name: "X-Debug", value: "1", operation: "set", target: "request", enabled: true, description: "" }],
    redirects: [],
    // 资源代理总开关：只控制是否走 URL 替换，与请求头规则、网络代理互不影响
    redirectEnabled: true,
    proxy: Object.assign({}, DEFAULT_PROXY)
  };
}

function normalizeHeader(h) {
  h = h || {};
  const op = HEADER_OPS.indexOf(h.operation) >= 0 ? h.operation : "set";
  const out = {
    name: String(h.name == null ? "" : h.name).trim(),
    value: h.value == null ? "" : String(h.value),
    operation: op,
    target: h.target === "response" ? "response" : "request",
    // 单条规则是否生效；老配置没有该字段时默认启用
    enabled: h.enabled !== false,
    description: String(h.description == null ? "" : h.description).trim()
  };
  // 项目环境标记：内部字段，界面不展示，仅用于下发时动态附加头
  if (h.autoEnv === true) out.autoEnv = true;
  return out;
}

// 资源代理单条规则：from 正则 → to 模板
function normalizeRedirect(r) {
  r = r || {};
  return {
    from: String(r.from == null ? "" : r.from).trim(),
    to: String(r.to == null ? "" : r.to).trim(),
    enabled: r.enabled !== false,
    // 跨域时自动给目标地址补 CORS 响应头，默认开启
    cors: r.cors !== false,
    description: String(r.description == null ? "" : r.description).trim()
  };
}

function normalizeProfile(p, fallbackName) {
  const base = defaultProfile(fallbackName);
  const out = Object.assign(base, p || {});
  out.name = String((p && p.name) || fallbackName || "方案");
  out.enabled = (p && p.enabled) !== false;
  out.urlFilter = String((p && p.urlFilter) || "").trim() || "|http";
  out.headers = Array.isArray(p && p.headers) ? p.headers.map(normalizeHeader) : [];
  out.redirects = Array.isArray(p && p.redirects) ? p.redirects.map(normalizeRedirect) : [];
  // 老配置没有该字段时默认开启（保持原有行为）
  out.redirectEnabled = (p && p.redirectEnabled) !== false;
  out.proxy = Object.assign({}, DEFAULT_PROXY, (p && p.proxy) || {});
  return out;
}

function normalizeConfig(raw) {
  raw = raw || {};
  let profiles = raw.profiles;
  let active = raw.activeProfile;
  if (!profiles || typeof profiles !== "object" || !Object.keys(profiles).length) {
    // 兼容 1.x 扁平配置
    profiles = {
      default: {
        name: "默认方案",
        enabled: raw.enabled !== false,
        urlFilter: raw.urlFilter,
        headers: raw.headers,
        redirects: raw.redirects,
        proxy: raw.proxy
      }
    };
    active = "default";
  }
  const out = {};
  Object.keys(profiles).forEach(function (k) {
    out[k] = normalizeProfile(profiles[k], k);
  });
  if (!active || !out[active]) active = Object.keys(out)[0];
  return { activeProfile: active, profiles: out };
}

function isValidHeaderName(name) {
  return /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(String(name || ""));
}

function isHeaderActive(h) {
  return !!h && h.enabled !== false && !!String(h.name || "").trim();
}

// ---------- 资源代理：正则模板换算 ----------
// to 里的 $1 / ${1} 统一成 declarativeNetRequest 的 \1 反向引用
function dnrSubstitution(to) {
  return String(to == null ? "" : to).trim()
    .replace(/\$\{(\d+)\}/g, "\\$1")
    .replace(/\$(\d+)/g, "\\$1");
}

// 把 to 模板转成“匹配重定向后目标地址”的正则，供跨域响应头规则使用：
// 反向引用 \1 变成 (.*)，其余字符按字面转义
function redirectTargetFilter(to) {
  const s = dnrSubstitution(to);
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const c = s.charAt(i);
    if (c === "\\" && /[0-9]/.test(s.charAt(i + 1))) {
      out += "(.*)";
      i++;
      continue;
    }
    out += /[.*+?^${}()|[\]\\]/.test(c) ? "\\" + c : c;
  }
  return "^" + out + "$";
}

// from 正则是否能被 Chrome 规则接受；返回空串表示没问题
function regexIssue(pattern) {
  const p = String(pattern || "");
  if (!p) return "正则不能为空";
  if (p.length > MAX_REGEX_LEN) return "正则过长（" + MAX_REGEX_LEN + " 字符以内）";
  if (/(^|[^\\])\\[1-9]/.test(p)) return "匹配正则里不能再用反向引用（\\1）";
  if (/\(\?<?[=!]/.test(p)) return "浏览器规则不支持前瞻/后顾断言（(?= (?! (?<= (?<!）";
  if (/\(\?<[A-Za-z]/.test(p)) return "浏览器规则不支持命名捕获组";
  try {
    new RegExp(p);
  } catch (e) {
    return "正则语法错误：" + (e && e.message ? e.message : String(e));
  }
  return "";
}

// 粗略统计捕获组数量，用于检查 to 里的 \N 是否越界
function countGroups(pattern) {
  try {
    const m = new RegExp(pattern + "|").exec("");
    return m ? m.length - 1 : 0;
  } catch (e) {
    return 0;
  }
}

function backrefsOf(to) {
  const s = dnrSubstitution(to);
  const out = [];
  const re = /\\(\d)/g;
  let m;
  while ((m = re.exec(s))) {
    const n = Number(m[1]);
    if (out.indexOf(n) < 0) out.push(n);
  }
  return out;
}

function isRedirectActive(r) {
  return !!r && r.enabled !== false && !!String(r.from || "").trim() && !!String(r.to || "").trim();
}

function validateRedirects(list) {
  const errors = [];
  const warnings = [];
  let disabled = 0;
  (list || []).forEach(function (r, i) {
    const label = "资源代理第 " + (i + 1) + " 条";
    if (!r) return;
    if (r.enabled === false) {
      disabled++;
      return;
    }
    if (!r.from) {
      errors.push(label + "：from（匹配正则）不能为空");
      return;
    }
    const issue = regexIssue(r.from);
    if (issue) {
      errors.push(label + "：" + issue);
      return;
    }
    if (!r.to) {
      errors.push(label + "：to（目标地址）不能为空");
      return;
    }
    const groups = countGroups(r.from);
    backrefsOf(r.to).forEach(function (n) {
      if (n > groups) {
        errors.push(label + "：to 引用了 \\" + n + "，但 from 只有 " + groups + " 个捕获组");
      }
    });
    if (redirectTargetFilter(r.to).length > MAX_REGEX_LEN) {
      errors.push(label + "：to 太长，生成的跨域匹配规则超出长度限制，请改用 cors:false 或缩短目标地址");
    }
  });
  if (disabled) warnings.push("有 " + disabled + " 条资源代理处于失效状态，不会生效");
  return { errors: errors, warnings: warnings };
}

// ---------- 项目环境：界面上只有 X-Biz-Info，Eagleeye-Userdata 在下发时按环境标动态附加 ----------
const ENV_HEADER_NAME = "X-Biz-Info";
const ENV_TEMPLATE = "mc-sys-aenv=${环境标}";
const ENV_AUTO_HEADER = "Eagleeye-Userdata";
const ENV_AUTO_TEMPLATE = "scm_project=${环境标}";
const ENV_VALUE_RE = /^mc-sys-aenv=(.+)$/;

// 从环境标规则里读回环境标；值被改得不合格式时返回空
function envTagOf(h) {
  if (!h || h.autoEnv !== true) return "";
  const m = ENV_VALUE_RE.exec(String(h.value || "").trim());
  return m ? m[1].trim() : "";
}

function isEnvRule(h) {
  return !!h && String(h.name || "").trim().toLowerCase() === ENV_HEADER_NAME.toLowerCase();
}

// 计算某方案需要动态附加的请求头（不进配置文件、不出现在规则列表）
function deriveAutoHeaders(profile) {
  const list = (profile && profile.headers) || [];
  const activeNamed = function (name) {
    return list.filter(function (h) {
      return isHeaderActive(h) && h.target !== "response" &&
        String(h.name).trim().toLowerCase() === String(name).toLowerCase();
    });
  };
  // 用户自己配了同名头就不再插手
  if (activeNamed(ENV_AUTO_HEADER).length) return [];
  const out = [];
  activeNamed(ENV_HEADER_NAME).forEach(function (h) {
    if (out.length) return;
    const tag = envTagOf(h);
    if (!tag) return;
    out.push({ name: ENV_AUTO_HEADER, value: ENV_AUTO_TEMPLATE.replace("${环境标}", tag), operation: "set" });
  });
  return out;
}

// 单条规则失效说明（设置页展示用）
function headerIssue(h) {
  if (h && h.enabled === false) return "该行已设为失效，不会写入浏览器规则";
  return "";
}

// 问题按区域分组：headers / redirects / proxy，设置页各自展示在自己卡片下面
function validateProfileGroups(prof) {
  const out = {
    errors: { headers: [], redirects: [], proxy: [] },
    warnings: { headers: [], redirects: [], proxy: [] }
  };
  const errors = out.errors.headers;
  const warnings = out.warnings.headers;
  const seen = {};
  let disabled = 0;
  (prof.headers || []).forEach(function (h) {
    if (h.enabled === false) {
      disabled++;
      if (h.name && !isValidHeaderName(h.name)) {
        warnings.push("失效行「" + h.name + "」的头名称不合法，启用后需修正");
      }
      return;
    }
    if (!h.name) return;
    const low = h.name.toLowerCase();
    if (!isValidHeaderName(h.name)) {
      errors.push("头名称含非法字符：" + h.name);
      return;
    }
    if (RESERVED_HEADERS.indexOf(low) >= 0) {
      warnings.push(low + " 是浏览器保留头，会被忽略");
    }
    if (isEnvRule(h) && h.autoEnv === true && !envTagOf(h)) {
      warnings.push(ENV_HEADER_NAME + " 的值不是 " + ENV_TEMPLATE + " 格式，将不会附加 " + ENV_AUTO_HEADER);
    }
    if (h.operation !== "remove" && h.value === "") {
      warnings.push(h.name + " 的值为空，" + h.operation + " 可能被浏览器忽略");
    }
    const key = h.target + ":" + low;
    if (seen[key] && h.operation === "set" && seen[key] === "set") {
      warnings.push(h.name + " 在同一目标上设置了多次，只有最后一条生效");
    }
    seen[key] = h.operation;
  });
  if (disabled) warnings.push("有 " + disabled + " 行处于失效状态，不会生效");

  const rd = validateRedirects(prof.redirects);
  if (prof.redirectEnabled === false) {
    // 资源代理开关关闭时规则不下发，问题只提示、不阻止保存
    if (rd.errors.length) out.warnings.redirects.push("资源代理开关已关闭，以下问题暂不影响运行");
    rd.errors.forEach(function (t) { out.warnings.redirects.push(t); });
  } else {
    rd.errors.forEach(function (t) { out.errors.redirects.push(t); });
  }
  rd.warnings.forEach(function (t) { out.warnings.redirects.push(t); });

  const p = prof.proxy || {};
  if (p.mode !== "none") {
    if (!String(p.host || "").trim()) out.errors.proxy.push("代理主机不能为空");
    const port = Number(p.port);
    if (!(port >= 1 && port <= 65535)) out.errors.proxy.push("代理端口需在 1-65535 之间");
  }
  return out;
}

// 把分组结果压平成 { errors, warnings }（顺序：请求头 → 资源代理 → 代理设置）
function flattenIssues(groups) {
  const out = { errors: [], warnings: [] };
  ["headers", "redirects", "proxy"].forEach(function (k) {
    (groups.errors[k] || []).forEach(function (t) { out.errors.push(t); });
    (groups.warnings[k] || []).forEach(function (t) { out.warnings.push(t); });
  });
  return out;
}

// 兼容旧调用：扁平 { errors, warnings }，errors 会阻止保存；失效行不参与拦截性校验
function validateProfile(prof) {
  return flattenIssues(validateProfileGroups(prof));
}
