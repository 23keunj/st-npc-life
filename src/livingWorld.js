import { KEYS, MAX_INTERACTIONS, MAX_QUEUE, MAX_RUMORS, MAX_TERMINAL_LEDGER, MAX_WORLD_TRENDS } from "./constants.js";
import { callSubApi, parseJsonRobust } from "./api.js";
import { buildClockMainDirectives, isDeceased } from "./clocks.js";
import {
  detectExplicitOoc,
  detectInSceneNpcs,
  extractNarrativeForPresence,
  fastHash,
  matchNpcLocationCollision,
  parseElapsedDays
} from "./text.js";
import { formatWorldbookEntry } from "./worldbook.js";

/**
 * Record a witnessed / heard fact in the info-gap ledger (knows).
 * Trims terminal rows to last 25 while preserving pending rows.
 */
export function recordKnows(chatState, { npc, fact, source = "witness", storyTime = "" }) {
  if (!npc || !fact || isDeceased(chatState, npc)) return;
  const knows = chatState.world.ledger.knows;
  const dup = knows.some((k) => k.npc === npc && k.fact === fact);
  if (dup) return;
  knows.push({
    id: `kn_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
    npc,
    fact: String(fact).trim(),
    source, // "witness" | "rumor" | "self"
    status: "active",
    storyTime
  });
  trimLedger(chatState);
}

export function trimLedger(chatState) {
  const knows = chatState.world.ledger.knows;
  const active = knows.filter((k) => k.status !== "done");
  const done = knows.filter((k) => k.status === "done").slice(-MAX_TERMINAL_LEDGER);
  chatState.world.ledger.knows = [...active.slice(-60), ...done];
}

/**
 * Local-first rumor distortion (0 LLM calls by default).
 */
export function distortRumorLocally(text, hops = 1) {
  const clean = String(text || "").trim();
  if (!clean) return "";
  const prefixes = [
    "坊间隐约有人议论，说",
    "听路过的人含糊提了一嘴，好像",
    "圈子里传得有点走样，有人说",
    "不知哪儿传出的风声，称"
  ];
  const prefix = prefixes[hops % prefixes.length];
  return `${prefix}${clean.replace(/^据说|^听说/, "")}`;
}

export function pushRumor(chatState, { originNpc, location, content, isSecret = false }) {
  const rumors = chatState.world.rumors;
  const body = isSecret ? `有模糊风声提及${location || "某处"}似有异动` : String(content || "").trim();
  if (!body) return;
  if (rumors.some((r) => r.content === body && r.originNpc === originNpc)) return;
  rumors.push({
    id: `rm_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
    originNpc: originNpc || "",
    location: location || "",
    content: body,
    hops: 0,
    heardBy: originNpc ? [originNpc] : [],
    createdAt: Date.now()
  });
  if (rumors.length > MAX_RUMORS) chatState.world.rumors = rumors.slice(-MAX_RUMORS);
}

/**
 * Diffuse rumors locally to NPCs sharing the same location (0 API calls by default).
 */
export function diffuseRumorsLocal(chatState) {
  const npcs = chatState.npcs || {};
  const rumors = chatState.world.rumors || [];
  let propagated = 0;

  for (const rumor of rumors) {
    if (rumor.hops >= 3) continue;
    for (const [name, card] of Object.entries(npcs)) {
      if (!card || card.tracked === false || isDeceased(chatState, name)) continue;
      if (rumor.heardBy.includes(name)) continue;
      const npcLoc = String(card["位置"] || "").trim();
      if (!rumor.location || !npcLoc || npcLoc !== rumor.location) continue;
      rumor.heardBy.push(name);
      rumor.hops += 1;
      recordKnows(chatState, {
        npc: name,
        fact: distortRumorLocally(rumor.content, rumor.hops),
        source: "rumor",
        storyTime: chatState.storyTime
      });
      propagated++;
    }
  }
  return propagated;
}

function ensureEncounterMeta(chatState) {
  if (!chatState.world || typeof chatState.world !== "object") chatState.world = {};
  if (!chatState.world.encounterMeta || typeof chatState.world.encounterMeta !== "object") {
    chatState.world.encounterMeta = {
      pinnedNpc: "",
      blockedNpcs: [],
      cooldowns: {},
      lastInScene: [],
      secretRepeat: {},
      lastGlobalEncounterFloor: -1
    };
  }
  const em = chatState.world.encounterMeta;
  if (!Array.isArray(em.blockedNpcs)) em.blockedNpcs = [];
  if (!em.cooldowns || typeof em.cooldowns !== "object") em.cooldowns = {};
  if (!Array.isArray(em.lastInScene)) em.lastInScene = [];
  if (!em.secretRepeat || typeof em.secretRepeat !== "object") em.secretRepeat = {};
  if (!Number.isSafeInteger(Number(em.lastGlobalEncounterFloor))) em.lastGlobalEncounterFloor = -1;
  return em;
}

function buildLeaveSnapshot(card, floorId, storyTime) {
  const unfinishedCount = Array.isArray(card["未完成事项"])
    ? card["未完成事项"].filter((x) => x && x["状态"] === "进行中").length
    : 0;
  return {
    floor: Number.isSafeInteger(Number(floorId)) ? Number(floorId) : -1,
    storyTime: String(storyTime || "").trim(),
    位置: String(card["位置"] || "").trim(),
    当前状态: String(card["当前状态"] || "").trim(),
    "衣物/随身物": String(card["衣物/随身物"] || "").trim(),
    "伤势/体力": String(card["伤势/体力"] || "").trim(),
    未完成数: unfinishedCount
  };
}

/**
 * Update lastSeenFloor, lastSeenTime, leaveSnapshot, cooldowns, secretRepeat, and surfaced interactions.
 * MUST ONLY be called from runUpdateTurn (never from read-only handleBeforeGeneration) so rollbacks stay clean.
 */
