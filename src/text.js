import { GENERIC_TITLES } from "./constants.js";

export function fastHash(input) {
  const str = String(input || "");
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

export function estimateTokens(input) {
  const str = typeof input === "string" ? input : JSON.stringify(input || "");
  if (!str) return 0;
  let cjk = 0;
  for (let i = 0; i < str.length; i++) {
    if (str.charCodeAt(i) > 255) cjk++;
  }
  const ascii = str.length - cjk;
  return Math.ceil(cjk * 0.72 + ascii * 0.3);
}

/**
 * Normalize aliases: trim, deduplicate, remove formal name, single-char strings, and generic titles.
 */
export function normalizeAliases(aliases, formalName = "") {
  const formal = String(formalName || "").trim();
  const raw = Array.isArray(aliases)
    ? aliases
    : String(aliases || "")
        .split(/[、,，/|\n]+/)
        .map((s) => s.trim());
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const clean = String(item || "").trim();
    if (!clean || clean.length < 2) continue;
    if (clean === formal) continue;
    if (GENERIC_TITLES.has(clean)) continue;
    if (seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

/**
 * Check if an NPC (formal name or any alias) appears in text without swallowing unrelated longer words.
 */
export function textMentionsNpc(text, formalName, aliases = []) {
  const hay = String(text || "");
  if (!hay) return false;
  const formal = String(formalName || "").trim();
  if (formal) {
    if (formal.length >= 2 && hay.includes(formal)) return true;
    if (formal.length === 1) {
      if (/[\u4e00-\u9fff]/.test(formal) && hay.includes(formal)) return true;
      if (/^[A-Za-z0-9]$/.test(formal) && new RegExp(`\\b${formal}\\b`).test(hay)) return true;
    }
  }
  const norm = normalizeAliases(aliases, formal);
  for (const al of norm) {
    if (hay.includes(al)) return true;
  }
  return false;
}

export function detectInSceneNpcs(text, npcsMap = {}) {
  const inScene = [];
  for (const [name, card] of Object.entries(npcsMap || {})) {
    if (!card || card.tracked === false) continue;
    if (textMentionsNpc(text, name, card.aliases)) {
      inScene.push(name);
    }
  }
  return inScene;
}

/**
 * Strip ONLY reasoning/CoT tags and our own parallel block;
 * PRESERVE full story prose AND <status> / <状态栏> / <details> by default!
 * Only truncates if cap > 0 (opt-in by user).
 */
export function cleanReplyText(text, replyCharCap = 0) {
  let out = String(text || "");
  out = out
    .replace(
      /<\s*(think_nya|think|thinking|thought|reasoning|npc_life_parallel|npc_life_stage)(?=[\s>/])[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi,
      ""
    )
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  const limitNum = Number(replyCharCap);
  if (!Number.isFinite(limitNum) || limitNum <= 0) return out;
  const limit = Math.max(800, Math.round(limitNum));
  if (out.length <= limit) return out;
  const head = Math.floor(limit * 0.35);
  const tail = Math.floor(limit * 0.65);
  return `${out.slice(0, head).trimEnd()}\n…[中间段落已省略]…\n${out.slice(out.length - tail).trimStart()}`;
}

/**
 * Strip raw or truncated EJS template tags (<% ... %>) so TavernHelper/ST-Prompt-Template
 * never tries to compile broken script fragments inside worldbook, relay prompts, or injections.
 */
export function stripEjsTemplates(text) {
  const s = String(text || "");
  if (!s || (!s.includes("<%") && !s.includes("%>"))) return s;
  return s
    .replace(/<%[\s\S]*?%>/g, "")
    .replace(/<%/g, "< %")
    .replace(/%>/g, "% >")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Strip status bars, MVU/variable blocks, custom system tags, details, code blocks, and HTML comments
 * for local in-scene & location detection so off-stage cards listed inside UI panels never cause false-positive presence.
 */
export function extractNarrativeForPresence(text) {
  let out = stripEjsTemplates(cleanReplyText(text, 0));
  if (!out) return "";
  out = out
    .replace(/```[\s\S]*?```/g, "")
    .replace(/<!--[\s\S]*?-->/g, "");
  for (let i = 0; i < 2; i++) {
    out = out
      .replace(
        /<\s*(status|statusblock|状态栏|details|summary|hud|panel|updatevariable|variables|variable|stat|stats|info|memory|memories|world_state|worldstate|npc_status|character_status|char_status|calendar|table|script|style|iframe|div)(?=[\s>/])[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi,
        ""
      )
      .replace(
        /<\s*([^>\s/]{1,24}(?:系统|状态|变量|面板|日志|数据|属性|关系|好感|档案|备忘|记录|总结|栏))(?=[\s>/])[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi,
        ""
      );
  }
  out = out
    .replace(/^\s*_\.(?:set|assign|add|remove|delete|insert)\s*\([^)]*\);?\s*$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return out;
}

export function detectExplicitOoc(text) {
  const s = String(text || "");
  if (!s.trim()) return false;
  return /(\(\s*ooc\b|（\s*ooc\b|\[\s*ooc\b|【\s*ooc\b|(?:^|\n)\s*ooc\s*[:：])/i.test(s);
}

const LOC_SUFFIX_RE =
  /(?:大门口|正门口|后门口|门口|门外|门前|里面|内部|旁边|附近|周边|大厅|大堂|广场|一楼|二楼|三楼|楼上|楼下|室内|室外|屋外|屋内|外头|里头|里|外|内|处)$/u;

/**
 * Strip trailing spatial qualifiers so e.g. "图书馆门口" can still match "图书馆".
 */
export function normalizeLocationCore(loc) {
  let s = String(loc || "").trim();
  if (s.length < 3) return s;
  for (let i = 0; i < 2; i++) {
    const stripped = s.replace(LOC_SUFFIX_RE, "").trim();
    if (stripped.length >= 2 && stripped !== s) s = stripped;
    else break;
  }
  return s;
}

const OWNERLESS_LOCATIONS = new Set([
  "房间", "屋内", "室内", "室外", "屋外", "路上", "路边", "走廊", "楼道",
  "门口", "附近", "这里", "那里", "原处", "某处", "床上", "浴室", "洗手间",
  "厕所", "外面", "里面", "街上", "街道"
]);

const GENERIC_ANCHOR_STOP = new Set([
  ...OWNERLESS_LOCATIONS,
  "外", "内", "里", "上", "下", "中", "东", "西", "南", "北",
  "东侧", "西侧", "南侧", "北侧", "东边", "西边", "南边", "北边",
  "附近", "旁边", "周边", "一带", "一角", "角落", "深处", "外围",
  "边缘", "里面", "外面", "主角", "自己", "自家", "这里", "那里"
]);

const LANDMARK_SCAN_RE =
  /(荒山|破庙|茶楼|茶馆|酒馆|酒楼|客栈|药铺|医馆|诊所|医院|集市|市集|夜市|商业街|步行街|街道|广场|公园|商场|超市|咖啡馆|咖啡厅|书店|图书馆|学校|校园|教学楼|食堂|操场|宿舍楼|后山|山门|大殿|竹林|湖畔|河边|码头|车站|机场|教会|商行|酒吧|书院|府邸|庄园|古镇|城外|城北|城南|城东|城西|城区|郊外|山脚|山谷|林间|暗巷|巷口)/gu;

/**
 * Extract meaningful area / landmark anchors from a descriptive location string.
 */
export function extractLocationAnchors(loc) {
  const core = normalizeLocationCore(loc);
  if (!core || core.length < 2 || OWNERLESS_LOCATIONS.has(core)) return [];
  const out = [];
  const push = (token) => {
    const t = String(token || "").trim();
    if (t.length >= 2 && !GENERIC_ANCHOR_STOP.has(t) && !out.includes(t)) {
      out.push(t);
    }
  };
  for (const seg of core.split(/(?:北侧|南侧|东侧|西侧|北边|南边|东边|西边|附近|旁边|周边|一带|之|的|外|内|、|\/|·|—|-|\s+)/u)) {
    push(seg);
  }
  const matches = core.match(LANDMARK_SCAN_RE) || [];
  for (const m of matches) push(m);
  return out;
}

const HOME_LOC_RE = /(家里|家中|客厅|厨房|玄关|卧室|公寓|宿舍|家门口|住宅|屋里)/;
const HOMECOMING_ACTION_RE = /(回家|到家|回到家|推开家门|进家门|回公寓|回宿舍|回到公寓|回到宿舍|回到客厅|回到卧室|回卧室|进客厅)/;
const COHABIT_ANCHOR_RE = /(同居|共住|妻子|太太|老婆|丈夫|老公|未婚妻|室友|合租|女仆|管家|妹妹|姐姐|弟弟|哥哥|家人|住在一起|同住)/;

/**
 * Match NPC location against end-of-reply playerLocation + recent narrative tail + player's latest input using ownership clarity:
 * 1) Ownerless generic words never match;
 * 2) Residence words distinguish shared/player home vs other-person home;
 * 3) Named landmarks match exact core or extracted fuzzy area/landmark anchors.
 */
export function matchNpcLocationCollision(
  npcName,
  card,
  recentNarrative = "",
  latestUserText = "",
  playerName = "",
  playerLocation = ""
) {
  const loc = String(card?.["位置"] || "").trim();
  if (!loc || loc.length < 2) return { matched: false, kind: null, location: "" };
  const core = normalizeLocationCore(loc);
  if (OWNERLESS_LOCATIONS.has(loc) || OWNERLESS_LOCATIONS.has(core)) {
    return { matched: false, kind: null, location: "" };
  }

  const cleanPlayerLoc = String(playerLocation || "").trim();
  const narrTail = extractNarrativeForPresence(recentNarrative).slice(-450);
  const focusText = [cleanPlayerLoc, narrTail, String(latestUserText || "").trim()].filter(Boolean).join("\n");
  if (!focusText) return { matched: false, kind: null, location: "" };

  if (HOME_LOC_RE.test(loc)) {
    const cleanPlayer = String(playerName || "").trim();
    const playerHomeOwned =
      /主角|同居|共同|共住|一起住/.test(loc) ||
      (cleanPlayer.length >= 2 && loc.includes(cleanPlayer));
    const cohabitAnchor = COHABIT_ANCHOR_RE.test(String(card?.["身份锚点"] || ""));
    const explicitOtherOwner = Boolean(
      (npcName && loc.includes(npcName)) ||
        /自家|她家|他家/.test(loc) ||
        (!playerHomeOwned && /[\u4e00-\u9fff]{1,4}(?:家|府|宅|宿舍|公寓)/.test(loc) && !/^(?:我|咱|主角)/.test(loc))
    );

    if (playerHomeOwned || (cohabitAnchor && !explicitOtherOwner)) {
      if (HOMECOMING_ACTION_RE.test(focusText) || (core.length >= 3 && focusText.includes(core))) {
        return { matched: true, kind: "homecoming", location: loc, matchedAnchor: core };
      }
      return { matched: false, kind: null, location: "" };
    }

    if (explicitOtherOwner) {
      const ownerPrefixMatch = loc.match(/([\u4e00-\u9fff]{1,4}(?:家|府|宅|宿舍|公寓))/);
      const ownerPlace = ownerPrefixMatch ? ownerPrefixMatch[1] : "";
      if (
        focusText.includes(loc) ||
        (core.length >= 3 && focusText.includes(core)) ||
        (ownerPlace.length >= 3 && focusText.includes(ownerPlace))
      ) {
        return { matched: true, kind: "same_place", location: loc, matchedAnchor: core || ownerPlace };
      }
    }
    return { matched: false, kind: null, location: "" };
  }

  if (core.length >= 2 && !OWNERLESS_LOCATIONS.has(core) && (focusText.includes(loc) || focusText.includes(core))) {
    return { matched: true, kind: "same_place", location: loc, matchedAnchor: core };
  }

  const npcAnchors = extractLocationAnchors(loc);
  if (npcAnchors.length) {
    const playerLocAnchors = cleanPlayerLoc ? extractLocationAnchors(cleanPlayerLoc) : [];
    const hit = npcAnchors.find((a) => focusText.includes(a) || playerLocAnchors.includes(a));
    if (hit) {
      return { matched: true, kind: "same_area", location: loc, matchedAnchor: hit };
    }
  }
  return { matched: false, kind: null, location: "" };
}

/**
 * Score & trim worldbook entries by relevance to in-scene & tracked NPCs.
 */
export function slimWorldbookEntries(entries, focusNames = [], trackedNames = [], opts = {}) {
  const list = Array.isArray(entries)
    ? entries.map((x) => String(x || "").trim()).filter(Boolean)
    : [];
  const origChars = list.reduce((acc, s) => acc + s.length, 0);
  const enabled = opts.enabled !== false;
  if (!enabled || !list.length) {
    return {
      text: list.join("\n\n"),
      count: list.length,
      trimmed: false,
      origCount: list.length,
      origChars,
      keptChars: origChars
    };
  }
  const focus = (Array.isArray(focusNames) ? focusNames : []).filter((x) => String(x || "").length >= 2);
  const tracked = (Array.isArray(trackedNames) ? trackedNames : []).filter((x) => String(x || "").length >= 2);
  const singleCap = Math.max(400, Number(opts.singleCap) || 1200);
  const totalCap = Math.max(1000, Math.min(30000, Number(opts.worldbookCharCap) || 6000));

  const scored = list.map((text, idx) => {
    let score = 0;
    for (const n of focus) if (text.includes(n)) score += 10;
    for (const n of tracked) if (text.includes(n)) score += 3;
    return { text, idx, score };
  });
  scored.sort((a, b) => b.score - a.score || a.idx - b.idx);

  const kept = [];
  let used = 0;
  let trimmed = false;
  for (const item of scored) {
    let chunk = item.text;
    if (chunk.length > singleCap) {
      chunk = `${chunk.slice(0, singleCap)}…(已截断)`;
      trimmed = true;
    }
    if (kept.length > 0 && used + chunk.length + 2 > totalCap) {
      trimmed = true;
      continue;
    }
    if (kept.length === 0 && chunk.length > totalCap) {
      chunk = `${chunk.slice(0, totalCap)}…(已截断)`;
      trimmed = true;
    }
    kept.push(chunk);
    used += chunk.length + (kept.length > 1 ? 2 : 0);
  }
  return {
    text: kept.join("\n\n"),
    count: kept.length,
    trimmed,
    origCount: list.length,
    origChars,
    keptChars: used
  };
}

const personaRefCache = new Map();

export function resetPersonaRefCache() {
  personaRefCache.clear();
}

/**
 * Attach persona reference ONCE on initial card creation or when worldbook persona text changes.
 * Skips re-sending once card already has a stable 身份锚点 (>= 8 chars) and hash matches.
 */
export function attachPersonaRefSmart(card, npcName, rawRef, opts = {}) {
  const clean = String(rawRef || "").trim();
  if (!card || !clean) return 0;
  if (opts.slim === false) {
    card["人设参考"] = clean;
    return clean.length;
  }
  const key = `${String(opts.chatId || "")}|${String(npcName || "")}`;
  const hash = fastHash(clean);
  const hasAnchor = String(card["身份锚点"] || "").trim().length >= 8;
  if (hasAnchor && personaRefCache.get(key) === hash) return 0;

  const budget = Number.isFinite(Number(opts.remainingBudget)) ? Math.max(0, Number(opts.remainingBudget)) : 600;
  const cap = Math.min(600, budget);
  if (cap < 60) return 0;

  const clipped = clean.length > cap ? `${clean.slice(0, cap)}…(已精简)` : clean;
  card["人设参考"] = clipped;
  personaRefCache.set(key, hash);
  return clipped.length;
}

/**
 * Extract the LATEST date string YYYY-MM-DD from story prose / status bar (handles date ranges crossing midnight).
 */
export function extractStoryDate(text) {
  const s = String(text || "");
  const matches = [...s.matchAll(/(\d{3,4})[-年/.](\d{1,2})[-月/.](\d{1,2})/g)];
  if (!matches.length) return "";
  const last = matches[matches.length - 1];
  const y = last[1].padStart(4, "0");
  const m = last[2].padStart(2, "0");
  const d = last[3].padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function parseChineseNum(raw) {
  if (!raw) return NaN;
  const s = String(raw).trim();
  if (/^\d+(\.\d+)?$/.test(s)) return Number(s);
  if (s === "半") return 0.5;
  const map = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
  if (s.length === 1 && s in map) return map[s];
  if (s.includes("十")) {
    const [a, b] = s.split("十");
    const tens = a ? (map[a] ?? 1) : 1;
    const ones = b ? (map[b] ?? 0) : 0;
    return tens * 10 + ones;
  }
  return NaN;
}

/**
 * Parse elapsed days from story date difference OR explicit time-skip phrases (uncapped: supports months/years!).
 */
export function parseElapsedDays(prevDateStr, nextDateStr, text = "") {
  if (prevDateStr && nextDateStr) {
    const p = Date.parse(prevDateStr);
    const n = Date.parse(nextDateStr);
    if (Number.isFinite(p) && Number.isFinite(n) && n > p) {
      return Math.round((n - p) / 86400000);
    }
  }
  const s = String(text || "");
  if (!s) return 0;

  let maxDays = 0;
  const patterns = [
    { re: /半年(?:后|过去|以来|之后|没|未)/g, mult: 180, fixed: 1 },
    { re: /([一二两三四五六七八九十\d]+)\s*年(?:后|过去|以来|之后|没|未)/g, mult: 365 },
    { re: /([一二两三四五六七八九十\d]+)\s*个?月(?:后|过去|以来|之后|没|未)/g, mult: 30 },
    { re: /([一二两三四五六七八九十\d]+)\s*(?:周|星期|礼拜)(?:后|过去|以来|之后|没|未)/g, mult: 7 },
    { re: /([一二两三四五六七八九十\d]+)\s*(?:天|日)(?:后|过去|以来|之后|没|未)/g, mult: 1 },
    { re: /(?:次日|第二天|翌日|隔天|一觉醒来)/g, mult: 1, fixed: 1 }
  ];

  for (const { re, mult, fixed } of patterns) {
    let m;
    while ((m = re.exec(s)) !== null) {
      const val = fixed != null ? fixed : parseChineseNum(m[1]);
      if (Number.isFinite(val) && val > 0) {
        maxDays = Math.max(maxDays, Math.round(val * mult));
      }
    }
  }
  return maxDays;
}