export function updatePresenceAndSnapshots(
  chatState,
  { inSceneNames = [], floorId = 0, storyTime = "", skipInteractionIds = [] } = {}
) {
  const meta = ensureEncounterMeta(chatState);
  const prevInSceneSet = new Set(meta.lastInScene || []);
  const inSceneSet = new Set(inSceneNames);
  const safeFloor = Number.isSafeInteger(Number(floorId)) ? Number(floorId) : 0;
  const curTime = String(storyTime || chatState.storyTime || "").trim();
  const skipIxSet = new Set(Array.isArray(skipInteractionIds) ? skipInteractionIds : []);

  let anyNewArrival = false;
  for (const [name, card] of Object.entries(chatState.npcs || {})) {
    if (!card || card.tracked === false || isDeceased(chatState, name)) continue;
    if (inSceneSet.has(name)) {
      if (!prevInSceneSet.has(name) && (prevInSceneSet.size > 0 || safeFloor >= 2)) {
        anyNewArrival = true;
      }
      card.lastSeenFloor = safeFloor;
      if (curTime) card.lastSeenTime = curTime;
      card.leaveSnapshot = buildLeaveSnapshot(card, safeFloor, curTime);
      meta.cooldowns[name] = safeFloor;
      if (meta.pinnedNpc === name) meta.pinnedNpc = "";

      const plan = String(card["藏起来的打算"] || "").trim();
      if (!plan || /^(无|没有|暂无|已清空|已解决)$/i.test(plan)) {
        delete meta.secretRepeat[name];
      } else {
        const h = fastHash(plan);
        const prev = meta.secretRepeat[name];
        meta.secretRepeat[name] = prev && prev.hash === h ? { hash: h, count: prev.count + 1 } : { hash: h, count: 1 };
      }
    } else {
      if (!card.leaveSnapshot) {
        card.leaveSnapshot = buildLeaveSnapshot(card, safeFloor, curTime);
      }
      delete meta.secretRepeat[name];
    }
  }
  for (const it of chatState.world?.interactions || []) {
    if (!it || skipIxSet.has(it.id) || !Array.isArray(it.npcs)) continue;
    if (!Array.isArray(it.surfacedBy)) it.surfacedBy = [];
    for (const name of it.npcs) {
      if (inSceneSet.has(name) && !it.surfacedBy.includes(name)) {
        it.surfacedBy.push(name);
      }
    }
  }
  if (anyNewArrival) {
    meta.lastGlobalEncounterFloor = safeFloor;
  }
  meta.lastInScene = Array.from(inSceneSet);
  return meta;
}

/**
 * Build a spoiler-free reunion delta summary comparing current card against leaveSnapshot.
 */
export function buildReunionDeltaSummary(chatState, name, currentFloor = 0) {
  const card = chatState?.npcs?.[name];
  if (!card) return null;
  const snap = card.leaveSnapshot || {};
  const lastFloor = Number.isFinite(Number(card.lastSeenFloor))
    ? Number(card.lastSeenFloor)
    : Number.isFinite(Number(snap.floor)) && snap.floor >= 0
      ? Number(snap.floor)
      : null;
  const floorsGap = lastFloor != null && currentFloor > lastFloor ? currentFloor - lastFloor : 0;
  const lastTime = String(card.lastSeenTime || snap.storyTime || "").trim();
  const daysGap = lastTime && chatState.storyTime ? parseElapsedDays(lastTime, chatState.storyTime, "") : 0;
  const hasGap = daysGap >= 1 || floorsGap >= 2;

  const gapParts = [];
  if (daysGap >= 1) gapParts.push(`距上次见面已过 ${daysGap} 天`);
  if (floorsGap >= 2) gapParts.push(`已隔 ${floorsGap} 轮`);
  const gapLabel = gapParts.join(" / ");

  const lines = [];
  const curInjury = String(card["伤势/体力"] || "").trim();
  const prevInjury = String(snap["伤势/体力"] || "").trim();
  if (curInjury && curInjury !== prevInjury) {
    lines.push(`伤势/体力变化：${curInjury}`);
  } else if (!curInjury && prevInjury) {
    lines.push(`伤势变化：原有「${prevInjury}」已见好转`);
  }

  const curCloth = String(card["衣物/随身物"] || "").trim();
  const prevCloth = String(snap["衣物/随身物"] || "").trim();
  if (curCloth && curCloth !== prevCloth) {
    lines.push(`衣着/随身物变化：${curCloth}`);
  }

  const curState = String(card["当前状态"] || "").trim();
  const prevState = String(snap["当前状态"] || "").trim();
  if (curState && curState !== prevState) {
    lines.push(`神态反差：${curState}`);
  }

  const curDoing = String(card["当前在做"] || "").trim();
  if (curDoing) lines.push(`此刻正在：${curDoing}`);

  const lastEvent = String(card["近期关键事件"] || "")
    .trim()
    .split(/\n+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .pop();
  if (lastEvent) lines.push(`近期经历：${lastEvent}`);

  const activePromise = (Array.isArray(card["未完成事项"]) ? card["未完成事项"] : []).find(
    (x) => x && x["状态"] === "进行中" && x["内容"]
  );
  if (activePromise) lines.push(`牵挂约定：${activePromise["内容"]}`);

  const rumors = (chatState.world?.ledger?.knows || []).filter(
    (k) => k && k.npc === name && k.source === "rumor" && k.status !== "done" && k.fact
  );
  if (rumors.length) {
    lines.push(`听闻风声：${rumors[rumors.length - 1].fact}`);
  }
  const latestIx = (chatState.world?.interactions || []).find(
    (it) => it && Array.isArray(it.npcs) && it.npcs.includes(name) && it.summary
  );
  if (latestIx) {
    const others = latestIx.npcs.filter((x) => x !== name);
    lines.push(
      `近期幕后[${latestIx.kind || "互动"}]：与${others.join("、")}${latestIx.summary}${latestIx.fallout ? `（${latestIx.fallout}）` : ""}`
    );
  } else {
    const peers = (chatState.world?.ledger?.knows || []).filter(
      (k) => k && k.npc === name && k.source === "peer" && k.status !== "done" && k.fact
    );
    if (peers.length) {
      lines.push(`近期私下交集：${peers[peers.length - 1].fact}`);
    }
  }

  const compactBody = lines.slice(0, 4).join("；");
  const compactText = [gapLabel ? `[${gapLabel}]` : "", compactBody].filter(Boolean).join(" ");
  return { hasGap, daysGap, floorsGap, gapLabel, lines, compactText };
}

export function inferInteractionKind(rawKind = "", summary = "") {
  const explicit = String(rawKind || "").trim().slice(0, 8);
  if (explicit) return explicit;
  const s = String(summary || "");
  if (/交易|买卖|借钱|讨债|雇佣|换取|酬劳/.test(s)) return "交易";
  if (/赠|送给|递给|交出|留下|归还/.test(s)) return "赠物";
  if (/争执|吵|冲突|动手|翻脸|质问|决裂/.test(s)) return "争执";
  if (/暗算|截胡|下套|陷害|偷|告密|出卖|窃/.test(s)) return "暗算";
  if (/结盟|联手|合作|共谋|联袂/.test(s)) return "合作";
  if (/求助|搭救|救下|借宿|帮衬|照应/.test(s)) return "求助";
  if (/撞破|撞见|目击|发现|偷听到/.test(s)) return "撞破";
  if (/传信|托人|密信|通气|报信/.test(s)) return "传信";
  return "互动";
}

/**
 * Record an off-stage NPC-to-NPC interaction (0 extra requests) and write participant-only facts to ledger.
 */
export function upsertNpcInteraction(
  chatState,
  { kind = "", npcs = [], location = "", summary = "", fallout = "", rumor = "", storyTime = "" } = {}
) {
  const cleanSummary = String(summary || "").trim();
  if (!cleanSummary || cleanSummary.length < 4) return null;
  if (!Array.isArray(chatState.world.interactions)) chatState.world.interactions = [];

  const uniqueNpcs = Array.from(
    new Set(
      (Array.isArray(npcs) ? npcs : [])
        .map((n) => String(n || "").trim())
        .filter((n) => n && chatState.npcs?.[n] && !isDeceased(chatState, n))
    )
  );
  if (uniqueNpcs.length < 2) return null;

  const sig = [...uniqueNpcs].sort().join("|");
  const dup = chatState.world.interactions.find(
    (it) => it && [...(it.npcs || [])].sort().join("|") === sig && it.summary === cleanSummary
  );
  if (dup) return dup;

  const loc = String(location || "").trim();
  const cleanKind = inferInteractionKind(kind, cleanSummary);
  const cleanFallout = String(fallout || "").trim();
  const entry = {
    id: `ix_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
    kind: cleanKind,
    npcs: uniqueNpcs,
    location: loc,
    summary: cleanSummary,
    fallout: cleanFallout,
    surfacedBy: [],
    storyTime: String(storyTime || chatState.storyTime || "").trim(),
    createdAt: Date.now()
  };
  chatState.world.interactions.unshift(entry);
  if (chatState.world.interactions.length > MAX_INTERACTIONS) {
    chatState.world.interactions = chatState.world.interactions.slice(0, MAX_INTERACTIONS);
  }

  for (const name of uniqueNpcs) {
    const others = uniqueNpcs.filter((x) => x !== name);
    recordKnows(chatState, {
      npc: name,
      fact: `[${loc || "私下"}·${cleanKind}] 与${others.join("、")}：${cleanSummary}${cleanFallout ? `（余波：${cleanFallout}）` : ""}`,
      source: "peer",
      storyTime: entry.storyTime
    });
  }

  const cleanRumor = String(rumor || "").trim();
  if (cleanRumor) {
    pushRumor(chatState, {
      originNpc: uniqueNpcs[0],
      location: loc,
      content: cleanRumor
    });
  }
  return entry;
}

export function formatRecentInteractions(chatState, limit = 3) {
  const list = Array.isArray(chatState?.world?.interactions) ? chatState.world.interactions : [];
  if (!list.length) return "";
  return list
    .slice(0, Math.max(1, limit))
    .map(
      (it) =>
        `- [${it.kind || "互动"} · ${(it.npcs || []).join(" × ")}${it.location ? ` @${it.location}` : ""}] ${it.summary}${it.fallout ? ` → 余波：${it.fallout}` : ""}${it.storyTime ? `（${it.storyTime}）` : ""}`
    )
    .join("\n");
}

/**
 * Update encounter/approach queue cleanly (excluding deceased, blocked, and deduping planned actions).
 */
export function refreshEncounterQueue(chatState, inSceneNames = []) {
  const meta = ensureEncounterMeta(chatState);
  const blockedSet = new Set(meta.blockedNpcs || []);
  const inSceneSet = new Set(inSceneNames);
  const queue = (chatState.world.queue || []).filter((q) => {
    if (!q || !q.npc) return false;
    if (isDeceased(chatState, q.npc) || blockedSet.has(q.npc)) return false;
    // Mark delivered if NPC just entered the scene
    if (inSceneSet.has(q.npc) && q.status === "pending") {
      q.status = "delivered";
    }
    return q.status === "pending";
  });

  // Promote NPC's "接下来想做" or active promise if it clearly intends to seek/greet the player
  const seekRe = /(去找|联系|拜访|送去|告知|找主角|找你|见面|登门|等主角|等你|迎接|守在门口)/;
  const promiseSeekRe = /(找|送|交|见|约|等|归还|交付|赴约)/;
  for (const [name, card] of Object.entries(chatState.npcs || {})) {
    if (!card || card.tracked === false || isDeceased(chatState, name) || inSceneSet.has(name) || blockedSet.has(name)) {
      continue;
    }
    const nextPlan = String(card["接下来想做"] || "").trim();
    if (nextPlan && seekRe.test(nextPlan)) {
      if (!queue.some((q) => q.npc === name && q.action === nextPlan)) {
        queue.push({
          id: `q_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
          npc: name,
          action: nextPlan,
          status: "pending",
          createdAt: Date.now()
        });
      }
      continue;
    }
    const activePromise = (Array.isArray(card["未完成事项"]) ? card["未完成事项"] : []).find(
      (x) => x && x["状态"] === "进行中" && x["内容"] && promiseSeekRe.test(String(x["内容"]))
    );
    if (activePromise) {
      const actionText = `兑现约定：${String(activePromise["内容"]).trim()}`;
      if (!queue.some((q) => q.npc === name && q.action === actionText)) {
        queue.push({
          id: `q_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
          npc: name,
          action: actionText,
          status: "pending",
          createdAt: Date.now()
        });
      }
    }
  }

  chatState.world.queue = queue.slice(-MAX_QUEUE);
  return chatState.world.queue;
}

// Calibrated for SillyTavern where 1 conversational turn = 2 floor IDs (user + assistant)
const ENCOUNTER_FREQ_CFG = {
  low: {
    minLeaveFloors: 6,
    longAwayFloors: 32,
    longAwayDays: 5,
    cooldownFloors: 40,
    globalMinFloors: 24,
    globalMaxFloors: 36
  },
  normal: {
    minLeaveFloors: 4,
    longAwayFloors: 20,
    longAwayDays: 3,
    cooldownFloors: 28,
    globalMinFloors: 14,
    globalMaxFloors: 24
  },
  high: {
    minLeaveFloors: 2,
    longAwayFloors: 12,
    longAwayDays: 2,
    cooldownFloors: 16,
    globalMinFloors: 8,
    globalMaxFloors: 14
  }
};

/**
 * Compute a deterministic yet organically jittered global encounter cooldown gap in floors.
 * Deterministic for Swipes on the same floor, while varying naturally across encounter cycles.
 */
export function computeGlobalEncounterGap(meta, cfg, seedSalt = "") {
  const minG = Math.max(0, Number(cfg?.globalMinFloors) || 0);
  const maxG = Math.max(minG, Number(cfg?.globalMaxFloors) || minG);
  const span = maxG - minG + 1;
  if (span <= 1) return minG;
  const seed = `${meta?.lastGlobalEncounterFloor ?? -1}|${minG}|${maxG}|${seedSalt}`;
  const num = parseInt(fastHash(seed), 36);
  return minG + (Number.isFinite(num) ? Math.abs(num) % span : 0);
}

const BUSY_OR_UNREACHABLE_RE = /(睡眠|熟睡|昏迷|被囚|软禁|关押|失联|远航|闭关|出差|出国|外地|千里之外|洗澡|沐浴|卧室休息)/;
const INTIMATE_OR_SLEEP_RE =
  /(洗澡|沐浴|泡澡|换衣|更衣|脱衣|睡觉|入睡|熟睡|上床|亲吻|拥吻|做爱|温存|缠绵|激情|锁门|反锁)/;
const HIGH_TENSION_RE =
  /(激战|搏杀|死斗|刀剑相向|枪战|交火|潜行|埋伏|躲藏|审讯|逼供|昏迷|濒死|密室|闭关)/;
const DOOR_LOCKED_RE = /(反锁|锁上门|锁死|插上门栓|锁门)/;
const DISTANT_LOC_RE = /(出国|外地|出差|千里之外|国外|海外|边境|异国)/;
const COHABIT_PRIVATE_ANCHOR_RE =
  /(同居|共住|妻子|太太|老婆|丈夫|老公|未婚妻|伴侣|恋人|女友|男友|室友|合租|女仆|管家|妹妹|姐姐|弟弟|哥哥|家人)/;
const PRIVATE_MOTIVE_RE =
  /(夜访|半夜|深夜|偷溜|敲门|查岗|盯梢|跟踪|监视|嫉妒|吃醋|占有|怀疑|去房间|去卧室|找进房|摸进)/;
const CRISIS_MOTIVE_RE = /(救|援|埋伏|偷袭|跟踪|盯梢|赶来|支援|背叛|截杀|增援|解围|接应)/;
const OPEN_TRANSITION_RE =
  /(出门|走在|街上|路上|路过|前往|逛|茶楼|酒馆|商场|咖啡|公园|大厅|走廊|车站|食堂|集市|市集|散步|买|办事|离开|下楼|转场|次日|第二天|清晨|午后|傍晚)/;
const ACTIVE_PUBLIC_RE = /(走|逛|买|喝|吃|办|送|等|找|谈|查|巡|路过|外出|出门|采买|打听)/;
const DOMAIN_KEYWORDS = [
  "城北", "城南", "城东", "城西", "医院", "药铺", "医馆", "公司", "学校", "校园", "教室",
  "图书馆", "酒馆", "茶楼", "客栈", "咖啡", "酒吧", "商场", "集市", "市场", "夜市", "码头",
  "车站", "机场", "地铁", "警局", "衙门", "官府", "商行", "宗门", "教会", "实验室", "案件",
  "调查", "账本", "合同", "货船", "宴会", "拍卖", "比赛", "考试", "秘密", "情报", "债务", "帮派"
];

/**
 * Classify the current scene beat so encounters screen for character eligibility instead of blanket-blocking.
 */
export function classifySceneContext(recentReply = "", latestUserText = "", inSceneNames = []) {
  const focusText = [extractNarrativeForPresence(recentReply).slice(-450), String(latestUserText || "").trim()]
    .filter(Boolean)
    .join("\n");
  const doorLocked = Boolean(focusText && DOOR_LOCKED_RE.test(focusText));

  if (Array.isArray(inSceneNames) && inSceneNames.length >= 3) {
    return { mode: "crowded", doorLocked, focusText };
  }
  if (focusText && INTIMATE_OR_SLEEP_RE.test(focusText)) {
    return { mode: "intimate_or_sleep", doorLocked, focusText };
  }
  if (focusText && HIGH_TENSION_RE.test(focusText)) {
    return { mode: "high_tension", doorLocked, focusText };
  }
  return { mode: "open", doorLocked, focusText };
}

/**
 * Score how naturally an off-stage NPC fits the current story beat & scene development.
 */
export function scoreNpcSceneFit(chatState, name, card, { focusText = "", inSceneNames = [] } = {}) {
  if (!card || typeof card !== "object") return { score: 0, reasons: [] };
  const activePromises = (Array.isArray(card["未完成事项"]) ? card["未完成事项"] : [])
    .filter((x) => x && x["状态"] === "进行中" && x["内容"])
    .map((x) => String(x["内容"]).trim())
    .join(" ");
  const cardBlob = [
    card["位置"],
    card["身份锚点"],
    card["当前目标"],
    card["接下来想做"],
    card["近期关键事件"],
    card["心事"],
    activePromises
  ]
    .map((s) => String(s || "").trim())
    .filter(Boolean)
    .join(" ");

  let score = 0;
  const reasons = [];

  const sharedPeer = (inSceneNames || []).find((n) => n && n !== name && cardBlob.includes(n));
  if (sharedPeer) {
    score += 8;
    reasons.push(`与在场的${sharedPeer}有关联`);
  }

  let hasDramaticIx = false;
  let hasTensionIx = false;
  const recentIx = (chatState?.world?.interactions || [])
    .slice(0, 8)
    .find(
      (it) =>
        it &&
        Array.isArray(it.npcs) &&
        it.npcs.includes(name) &&
        (inSceneNames || []).some((peer) => peer && peer !== name && it.npcs.includes(peer))
    );
  if (recentIx) {
    const peer = (inSceneNames || []).find((p) => p && p !== name && recentIx.npcs.includes(p));
    const ixKind = String(recentIx.kind || "互动");
    hasTensionIx = /^(争执|暗算|撞破|求助|交易)$/.test(ixKind);
    hasDramaticIx = /^(争执|暗算|撞破)$/.test(ixKind);
    score += hasTensionIx ? 7 : 4;
    reasons.unshift(`刚与在场的${peer}有「${ixKind}」交集`);
  }

  if (focusText && cardBlob) {
    const sharedDomain = DOMAIN_KEYWORDS.find((kw) => focusText.includes(kw) && cardBlob.includes(kw));
    if (sharedDomain) {
      score += 6;
      reasons.push(`同涉「${sharedDomain}」线索`);
    }
  }

  if (focusText && OPEN_TRANSITION_RE.test(focusText)) {
    score += 3;
    reasons.push("当前处于出行/转场空隙");
  }

  const moveBlob = `${card["当前在做"] || ""} ${card["接下来想做"] || ""}`;
  if (ACTIVE_PUBLIC_RE.test(moveBlob)) {
    score += 2;
    if (!reasons.length) reasons.push("正外出或奔走办事");
  }

  return { score, reasons, cardBlob, hasDramaticIx, hasTensionIx };
}

/**
 * Screen whether an off-stage NPC has logical eligibility to enter the current scene context.
 */
export function checkNpcSceneEligibility(chatState, name, card, sceneCtx, { inSceneNames = [], playerName = "" } = {}) {
  if (!card || typeof card !== "object" || !sceneCtx) {
    return { eligible: false, score: 0, tag: "", reason: "" };
  }
  if (sceneCtx.mode === "crowded") {
    return { eligible: false, score: 0, tag: "", reason: "" };
  }

  const fit = scoreNpcSceneFit(chatState, name, card, {
    focusText: sceneCtx.focusText,
    inSceneNames
  });

  if (sceneCtx.mode === "intimate_or_sleep") {
    const loc = String(card["位置"] || "").trim();
    const anchor = String(card["身份锚点"] || "").trim();
    const cleanPlayer = String(playerName || "").trim();
    const isSharedHome =
      !DISTANT_LOC_RE.test(loc) &&
      Boolean(
        /主角|同居|共同|共住|一起住/.test(loc) ||
          (cleanPlayer.length >= 2 && loc.includes(cleanPlayer)) ||
          COHABIT_PRIVATE_ANCHOR_RE.test(anchor)
      );
    const hasPrivateMotive = PRIVATE_MOTIVE_RE.test(
      `${card["藏起来的打算"] || ""} ${card["接下来想做"] || ""} ${card["心事"] || ""}`
    );
    const hasInSceneTie = (inSceneNames || []).some((n) => n && n !== name && fit.cardBlob.includes(n));

    if (hasInSceneTie || fit.hasDramaticIx) {
      return {
        eligible: true,
        score: fit.score + 12,
        tag: "dramatic",
        reason: fit.reasons[0] ? `${fit.reasons[0]}（修罗场契机）` : "与在场对象有关联（修罗场契机）"
      };
    }
    if (isSharedHome || hasPrivateMotive) {
      return {
        eligible: true,
        score: fit.score + 10,
        tag: "dramatic",
        reason: isSharedHome ? "同住/伴侣夜访或折返契机" : "暗藏夜访或查岗意图"
      };
    }
    return { eligible: false, score: 0, tag: "", reason: "" };
  }

  if (sceneCtx.mode === "high_tension") {
    const hasCrisisMotive = CRISIS_MOTIVE_RE.test(`${card["藏起来的打算"] || ""} ${card["接下来想做"] || ""}`);
    if (fit.score >= 6 || hasCrisisMotive) {
      return {
        eligible: true,
        score: fit.score + 6,
        tag: "crisis",
        reason: fit.reasons[0] || "与当前危局相关，可能增援或搅局"
      };
    }
    return { eligible: false, score: 0, tag: "", reason: "" };
  }

  return {
    eligible: true,
    score: fit.score,
    tag: "",
    reason: fit.reasons[0] || ""
  };
}

/**
 * Select at most ONE natural encounter candidate with cooldowns & scene-aware eligibility screening.
 * Priority: 1) Manual pinnedNpc -> 2) Homecoming / same-place collision -> 3) Pending approach queue -> 4) Long-away reunion.
 */
export function selectBestEncounterCandidate(
  chatState,
  settings,
  { recentReply = "", latestUserText = "", inSceneNames = [], currentFloor = 0, playerName = "" } = {}
) {
  const meta = ensureEncounterMeta(chatState);
  const blockedSet = new Set(meta.blockedNpcs || []);
  const inSceneSet = new Set(inSceneNames);
  const freq = settings?.livingWorld?.encounterFrequency || "normal";
  const safeFloor = Number.isFinite(Number(currentFloor)) ? Number(currentFloor) : 0;

  const isEligible = (name) => {
    const card = chatState?.npcs?.[name];
    return Boolean(card && card.tracked !== false && !isDeceased(chatState, name) && !inSceneSet.has(name) && !blockedSet.has(name));
  };

  if (meta.pinnedNpc && isEligible(meta.pinnedNpc)) {
    const card = chatState.npcs[meta.pinnedNpc];
    return {
      npc: meta.pinnedNpc,
      kind: "pinned",
      reason: "已设为下轮优先偶遇",
      location: String(card["位置"] || "").trim(),
      reunion: buildReunionDeltaSummary(chatState, meta.pinnedNpc, safeFloor)
    };
  }

  if (freq === "off") return null;
  const cfg = ENCOUNTER_FREQ_CFG[freq] || ENCOUNTER_FREQ_CFG.normal;

  const passesCooldown = (name, minLeaveOverride = null) => {
    const lastCd = meta.cooldowns?.[name];
    if (lastCd != null && safeFloor - lastCd < cfg.cooldownFloors) return false;
    const card = chatState.npcs?.[name];
    if (card?.lastSeenFloor != null) {
      const reqLeave = minLeaveOverride != null ? minLeaveOverride : cfg.minLeaveFloors;
      if (safeFloor - card.lastSeenFloor < reqLeave) return false;
    }
    return true;
  };

  // 2. Ownership-aware location collision (high-causality direct pass-through; homecoming prioritized over same_place)
  let samePlaceHit = null;
  for (const [name, card] of Object.entries(chatState.npcs || {})) {
    if (!isEligible(name)) continue;
    const col = matchNpcLocationCollision(name, card, recentReply, latestUserText, playerName);
    if (!col.matched) continue;
    const minLeave = col.kind === "homecoming" ? 1 : cfg.minLeaveFloors;
    if (!passesCooldown(name, minLeave)) continue;
    const cand = {
      npc: name,
      kind: col.kind,
      reason: col.kind === "homecoming" ? "回家照面" : "同地擦肩",
      location: col.location,
      reunion: buildReunionDeltaSummary(chatState, name, safeFloor)
    };
    if (col.kind === "homecoming") return cand;
    if (!samePlaceHit) samePlaceHit = cand;
  }
  if (samePlaceHit) return samePlaceHit;

  // Scene classification & eligibility screening (never blanket-block sleep/intimate; screen unrelated NPCs out!)
  const sceneCtx = classifySceneContext(recentReply, latestUserText, inSceneNames);
  if (sceneCtx.mode === "crowded") return null;

  // Enforce jittered global encounter cooldown before passive approach / reunion encounters
  if (meta.lastGlobalEncounterFloor >= 0) {
    const salt = chatState.storyTime || String(Object.keys(chatState.npcs || {}).length);
    const neededGap = computeGlobalEncounterGap(meta, cfg, salt);
    if (safeFloor - meta.lastGlobalEncounterFloor < neededGap) {
      return null;
    }
  }

  // 3. Pending approach queue (screened by scene eligibility & ranked by fit score)
  let bestApproach = null;
  let bestApproachScore = -1;
  for (const q of chatState.world?.queue || []) {
    if (!q || q.status !== "pending" || !isEligible(q.npc)) continue;
    if (!passesCooldown(q.npc)) continue;
    const card = chatState.npcs[q.npc];
    const elig = checkNpcSceneEligibility(chatState, q.npc, card, sceneCtx, { inSceneNames, playerName });
    if (!elig.eligible) continue;
    if (elig.score > bestApproachScore) {
      bestApproachScore = elig.score;
      bestApproach = {
        npc: q.npc,
        kind: "approach",
        reason: elig.reason ? `${q.action}（${elig.reason}）` : q.action,
        location: String(card["位置"] || "").trim(),
        sceneMode: sceneCtx.mode,
        doorLocked: sceneCtx.doorLocked,
        dramaticTag: elig.tag,
        reunion: buildReunionDeltaSummary(chatState, q.npc, safeFloor)
      };
    }
  }
  if (bestApproach) return bestApproach;

  // 4. Long-away reunion candidate (screened by scene eligibility; open mode requires fit score >= 2)
  let bestReunion = null;
  let bestScore = -1;
  for (const [name, card] of Object.entries(chatState.npcs || {})) {
    if (!isEligible(name) || !passesCooldown(name)) continue;
    if (BUSY_OR_UNREACHABLE_RE.test(`${card["当前在做"] || ""}${card["当前状态"] || ""}`)) continue;
    const reunion = buildReunionDeltaSummary(chatState, name, safeFloor);
    if (!reunion || !reunion.lines.length) continue;
    if (reunion.floorsGap < cfg.longAwayFloors && reunion.daysGap < (cfg.longAwayDays || 2)) continue;
    const elig = checkNpcSceneEligibility(chatState, name, card, sceneCtx, { inSceneNames, playerName });
    if (!elig.eligible) continue;
    if (sceneCtx.mode === "open" && elig.score < 2) continue;
    const score = elig.score * 4 + reunion.daysGap * 3 + Math.min(20, reunion.floorsGap);
    if (score > bestScore) {
      bestScore = score;
      bestReunion = {
        npc: name,
        kind: "reunion",
        reason: elig.reason ? `${elig.tag ? "戏剧重逢" : "久别重逢"} · ${elig.reason}` : "久别自然重逢",
        location: String(card["位置"] || "").trim(),
        sceneMode: sceneCtx.mode,
        doorLocked: sceneCtx.doorLocked,
        dramaticTag: elig.tag,
        reunion
      };
    }
  }
  return bestReunion;
}

/**
 * Lightweight 0-extra-request World Trends (public events / lockdowns / weather / festivals).
 */
export function upsertWorldTrend(chatState, { location = "", content = "", scope = "公开", storyTime = "" }) {
  const cleanContent = String(content || "").trim();
  if (!cleanContent || cleanContent.length < 4) return null;
  if (!Array.isArray(chatState.world.trends)) chatState.world.trends = [];
  const loc = String(location || "全域").trim();
  const dup = chatState.world.trends.find(
    (t) => t.status === "active" && t.content === cleanContent && t.location === loc
  );
  if (dup) return dup;

  const trend = {
    id: `tr_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
    location: loc,
    content: cleanContent,
    scope: scope === "传闻" ? "传闻" : "公开",
    status: "active",
    storyTime: String(storyTime || chatState.storyTime || ""),
    createdAt: Date.now()
  };
  chatState.world.trends.unshift(trend);

  // Keep at most MAX_WORLD_TRENDS active trends + 5 settled history
  const active = chatState.world.trends.filter((t) => t.status === "active").slice(0, MAX_WORLD_TRENDS);
  const settled = chatState.world.trends.filter((t) => t.status !== "active").slice(0, 5);
  chatState.world.trends = [...active, ...settled];
  return trend;
}

export function formatActiveWorldTrends(chatState) {
  const active = (chatState?.world?.trends || []).filter((t) => t && t.status === "active");
  if (!active.length) return "";
  return active
    .map((t) => `- [${t.scope || "公开"}·${t.location || "全域"}] ${t.content}${t.storyTime ? `（${t.storyTime}）` : ""}`)
    .join("\n");
}

/**
 * Build a strictly isolated packet for a single NPC (only their own card + their own known facts!).
 * Off-stage NPCs NEVER receive latest story text involving the player.
 */
export function buildIsolatedNpcPacket(chatState, npcName, latestReply, isInScene) {
  const card = chatState.npcs?.[npcName];
  if (!card) return null;
  const myKnows = (chatState.world.ledger.knows || [])
    .filter((k) => k.npc === npcName && k.status !== "done")
    .slice(-10)
    .map((k) => `[${k.source === "rumor" ? "听闻" : "已知"}] ${k.fact}`);

  const lines = [
    `你现在只负责推演角色「${npcName}」的幕后生活。严格遵守防全知：你只能依据下方该角色自己的档案与已知信息推演，严禁知晓其他角色或主角未告知的事。`,
    `【角色档案】${JSON.stringify(card)}`,
    myKnows.length ? `【该角色已知信息】\n${myKnows.join("\n")}` : "【该角色已知信息】（暂无额外传闻）"
  ];
  if (chatState.storyTime) lines.push(`【当前剧情时间】${chatState.storyTime}`);
  if (isInScene && latestReply) {
    lines.push(`【该角色在场的最新正文】\n${latestReply}`);
  } else {
    lines.push("【状态说明】该角色本轮未与主角同场景，请仅根据其自身日程、心事与目标自然推进幕后生活。");
  }
  lines.push(
    '只输出严格 JSON（不含 Markdown 围栏外的文字）：{"位置":"...","当前在做":"...","当前状态":"...","心事":"...","接下来想做":"...","近期关键事件":"..."}'
  );
  return lines.join("\n\n");
}

/**
 * Run isolated per-NPC updates with strict max cap, skipping deceased NPCs, staggered slightly to reduce 429 bursts.
 */
export async function runIsolatedNpcUpdates(host, chatState, settings, latestReply, opts = {}) {
  const maxNpcs = Math.max(1, Math.min(6, Number(settings.livingWorld?.isolatedMaxNpcs) || 3));
  const inScene = detectInSceneNpcs(latestReply, chatState.npcs);
  const candidates = Object.keys(chatState.npcs || {}).filter(
    (name) => chatState.npcs[name]?.tracked !== false && !isDeceased(chatState, name)
  );
  if (!candidates.length) return { updated: [], totalTokens: 0 };

  // Prioritize in-scene NPCs first, then remaining tracked NPCs up to maxNpcs
  const ordered = [
    ...inScene.filter((n) => candidates.includes(n)),
    ...candidates.filter((n) => !inScene.includes(n))
  ].slice(0, maxNpcs);

  const updated = [];
  let totalTokens = 0;

  const tasks = ordered.map(async (name, idx) => {
    if (idx > 0) await new Promise((r) => setTimeout(r, idx * 250));
    const isIn = inScene.includes(name);
    const packet = buildIsolatedNpcPacket(chatState, name, latestReply, isIn);
    if (!packet) return;

    const res = await callSubApi(
      host,
      settings,
      [
        { role: "system", content: "你是严格的防全知单角色幕后状态更新器。只输出合法 JSON 对象。" },
        { role: "user", content: packet }
      ],
      { kind: `isolated:${name}`, budget: opts.budget, maxTokens: 700, cardChars: JSON.stringify(chatState.npcs[name]).length }
    );
    totalTokens += res.tokens || 0;
    if (!res.ok) return;

    const parsed = parseJsonRobust(res.text);
    if (!parsed.ok || !parsed.data || typeof parsed.data !== "object") return;
    const patch = parsed.data[name] && typeof parsed.data[name] === "object" ? parsed.data[name] : parsed.data;
    const card = chatState.npcs[name];
    if (!card) return;

    for (const k of ["位置", "当前在做", "当前状态", "生活状态", "心事", "当前目标", "接下来想做", "近期关键事件"]) {
      if (typeof patch[k] === "string" && patch[k].trim()) {
        card[k] = patch[k].trim();
      }
    }
    updated.push(name);
  });

  await Promise.all(tasks);
  return { updated, totalTokens };
}

/**
 * Compose the concise living-world prompt injection for the main model via ST setExtensionPrompt.
 * Supports:
 * - Native fallback NPC table when worldbook write is off / unavailable
 * - Anti-resurrection + delayed reveal + scene traces
 * - Public world trends (excludes rumors)
 * - In-scene info-gap boundary + active approach queue
 */
export function buildMainPromptInjection(chatState, settings, recentText = "", opts = {}) {
  if (!settings.enabled) return "";
  const sections = [];

  if (opts.includeNpcTable) {
    const rawTable = formatWorldbookEntry(chatState, settings);
    const cleanTable = rawTable.replace(KEYS.WORLDBOOK_MARKER, "").trim();
    if (cleanTable) sections.push(cleanTable);
  }

  if (settings.livingWorld?.enabled) {
    const clockBlock = buildClockMainDirectives(chatState);
    if (clockBlock) sections.push(clockBlock);

    if (settings.livingWorld?.worldTrendsEnabled !== false) {
      const publicTrends = (chatState.world.trends || [])
        .filter((t) => t && t.status === "active" && t.scope !== "传闻")
        .slice(0, 3);
      if (publicTrends.length) {
        sections.push(
          "【当前世界公开局势（供主剧情保持环境一致，勿强行刷屏）】\n" +
            publicTrends.map((t) => `- [${t.location || "全域"}] ${t.content}`).join("\n")
        );
      }
    }

    const inScene = detectInSceneNpcs(extractNarrativeForPresence(recentText), chatState.npcs);
    if (!opts.splitStage && settings.livingWorld?.secretScriptEnabled !== false && inScene.length) {
      const secretLines = [];
      for (const name of inScene) {
        const card = chatState.npcs?.[name];
        if (!card || card.tracked === false || isDeceased(chatState, name)) continue;
        const plan = String(card["藏起来的打算"] || "").trim();
        if (!plan || /^(无|没有|暂无|已清空|已解决)$/i.test(plan)) continue;
        secretLines.push(`- ${name}：${plan}`);
        if (secretLines.length >= 3) break;
      }
      if (secretLines.length) {
        sections.push(
          "【在场 NPC 的暗中意图（演员暗剧本·只演行动不剧透）】\n" +
            "（仅作在场角色行动动机：1.不抢戏，顺当前节奏演；2.严禁旁白直白泄底，只用微表情、借口、顺路举动或试探表露；3.一旦剧情出现自然契机如路过相关地点或提及相关物事，即可顺势展开行动。）\n" +
            secretLines.join("\n")
        );
      }
    }

    const onSceneKnows = (chatState.world.ledger.knows || []).filter(
      (k) => inScene.includes(k.npc) && k.status !== "done" && !isDeceased(chatState, k.npc)
    );
    if (onSceneKnows.length) {
      sections.push(
        "【在场 NPC 的信息边界（仅以下为其真实已知，未提及的幕后情报严禁全知）】\n" +
          onSceneKnows
            .slice(-8)
            .map((k) => {
              const srcLabel = k.source === "rumor" ? "听闻" : k.source === "peer" ? "私下交集" : "亲见";
              return `- ${k.npc}（${srcLabel}）：${k.fact}`;
            })
            .join("\n")
      );
    }

    if (!opts.splitStage) {
      const pendingQueue = (chatState.world.queue || []).filter(
        (q) => q.status === "pending" && !isDeceased(chatState, q.npc)
      );
      if (pendingQueue.length) {
        sections.push(
          "【可能自然触发的主动偶遇 / 来访（若剧情节奏合适可自然安排，勿生硬打断）】\n" +
            pendingQueue.slice(0, 3).map((q) => `- ${q.npc}：${q.action}`).join("\n")
        );
      }
    }

    const friction = settings.livingWorld?.worldFriction || "gentle";
    if (friction === "realistic") {
      sections.push(
        "【世界真实度准则（写实）】在场 NPC 严格按自身利益、急事、防备与私人算计行事：冲突时自然推迟、婉拒、提条件、隐瞒半截信息或暗中试探，严禁无条件迁就或洗白。"
      );
    } else if (friction === "hardcore") {
      sections.push(
        "【世界真实度准则（硬核）】严禁无条件顺从主角：NPC 按自身利害、算计、戒备、伤病与成本果断拒绝、欺瞒、反制或设局；机会窗口与约定过期不候，主角的选择与疏忽必有对等代价。"
      );
    }
  }

  if (!sections.length) return "";
  return `<npc_life_parallel>\n${sections.join("\n\n")}\n</npc_life_parallel>`;
}

/**
 * Build the compact depth=1 immediate stage channel:
 * - Explicitly subordinate to player OOC instructions, but higher than default AI "nice-guy" inertia
 * - Includes: returning-NPC reunion deltas, anti-repeat guarded secret scripts, and <= 1 encounter candidate.
 */
export function buildStagePromptInjection(chatState, settings, context = {}) {
  if (!settings?.enabled || !settings?.livingWorld?.enabled || settings.livingWorld?.stageInjectEnabled === false) {
    return "";
  }
  const recentReply = String(context.recentReply || "");
  const latestUserText = String(context.latestUserText || "");
  const currentFloor = Number.isFinite(Number(context.currentFloor)) ? Number(context.currentFloor) : 0;
  const playerName = String(context.playerName || "");
  const isContinue = Boolean(context.isContinue);

  const narrativeRecent = extractNarrativeForPresence(recentReply);
  const combinedPresenceText = [narrativeRecent, latestUserText].filter(Boolean).join("\n");
  const inScene = detectInSceneNpcs(combinedPresenceText, chatState.npcs).filter(
    (n) => !isDeceased(chatState, n)
  );
  const meta = ensureEncounterMeta(chatState);
  const hasOoc = detectExplicitOoc(latestUserText);

  // 1. Returning-NPC reunion deltas (player just mentioned/approached an NPC who was away >= 3 floors or >= 1 day)
  const returningLines = [];
  if (latestUserText) {
    const userMentioned = detectInSceneNpcs(latestUserText, chatState.npcs).filter(
      (n) => !isDeceased(chatState, n)
    );
    for (const name of userMentioned) {
      const reunion = buildReunionDeltaSummary(chatState, name, currentFloor);
      if (reunion && reunion.hasGap && (reunion.daysGap >= 1 || reunion.floorsGap >= 3) && reunion.compactText) {
        returningLines.push(`- ${name}：${reunion.compactText}`);
        if (returningLines.length >= 2) break;
      }
    }
  }

  // 2. In-scene secret scripts with anti-repeat circuit breaker (suppressed after >= 3 unchanged in-scene turns)
  const secretLines = [];
  if (settings.livingWorld?.secretScriptEnabled !== false && inScene.length) {
    for (const name of inScene) {
      const card = chatState.npcs?.[name];
      if (!card || card.tracked === false || isDeceased(chatState, name)) continue;
      const plan = String(card["藏起来的打算"] || "").trim();
      if (!plan || /^(无|没有|暂无|已清空|已解决)$/i.test(plan)) continue;
      const rep = meta.secretRepeat?.[name];
      if (rep && rep.hash === fastHash(plan) && rep.count >= 3) continue;
      secretLines.push(`- ${name}：${plan}`);
      if (secretLines.length >= 3) break;
    }
  }

  // 2.5 One-shot Depth=1 aftermath ripple hook for unsurfaced off-stage interactions of in-scene NPCs
  const interactionRippleLines = [];
  if (!isContinue && settings.livingWorld?.npcInteractionsEnabled !== false && inScene.length) {
    const interactions = Array.isArray(chatState.world?.interactions) ? chatState.world.interactions : [];
    for (const name of inScene) {
      const card = chatState.npcs?.[name];
      if (!card || card.tracked === false || isDeceased(chatState, name)) continue;
      const ix = interactions.find(
        (it) =>
          it &&
          Array.isArray(it.npcs) &&
          it.npcs.includes(name) &&
          !(Array.isArray(it.surfacedBy) && it.surfacedBy.includes(name)) &&
          it.summary
      );
      if (!ix) continue;
      const others = ix.npcs.filter((x) => x !== name);
      interactionRippleLines.push(
        `- ${name}（近期与${others.join("、")}发生[${ix.kind || "互动"}]${ix.location ? `@${ix.location}` : ""}）：${ix.summary}${ix.fallout ? `；留下余波：${ix.fallout}` : ""}`
      );
      if (interactionRippleLines.length >= 2) break;
    }
  }

  // 3. At most 1 encounter candidate (paused on OOC or continue generation)
  const encounter =
    !hasOoc && !isContinue
      ? selectBestEncounterCandidate(chatState, settings, {
          recentReply,
          latestUserText,
          inSceneNames: inScene,
          currentFloor,
          playerName
        })
      : null;

  if (!returningLines.length && !secretLines.length && !interactionRippleLines.length && !encounter) {
    return "";
  }

  const blocks = [
    "【本轮即时演出准则（低于 OOC，高于老好人惯性）】\n" +
      "1. 若玩家最新输入含 OOC 指令，无条件优先服从 OOC，本段让路。\n" +
      "2. 在场角色必须按自身真实意图与利益行事，严禁被主角光环洗白或无条件兜底。"
  ];

  if (returningLines.length) {
    blocks.push(
      "【重逢可见变化（自然带入细节，勿生硬报幕）】\n" + returningLines.join("\n")
    );
  }

  if (secretLines.length) {
    blocks.push(
      "【在场 NPC 暗中意图（演员暗剧本·分步演出勿自爆）】\n" +
        "（按「试探/铺垫 → 找空隙落子 → 曝光或收尾」分步推进；若眼下条件不熟则先掩饰、套话或故意藏半截信息，绝不当场无脑摊牌。）\n" +
        secretLines.join("\n")
    );
  }

  if (interactionRippleLines.length) {
    blocks.push(
      "【在场 NPC 近期场外互动余波（只露痕迹勿机械报幕）】\n" +
        "（以下为主角不在场时已发生的实事：严禁角色莫名其妙主动复述经过，请自然体现在随身物件变化、伤痕疲态、神色微妙或提及对方时的态度反差中，待主角留意或追问再顺势揭开。）\n" +
        interactionRippleLines.join("\n")
    );
  }

  if (encounter) {
    const deltaNote = encounter.reunion?.compactText ? `（${encounter.reunion.compactText}）` : "";
    if (encounter.kind === "homecoming") {
      blocks.push(
        "【回家 / 来访照面（请核对空间）】\n" +
          `- ${encounter.npc} 当前位于「${encounter.location}」${deltaNote}。若主角本轮确实回家/进门且节奏合适，请自然衔接照面；否则忽略。`
      );
    } else if (encounter.kind === "same_place") {
      blocks.push(
        "【潜在同地碰面（请核对空间）】\n" +
          `- ${encounter.npc} 当前位于「${encounter.location}」${deltaNote}。请核对主角此刻是否确实同处该地，若一致且非私密独处/激烈战斗中则自然擦肩碰面，否则忽略。`
      );
    } else if (encounter.dramaticTag === "dramatic") {
      const lockGuide = encounter.doorLocked
        ? "注意：房门已反锁，严禁穿墙瞬移！请按逻辑演成门把手突然被拧动、门外敲门/唤名或脚步声的悬念；若不合氛围请忽略。"
        : "仅当合乎房间归属、人设与当下张力时，可自然演成深夜来访、忘拿东西折返或推门撞破修罗场；若违和请忽略。";
      blocks.push(
        "【潜在戏剧切入（夜访 / 撞破修罗场候选 · 仅限合逻辑时采用）】\n" +
          `- ${encounter.npc}${encounter.location ? `（@${encounter.location}）` : ""}：${encounter.reason}${deltaNote ? `；近况看点：${deltaNote}` : ""}。${lockGuide}`
      );
    } else if (encounter.dramaticTag === "crisis") {
      blocks.push(
        "【潜在局势介入（增援 / 第三方搅局候选 · 请核对逻辑）】\n" +
          `- ${encounter.npc}${encounter.location ? `（@${encounter.location}）` : ""}：${encounter.reason}${deltaNote ? `；近况看点：${deltaNote}` : ""}。请核对其动机与距离是否合乎当下战局/潜行发展，合适再切入，否则忽略。`
      );
    } else {
      blocks.push(
        "【自然偶遇 / 来访候选（仅限合适契机，最多 1 位）】\n" +
          `- ${encounter.npc}${encounter.location ? `（@${encounter.location}）` : ""}：${encounter.reason}${deltaNote ? `；重逢看点：${deltaNote}` : ""}。请先判断该角色与当前剧情发展、地点及氛围是否自然契合；若不合时宜或节奏紧凑请直接忽略，绝不强行入场。`
      );
    }
  }

  return `<npc_life_stage>\n${blocks.join("\n\n")}\n</npc_life_stage>`;
}
