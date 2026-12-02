import { KEYS, MAX_ARCS, MAX_INTERACTIONS, MAX_QUEUE, MAX_RELATIONS, MAX_RUMORS, MAX_TERMINAL_LEDGER, MAX_WORLD_TRENDS, NPC_STANCES, NPC_TIERS } from "./constants.js";
import { callSubApi, parseJsonRobust } from "./api.js";
import { buildClockMainDirectives, isDeceased } from "./clocks.js";
import {
  computeTextSimilarity,
  detectExplicitOoc,
  detectInSceneNpcs,
  estimateStoryTimeGapMinutes,
  extractLocationAnchors,
  extractNarrativeForPresence,
  fastHash,
  matchNpcLocationCollision,
  parseElapsedDays,
  stripEjsTemplates,
  textMentionsNpc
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
  if (!Number.isSafeInteger(Number(em.lastInSceneFloor))) em.lastInSceneFloor = -1;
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
 * Update lastSeenFloor, lastSeenTime, leaveSnapshot, cooldowns, secretRepeat, bond/hostility/boss metrics, and surfaced interactions.
 * MUST ONLY be called from runUpdateTurn (never from read-only handleBeforeGeneration) so rollbacks stay clean.
 */
export function updatePresenceAndSnapshots(
  chatState,
  {
    inSceneNames = [],
    floorId = 0,
    storyTime = "",
    skipInteractionIds = [],
    narrativeText = "",
    latestUserText = "",
    settings = null
  } = {}
) {
  const meta = ensureEncounterMeta(chatState);
  const prevInSceneSet = new Set(meta.lastInScene || []);
  const inSceneSet = new Set(inSceneNames);
  const safeFloor = Number.isSafeInteger(Number(floorId)) ? Number(floorId) : 0;
  const curTime = String(storyTime || chatState.storyTime || "").trim();
  const skipIxSet = new Set(Array.isArray(skipInteractionIds) ? skipInteractionIds : []);

  const sceneText = [narrativeText, latestUserText].filter(Boolean).join("\n");
  const hasIntimateBeat = Boolean(sceneText && INTIMATE_INTERACT_RE.test(sceneText));
  const hasHostileBeat = Boolean(sceneText && HOSTILE_INTERACT_RE.test(sceneText));
  const playerCalledSet = new Set(latestUserText ? detectInSceneNpcs(latestUserText, chatState.npcs) : []);
  const freq = settings?.livingWorld?.encounterFrequency || "normal";
  const bossThreshold = (ENCOUNTER_FREQ_CFG[freq] || ENCOUNTER_FREQ_CFG.normal).bossThreshold || 36;

  let anyUninvitedArrival = false;
  let hostileMinionArrived = false;
  for (const [name, card] of Object.entries(chatState.npcs || {})) {
    if (!card || card.tracked === false || isDeceased(chatState, name)) continue;
    if (inSceneSet.has(name)) {
      const stance = resolveNpcStance(card);
      if (!prevInSceneSet.has(name)) {
        if (!playerCalledSet.has(name) && (prevInSceneSet.size > 0 || safeFloor >= 2)) {
          anyUninvitedArrival = true;
        }
        if (stance === "敌对" && !isBossAntagonist(card)) {
          hostileMinionArrived = true;
        }
      }
      card.lastSeenFloor = safeFloor;
      if (curTime) card.lastSeenTime = curTime;
      card.leaveSnapshot = buildLeaveSnapshot(card, safeFloor, curTime);
      delete card.seekingSinceFloor;
      meta.cooldowns[name] = safeFloor;
      if (meta.pinnedNpc === name) meta.pinnedNpc = "";

      if (hasIntimateBeat) {
        card.bondScore = Math.min(100, (Number(card.bondScore) || 0) + 10);
        card.intimateTurns = (Number(card.intimateTurns) || 0) + 1;
      } else if (hasHostileBeat) {
        card.hostilityScore = Math.min(100, (Number(card.hostilityScore) || 0) + 10);
      } else if (stance !== "敌对" && stance !== "戒备") {
        card.bondScore = Math.min(100, (Number(card.bondScore) || 0) + 4);
      }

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

  for (const [name, card] of Object.entries(chatState.npcs || {})) {
    if (!card || card.tracked === false || isDeceased(chatState, name) || inSceneSet.has(name)) continue;
    if (!isBossAntagonist(card)) continue;
    const prevPressure = Number(card.bossPressure) || 0;
    if (
      prevPressure >= bossThreshold &&
      (hostileMinionArrived ||
        (narrativeText && TROUBLE_CUE_RE.test(narrativeText)) ||
        (card.bossPeakFloor != null && safeFloor - card.bossPeakFloor >= 2))
    ) {
      card.bossPressure = Math.round(prevPressure * 0.25);
      card.bossLastDispatchFloor = safeFloor;
      delete card.bossPeakFloor;
    } else if (narrativeText && PROTAGONIST_RISE_RE.test(narrativeText)) {
      const touched = textMentionsNpc(narrativeText, name, card.aliases);
      const nextPressure = Math.min(100, prevPressure + (touched ? 20 : 12));
      card.bossPressure = nextPressure;
      if (nextPressure >= bossThreshold && card.bossPeakFloor == null) {
        card.bossPeakFloor = safeFloor;
      }
    } else if (narrativeText && PROTAGONIST_LOW_RE.test(narrativeText) && prevPressure > 0) {
      card.bossPressure = Math.max(0, prevPressure - 4);
    }
  }

  for (const [name, card] of Object.entries(chatState.npcs || {})) {
    if (!card || card.tracked === false || isDeceased(chatState, name) || inSceneSet.has(name)) continue;
    if (!isHighBondNpc(card) || isBossAntagonist(card)) continue;
    if (card.lastSeenFloor == null || safeFloor <= card.lastSeenFloor) continue;
    const awayTurns = Math.floor((safeFloor - card.lastSeenFloor) / 2);
    const wait = computeAffectionSeekTurns(name, card, freq);
    if (
      awayTurns >= wait.seekTurns &&
      card.seekingSinceFloor == null &&
      estimateSoftDistance(card, chatState.playerLocation || "", narrativeText, latestUserText) === "mid"
    ) {
      card.seekingSinceFloor = safeFloor;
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
  for (const arc of chatState.world?.arcs || []) {
    if (!arc || arc.status !== "done" || arc.surfacedOnStage) continue;
    if (inSceneSet.has(arc.npc) && (Number(arc.lastStepFloor) || -1) < safeFloor) {
      arc.surfacedOnStage = true;
    }
  }
  if (anyUninvitedArrival) {
    meta.lastGlobalEncounterFloor = safeFloor;
  }
  meta.lastInScene = Array.from(inSceneSet);
  meta.lastInSceneFloor = safeFloor;
  return meta;
}

const MEMORY_OR_DISTANT_MENTION_RE =
  /(想起|想到|听说|记得|提起|聊起|问起|打听|提及|谈起|谈及|讲起|见过.{0,8}吗|见到.{0,8}吗|不知.{0,4}怎么样|不知道.{0,4}怎么样|想念|远在|外地|出国)/;

/**
 * Authoritative in-scene NPC resolver:
 * Trusts fresh semantic `lastInScene` (even when empty `[]`) whenever updated for the current floor,
 * and falls back to stripped-narrative matching excluding faraway NPCs when not yet updated.
 */
export function resolveEffectiveInScene(
  chatState,
  recentReply = "",
  { latestUserText = "", currentFloor = null, includeUserMention = false } = {}
) {
  const npcs = chatState?.npcs || {};
  const meta = chatState?.world?.encounterMeta;
  const semFloor = Number(meta?.lastInSceneFloor);
  const hasFloor = Number.isSafeInteger(Number(currentFloor));
  const hasFreshSemantic =
    Number.isSafeInteger(semFloor) && semFloor >= 0 && (!hasFloor || Number(currentFloor) <= semFloor + 1);

  let base = [];
  if (hasFreshSemantic) {
    base = (Array.isArray(meta?.lastInScene) ? meta.lastInScene : []).filter(
      (n) => npcs[n]?.tracked !== false && !isDeceased(chatState, n)
    );
  } else {
    base = detectInSceneNpcs(extractNarrativeForPresence(recentReply), npcs).filter(
      (n) => !isDeceased(chatState, n) && !DISTANT_LOC_RE.test(String(npcs[n]?.["位置"] || ""))
    );
  }

  if (includeUserMention && latestUserText && !MEMORY_OR_DISTANT_MENTION_RE.test(latestUserText)) {
    const userMentioned = detectInSceneNpcs(latestUserText, npcs);
    for (const uName of userMentioned) {
      if (isDeceased(chatState, uName)) continue;
      if (DISTANT_LOC_RE.test(String(npcs[uName]?.["位置"] || ""))) continue;
      if (!base.includes(uName)) base.push(uName);
    }
  }
  return base;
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
    (it) =>
      it &&
      Array.isArray(it.npcs) &&
      it.npcs.includes(name) &&
      it.summary &&
      !(it.visibility === "oneway" && Array.isArray(it.awareNpcs) && it.awareNpcs.length && !it.awareNpcs.includes(name))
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

const ONEWAY_STEALTH_RE =
  /(偷听|偷窥|跟踪|盯梢|暗中观察|暗中监视|背地告密|偷偷潜入|暗中查探|未察觉|未被发现)/;
const MUTUAL_EXPOSED_RE =
  /(当场撞破|当场被发现|对质|正面冲突|被抓现行|撕破脸|反杀)/;

const RELATION_STRONG_TAGS = new Set(["结怨", "情敌", "亲属/同门", "上下级", "盟友", "掌握把柄", "暗中掌握/盯梢"]);

/**
 * Maintain lightweight long-term NPC-to-NPC relations (max MAX_RELATIONS pairs, rollback-safe).
 */
export function upsertNpcRelation(
  chatState,
  { npcs = [], tag = "关联", note = "", secretTo = "", clearSecret = false, floorId = -1, storyTime = "" } = {}
) {
  if (!chatState?.world) return null;
  if (!Array.isArray(chatState.world.relations)) chatState.world.relations = [];

  const uniqueNpcs = Array.from(
    new Set(
      (Array.isArray(npcs) ? npcs : [])
        .map((n) => String(n || "").trim())
        .filter((n) => n && chatState.npcs?.[n] && !isDeceased(chatState, n))
    )
  ).slice(0, 2);
  if (uniqueNpcs.length < 2) return null;

  const sig = [...uniqueNpcs].sort().join("|");
  const cleanTag = String(tag || "关联").trim().slice(0, 12) || "关联";
  const cleanNote = String(note || "").trim().slice(0, 160);
  const cleanSecret = String(secretTo || "").trim();
  const safeFloor = Number.isSafeInteger(Number(floorId)) ? Number(floorId) : -1;
  const curTime = String(storyTime || chatState.storyTime || "").trim();

  const existing = chatState.world.relations.find(
    (r) => r && Array.isArray(r.npcs) && [...r.npcs].sort().join("|") === sig
  );
  if (existing) {
    if (existing.tag === "戒备" && (cleanTag === "戒备" || cleanTag === "结怨")) {
      existing.tag = "结怨";
    } else if (cleanTag !== "关联" || !RELATION_STRONG_TAGS.has(existing.tag)) {
      existing.tag = cleanTag;
    }
    if (cleanNote) existing.note = cleanNote;
    if (cleanSecret) existing.secretTo = cleanSecret;
    else if (clearSecret) existing.secretTo = "";
    if (safeFloor >= 0) existing.updatedFloor = safeFloor;
    if (curTime) existing.storyTime = curTime;
    return existing;
  }

  const entry = {
    id: `rel_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
    npcs: uniqueNpcs,
    tag: cleanTag,
    note: cleanNote,
    secretTo: cleanSecret,
    updatedFloor: safeFloor,
    storyTime: curTime
  };
  chatState.world.relations.unshift(entry);
  if (chatState.world.relations.length > MAX_RELATIONS) {
    chatState.world.relations = chatState.world.relations.slice(0, MAX_RELATIONS);
  }
  return entry;
}

/**
 * Bootstrap obvious NPC-to-NPC relations ONLY from explicit text cues inside NPC cards (NEVER infers rivalry from bondScore).
 */
export function syncInitialRelationsFromCards(chatState, floorId = 0) {
  const entries = Object.entries(chatState?.npcs || {}).filter(
    ([name, c]) => c && c.tracked !== false && !isDeceased(chatState, name)
  );
  if (entries.length < 2) return 0;

  const existingSigs = new Set(
    (chatState.world?.relations || [])
      .filter((r) => r && Array.isArray(r.npcs) && r.npcs.length >= 2)
      .map((r) => [...r.npcs].sort().join("|"))
  );

  let added = 0;
  for (let i = 0; i < entries.length; i++) {
    const [aName, aCard] = entries[i];
    const aBlob = `${aCard["身份锚点"] || ""} ${aCard["心事"] || ""}`;
    if (!aBlob.trim()) continue;
    for (let j = i + 1; j < entries.length; j++) {
      const [bName, bCard] = entries[j];
      const sig = [aName, bName].sort().join("|");
      if (existingSigs.has(sig)) continue;
      const bBlob = `${bCard["身份锚点"] || ""} ${bCard["心事"] || ""}`;
      const aMentionsB = textMentionsNpc(aBlob, bName, bCard.aliases);
      const bMentionsA = textMentionsNpc(bBlob, aName, aCard.aliases);
      if (!aMentionsB && !bMentionsA) continue;

      const combined = `${aBlob} ${bBlob}`;
      let tag = "熟人";
      if (/(宿敌|死敌|仇敌|仇人|敌人|积怨|决裂)/.test(combined)) tag = "结怨";
      else if (/(情敌|争风吃醋)/.test(combined)) tag = "情敌";
      else if (/(师父|师姐|师妹|师兄|师弟|姐姐|妹妹|哥哥|弟弟|父亲|母亲|家人|同门)/.test(combined)) tag = "亲属/同门";
      else if (/(上司|手下|主子|效忠|听命|部下)/.test(combined)) tag = "上下级";
      else if (/(闺蜜|挚友|好友|死党|搭档|同伙|盟友)/.test(combined)) tag = "盟友";

      const noteSrc = aMentionsB ? aCard["身份锚点"] || aCard["心事"] : bCard["身份锚点"] || bCard["心事"];
      const res = upsertNpcRelation(chatState, {
        npcs: [aName, bName],
        tag,
        note: String(noteSrc || "").trim().slice(0, 60),
        floorId,
        storyTime: chatState.storyTime
      });
      if (res) {
        existingSigs.add(sig);
        added++;
      }
    }
  }
  return added;
}

/**
 * Record an off-stage NPC-to-NPC interaction (0 extra requests) with one-way stealth anti-omniscience & relation sync.
 */
export function upsertNpcInteraction(
  chatState,
  {
    kind = "",
    npcs = [],
    location = "",
    summary = "",
    fallout = "",
    rumor = "",
    storyTime = "",
    oneWay = false,
    awareNpcs = null,
    floorId = -1
  } = {}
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
  const blob = `${cleanSummary} ${cleanFallout}`;
  const isOneWay =
    Boolean(oneWay) ||
    /^(暗中|偷听|跟踪|盯梢|窥伺)$/.test(cleanKind) ||
    (ONEWAY_STEALTH_RE.test(blob) && !MUTUAL_EXPOSED_RE.test(blob));

  const resolvedAware = Array.isArray(awareNpcs)
    ? awareNpcs.map((n) => String(n || "").trim()).filter((n) => uniqueNpcs.includes(n))
    : [];
  const awareList = isOneWay ? (resolvedAware.length ? resolvedAware : [uniqueNpcs[0]]) : uniqueNpcs;

  const entry = {
    id: `ix_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
    kind: cleanKind,
    npcs: uniqueNpcs,
    location: loc,
    summary: cleanSummary,
    fallout: cleanFallout,
    surfacedBy: [],
    visibility: isOneWay ? "oneway" : "mutual",
    awareNpcs: awareList,
    storyTime: String(storyTime || chatState.storyTime || "").trim(),
    createdAt: Date.now()
  };
  chatState.world.interactions.unshift(entry);
  if (chatState.world.interactions.length > MAX_INTERACTIONS) {
    chatState.world.interactions = chatState.world.interactions.slice(0, MAX_INTERACTIONS);
  }

  for (const name of awareList) {
    const others = uniqueNpcs.filter((x) => x !== name);
    recordKnows(chatState, {
      npc: name,
      fact: `[${loc || "私下"}·${cleanKind}${isOneWay ? "(暗中)" : ""}] 对${others.join("、")}：${cleanSummary}${cleanFallout ? `（余波：${cleanFallout}）` : ""}`,
      source: "peer",
      storyTime: entry.storyTime
    });
  }

  let relTag = "关联";
  if (isOneWay) relTag = "暗中掌握/盯梢";
  else if (/^(争执|暗算)$/.test(cleanKind)) relTag = "结怨";
  else if (cleanKind === "撞破") relTag = "掌握把柄";
  else if (/^(合作|结盟)$/.test(cleanKind)) relTag = "盟友";
  else if (/^(求助|赠物)$/.test(cleanKind)) relTag = "人情";
  else if (cleanKind === "交易") relTag = "交易往来";

  upsertNpcRelation(chatState, {
    npcs: uniqueNpcs.slice(0, 2),
    tag: relTag,
    note: cleanFallout || cleanSummary.slice(0, 60),
    secretTo: isOneWay ? awareList[0] : "",
    clearSecret: !isOneWay,
    floorId,
    storyTime: entry.storyTime
  });

  const cleanRumor = String(rumor || "").trim();
  if (cleanRumor) {
    pushRumor(chatState, {
      originNpc: awareList[0] || uniqueNpcs[0],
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
    longAwayFloors: 24,
    longAwayDays: 4,
    cooldownFloors: 26,
    globalMinFloors: 20,
    globalMaxFloors: 30,
    affectionRange: { clingy: [2, 5], warm: [5, 8], restrained: [7, 11] },
    bossThreshold: 48
  },
  normal: {
    minLeaveFloors: 4,
    longAwayFloors: 16,
    longAwayDays: 2,
    cooldownFloors: 18,
    globalMinFloors: 14,
    globalMaxFloors: 22,
    affectionRange: { clingy: [1, 3], warm: [3, 6], restrained: [5, 9] },
    bossThreshold: 36
  },
  high: {
    minLeaveFloors: 2,
    longAwayFloors: 10,
    longAwayDays: 1,
    cooldownFloors: 10,
    globalMinFloors: 8,
    globalMaxFloors: 14,
    affectionRange: { clingy: [1, 2], warm: [2, 4], restrained: [3, 6] },
    bossThreshold: 24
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
  /(夜访|半夜|深夜|偷溜|敲门|查岗|盯梢|跟踪|监视|嫉妒|吃醋|占有|怀疑|去房间|去卧室|找进房|摸进|刺杀|潜入|夜袭)/;
const CRISIS_MOTIVE_RE = /(救|援|埋伏|偷袭|跟踪|盯梢|赶来|支援|背叛|截杀|增援|解围|接应)/;
const OPEN_TRANSITION_RE =
  /(出门|走在|街上|路上|路过|前往|逛|茶楼|酒馆|商场|咖啡|公园|大厅|走廊|车站|食堂|集市|市集|散步|买|办事|离开|下楼|转场|次日|第二天|清晨|午后|傍晚)/;
const ACTIVE_PUBLIC_RE = /(走|逛|买|喝|吃|办|送|等|找|谈|查|巡|路过|外出|出门|采买|打听)/;
const INTIMATE_INTERACT_RE =
  /(亲吻|拥抱|相拥|怀里|抱紧|牵手|十指相扣|贴近|缠绵|依偎|靠在怀里|耳鬓厮磨|同床|亲昵|轻吻|吻了|吻住|爱抚|心疼|撒娇|告白|爱意|温存|同眠|喘息|脖颈|锁骨|发软|失神|沦陷|臣服|抵在|压在|体温|贴紧|轻颤|余韵|渴求|纠缠)/;
const HOSTILE_INTERACT_RE =
  /(交手|拔刀|挥剑|攻击|刺杀|偷袭|威胁|逼问|冷笑|嘲讽|背叛|出卖|敌意|杀意|打斗|厮杀|结仇|抢夺|截杀|翻脸|下毒|陷阱|追杀|恶狠狠|怒斥|挑衅)/;
const PROTAGONIST_RISE_RE =
  /(突破|晋级|升级|大胜|击败|斩杀|击退|扬名|闻名|声名|封赏|夺得|拿下|宝物|秘籍|立功|建功|扩张|掌控|接管|结盟|获胜|大获全胜|风头|轰动|赏金|通缉|打脸|洗劫|端了|灭了|声威|崛起)/;
const PROTAGONIST_LOW_RE = /(重伤|落魄|逃亡|躲藏|隐藏行迹|低调|蛰伏|狼狈|逃跑|败退)/;
const TROUBLE_CUE_RE =
  /(手下|杂兵|眼线|杀手|堵路|找麻烦|挑衅|埋伏|伏击|试探|来者不善|拦住|黑衣|爪牙|帮众|教众|警告|刺客|盯梢)/;
const CLOSE_BOND_ANCHOR_RE =
  /(恋人|伴侣|妻子|太太|老婆|丈夫|老公|未婚妻|女友|男友|爱人|暗恋|爱慕|倾心|青梅竹马|同居|共住|心悦|贴身|知己)/;
const CLINGY_TEMPER_RE = /(粘人|黏人|占有|病娇|直球|撒娇|依赖|患得患失|热切|吃醋|离不开|渴求|彻底沦陷)/;
const RESTRAINED_TEMPER_RE = /(傲娇|高冷|清冷|克制|嘴硬|矜持|骄傲|隐忍|宿敌|厌恶|戒备|圣洁|羞耻|挣扎|抗拒|冷漠|疏离)/;
const HOSTILE_CARD_RE = /(敌人|反派|仇敌|宿敌|死敌|对头|追杀|复仇|敌意|杀意|除掉主角|报复主角|暗杀|截杀|邪教|魔教|黑帮头目|反派首领)/;
const GUARDED_CARD_RE = /(戒备|算计|利益至上|利己|冷漠|势利|多疑|防备|精明|老谋深算|商贾|政敌|竞争对手)/;
const BOSS_ARCHETYPE_RE =
  /(首领|教主|帮主|宗主|魔王|城主|家主|头目|领主|幕后|boss|大反派|总坛|总部|老巢|魔宫|王座|掌门|寨主|党魁|会长|统领|元帅|大将)/i;
const ACTIVE_HUNTER_RE = /(追杀|复仇|报复|截杀|暗杀|除掉|找麻烦|堵路|猎杀|赏金|盯梢|追捕|讨债|雪恨|清算)/;
const SEEKING_TRAVEL_RE = /(出发|动身|出门|赶往|赶来|寻找|找主角|寻人|去见|去找|打听.{0,6}下落|在路上|往.{0,6}赶去)/;

export function computeEffectiveBond(card) {
  if (!card || typeof card !== "object") return 0;
  const base = Number(card.bondScore) || 0;
  const anchorBonus = CLOSE_BOND_ANCHOR_RE.test(String(card["身份锚点"] || "")) ? 16 : 0;
  return Math.min(100, base + anchorBonus);
}

export function isHighBondNpc(card) {
  if (!card || typeof card !== "object") return false;
  return (
    card["对主角立场"] === "亲密" ||
    computeEffectiveBond(card) >= 24 ||
    (Number(card.intimateTurns) || 0) >= 2
  );
}

export function classifyBondTemperament(card) {
  const blob = `${card?.["身份锚点"] || ""} ${card?.["心事"] || ""} ${card?.["当前状态"] || ""}`;
  if (CLINGY_TEMPER_RE.test(blob)) return "clingy";
  if (RESTRAINED_TEMPER_RE.test(blob)) return "restrained";
  return "warm";
}

export function resolveNpcStance(card) {
  if (!card || typeof card !== "object") return "中立";
  if (NPC_STANCES.includes(card["对主角立场"])) return card["对主角立场"];
  const h = Number(card.hostilityScore) || 0;
  const b = computeEffectiveBond(card);
  const it = Number(card.intimateTurns) || 0;
  const blob = `${card["身份锚点"] || ""} ${card["心事"] || ""} ${card["藏起来的打算"] || ""} ${card["当前目标"] || ""}`;
  if ((h >= 20 || HOSTILE_CARD_RE.test(blob)) && b < h + 16 && it < 3) return "敌对";
  if (GUARDED_CARD_RE.test(blob) && b < 20 && it < 2) return "戒备";
  if (isHighBondNpc(card)) return "亲密";
  return "中立";
}

export function isBossAntagonist(card) {
  if (!card || typeof card !== "object") return false;
  if (resolveNpcStance(card) !== "敌对") return false;
  const ownAnchor = String(card["身份锚点"] || "").replace(
    /(?:听命于?|效忠于?|追随|隶属于?|奉命于?|受命于?)[\u4e00-\u9fffa-zA-Z0-9]{1,14}(?:的|之)?/g,
    ""
  );
  const blob = `${ownAnchor} ${card["位置"] || ""} ${card["当前目标"] || ""}`;
  return BOSS_ARCHETYPE_RE.test(blob);
}

/**
 * Compute deterministic Swipe-safe per-separation random wait turns based on NPC temperament & frequency tier.
 */
export function computeAffectionSeekTurns(name, card, freq = "normal") {
  const cfg = ENCOUNTER_FREQ_CFG[freq] || ENCOUNTER_FREQ_CFG.normal;
  const temper = classifyBondTemperament(card);
  const [minT, maxT] = cfg.affectionRange?.[temper] || [3, 6];
  const span = maxT - minT + 1;
  const seed = `${name}|${card?.lastSeenFloor ?? -1}|${temper}|${freq}`;
  const num = parseInt(fastHash(seed), 36);
  const seekTurns = span <= 1 ? minT : minT + (Number.isFinite(num) ? Math.abs(num) % span : 0);
  return {
    temperament: temper,
    minTurns: minT,
    maxTurns: maxT,
    seekTurns,
    phase1Turns: Math.max(1, Math.floor(seekTurns / 2))
  };
}

/**
 * 3-tier soft spatial distance ("near" | "mid" | "far") to avoid off-stage teleporting without locking up encounters.
 */
export function estimateSoftDistance(card, playerLocation = "", recentReply = "", latestUserText = "") {
  const npcLoc = String(card?.["位置"] || "").trim();
  const busyBlob = `${card?.["当前在做"] || ""}${card?.["当前状态"] || ""}`;
  if (DISTANT_LOC_RE.test(npcLoc) || BUSY_OR_UNREACHABLE_RE.test(busyBlob)) return "far";
  const cleanPlayerLoc = String(playerLocation || "").trim();
  if (!cleanPlayerLoc || !npcLoc) return "near";
  if (/(主角|同居|共住|同院|隔壁|楼下|楼上|家门口|家中|家里)/.test(npcLoc)) return "near";
  if (matchNpcLocationCollision("", card, recentReply, latestUserText, "", cleanPlayerLoc).matched) return "near";
  const npcAnchors = extractLocationAnchors(npcLoc);
  const pAnchors = extractLocationAnchors(cleanPlayerLoc);
  if (npcAnchors.some((a) => pAnchors.includes(a)) || npcLoc.includes(cleanPlayerLoc) || cleanPlayerLoc.includes(npcLoc)) {
    return "near";
  }
  return "mid";
}

/**
 * Strictly anti-omniscient off-stage emotional & travel nudges for high-bond NPCs (NEVER leaks playerLocation or companions).
 */
export function formatHighBondOffstageHints(chatState, currentFloor = 0, settings = null, inSceneNames = [], opts = {}) {
  const freq = settings?.livingWorld?.encounterFrequency || "normal";
  if (freq === "off") return "";
  const inSceneSet = new Set(inSceneNames || []);
  const skipSet = new Set(Array.isArray(opts?.skipNpcs) ? opts.skipNpcs : []);
  const safeFloor = Number.isFinite(Number(currentFloor)) ? Number(currentFloor) : 0;

  const entries = [];
  for (const [name, card] of Object.entries(chatState?.npcs || {})) {
    if (!card || card.tracked === false || isDeceased(chatState, name) || inSceneSet.has(name) || skipSet.has(name)) {
      continue;
    }
    if (!isHighBondNpc(card) || isBossAntagonist(card)) continue;
    const stance = resolveNpcStance(card);
    if (stance === "敌对" && (Number(card.intimateTurns) || 0) < 2) continue;
    if (card.lastSeenFloor == null || safeFloor <= card.lastSeenFloor) continue;
    if (BUSY_OR_UNREACHABLE_RE.test(`${card["当前在做"] || ""}${card["当前状态"] || ""}`)) continue;
    if (DISTANT_LOC_RE.test(String(card["位置"] || ""))) continue;

    const awayTurns = Math.floor((safeFloor - card.lastSeenFloor) / 2);
    const wait = computeAffectionSeekTurns(name, card, freq);
    if (awayTurns < wait.phase1Turns) continue;

    const temper = wait.temperament;
    const dist = estimateSoftDistance(card, chatState.playerLocation || "");
    const matureFidelity =
      (Number(card.intimateTurns) || 0) >= 2
        ? "（该角色在正文中与主角已频繁涉及亲密/纠缠互动：其独处等待时的私密心绪与私人举动请完全忠于自身性格、既有正文尺度与世界书基调由你自主决定，不必机械洁癖化；若无成人向基调则保持克制日常。）"
        : "";

    let hint = "";
    if (awayTurns >= wait.seekTurns) {
      if (dist === "mid") {
        hint =
          temper === "clingy"
            ? `${name}（与主角高亲密 · 粘人直球 · 距离较远待启程）：已离场约 ${awayTurns} 轮，等待耐性耗尽，请在本轮将她的「当前在做 / 位置 / 接下来想做」自然推进为收拾出门、动身寻找或四处打听主角动向（严禁剧透主角此刻具体所在）。`
            : temper === "restrained"
              ? `${name}（深藏牵挂 · 克制嘴硬型 · 距离较远待启程）：已离场约 ${awayTurns} 轮，终于按捺不住，请将她本轮的「当前在做 / 位置 / 接下来想做」推进为找个蹩脚由头动身走出原处、沿路寻找或暗中探看主角方向（严禁透露主角实际位置）。`
              : `${name}（与主角高亲密 · 温和型 · 距离较远待启程）：已离场约 ${awayTurns} 轮，惦记日深，请将她本轮的「当前在做 / 位置 / 接下来想做」推进为忙完手头事出门动身去寻找主角、看看主角在干什么（严禁剧透主角行踪）。`;
      } else {
        hint =
          temper === "clingy"
            ? `${name}（与主角高亲密 · 粘人直球）：已单独离场约 ${awayTurns} 轮，思念焦躁已藏不住，随时准备直接找去见主角、看看主角在干什么（严禁提前知晓主角身在何处）。`
            : temper === "restrained"
              ? `${name}（与主角亲密或有过深度纠缠 · 克制嘴硬型）：已离场约 ${awayTurns} 轮，虽嘴上或人设强作矜持，却频频走神压不住念头，正盘算找借口去暗中瞧一眼主角近况（严禁剧透主角行踪）。`
              : `${name}（与主角高亲密 · 温和型）：已离场约 ${awayTurns} 轮，心里越来越惦记，打算忙完眼下事就找机会顺路去见主角、看看主角在干什么（严禁提前知晓主角所在）。`;
      }
    } else {
      const midTurns = Math.max(wait.phase1Turns + 1, Math.ceil((wait.phase1Turns + wait.seekTurns) / 2));
      const isMidPrep = awayTurns >= midTurns && wait.seekTurns > wait.phase1Turns + 1;
      if (isMidPrep) {
        hint =
          temper === "clingy"
            ? `${name}（牵挂主角 · 粘人型中段）：离开约 ${awayTurns} 轮，耐性渐消，请写出一个具体消遣或小动作（挑想送的小物、收拾仪表、忍着不联系又忍不住打听近况等，勿干坐发呆）。${matureFidelity}`
            : temper === "restrained"
              ? `${name}（深藏牵挂 · 克制型中段）：离开约 ${awayTurns} 轮，面上照常办事却开始暗中替见主角找体面借口或悄悄备好相关物事（勿重复空想）。${matureFidelity}`
              : `${name}（牵挂主角 · 温和型中段）：离开约 ${awayTurns} 轮，手头事渐入尾声，顺手替主角准备点小物或暗自留意能顺路碰面的去处。${matureFidelity}`;
      } else {
        hint =
          temper === "clingy"
            ? `${name}（牵挂主角 · 粘人型初段）：离开主角约 ${awayTurns} 轮，刚分开还带着余韵与焦躁，独处反应请贴合性格与既有剧情自然演绎。${matureFidelity}`
            : temper === "restrained"
              ? `${name}（深藏牵挂 · 克制型初段）：离开主角约 ${awayTurns} 轮，表面仍极力维持镇定矜持，却总在闲暇时分心想起主角、暗自压着心绪。${matureFidelity}`
              : `${name}（牵挂主角 · 温和型初段）：离开主角约 ${awayTurns} 轮，忙自己日常的间隙会轻微走神想起主角。${matureFidelity}`;
      }
    }
    entries.push({ score: computeEffectiveBond(card) + awayTurns * 2, line: `- ${hint}` });
  }

  entries.sort((a, b) => b.score - a.score);
  return entries
    .slice(0, 3)
    .map((x) => x.line)
    .join("\n");
}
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
    const stance = resolveNpcStance(card);
    const isHighBond = !DISTANT_LOC_RE.test(loc) && isHighBondNpc(card) && stance !== "敌对";

    if (hasInSceneTie || fit.hasDramaticIx) {
      return {
        eligible: true,
        score: fit.score + 12,
        tag: "dramatic",
        reason: fit.reasons[0] ? `${fit.reasons[0]}（修罗场契机）` : "与在场对象有关联（修罗场契机）"
      };
    }
    if (isSharedHome || hasPrivateMotive || isHighBond) {
      return {
        eligible: true,
        score: fit.score + 10,
        tag: "dramatic",
        reason: isSharedHome
          ? "同住/伴侣夜访或折返契机"
          : hasPrivateMotive
            ? "暗藏夜访或查岗意图"
            : "与主角亲密牵挂，深夜来访或偷偷探看契机"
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
 * Select at most ONE natural encounter candidate with cooldowns, stance/temperament/boss logic, and scene-aware eligibility screening.
 * Priority: 1) Manual pinnedNpc -> 2) Homecoming / Same-place / Same-area collision -> 3) Approach queue -> 3.5) High-bond seeking -> 3.6) Boss dispatch -> 3.7) Hostile stalk -> 4) Long-away reunion.
 */
export function selectBestEncounterCandidate(
  chatState,
  settings,
  { recentReply = "", latestUserText = "", inSceneNames = [], currentFloor = 0, playerName = "", playerLocation = "" } = {}
) {
  const meta = ensureEncounterMeta(chatState);
  const blockedSet = new Set(meta.blockedNpcs || []);
  const inSceneSet = new Set(inSceneNames);
  const freq = settings?.livingWorld?.encounterFrequency || "normal";
  const safeFloor = Number.isFinite(Number(currentFloor)) ? Number(currentFloor) : 0;
  const effectivePlayerLoc = String(playerLocation || chatState?.playerLocation || "").trim();

  const isEligible = (name) => {
    const card = chatState?.npcs?.[name];
    return Boolean(card && card.tracked !== false && !isDeceased(chatState, name) && !inSceneSet.has(name) && !blockedSet.has(name));
  };

  if (meta.pinnedNpc && isEligible(meta.pinnedNpc)) {
    const card = chatState.npcs[meta.pinnedNpc];
    return {
      npc: meta.pinnedNpc,
      kind: "pinned",
      stance: resolveNpcStance(card),
      reason: "已设为下轮优先偶遇",
      location: String(card["位置"] || "").trim(),
      reunion: buildReunionDeltaSummary(chatState, meta.pinnedNpc, safeFloor)
    };
  }

  if (freq === "off") return null;
  const cfg = ENCOUNTER_FREQ_CFG[freq] || ENCOUNTER_FREQ_CFG.normal;
  const sceneCtx = classifySceneContext(recentReply, latestUserText, inSceneNames);

  const passesMinLeave = (name, minLeave) => {
    const card = chatState.npcs?.[name];
    if (card?.lastSeenFloor != null) {
      if (safeFloor - card.lastSeenFloor < minLeave) return false;
    }
    return true;
  };

  const passesCooldown = (name, cooldownOverride = null) => {
    const reqCd = cooldownOverride != null ? cooldownOverride : cfg.cooldownFloors;
    const lastCd = meta.cooldowns?.[name];
    if (lastCd != null && safeFloor - lastCd < reqCd) return false;
    return passesMinLeave(name, cfg.minLeaveFloors);
  };

  // 2. Ownership-aware & area-fuzzy location collision (homecoming > same_place > same_area)
  let samePlaceHit = null;
  let sameAreaHit = null;
  for (const [name, card] of Object.entries(chatState.npcs || {})) {
    if (!isEligible(name)) continue;
    const col = matchNpcLocationCollision(name, card, recentReply, latestUserText, playerName, effectivePlayerLoc);
    if (!col.matched) continue;
    const stance = resolveNpcStance(card);
    if (col.kind === "homecoming") {
      if (!passesMinLeave(name, 1)) continue;
      return {
        npc: name,
        kind: "homecoming",
        stance,
        matchedAnchor: col.matchedAnchor || "",
        reason: "回家照面",
        location: col.location,
        sceneMode: sceneCtx.mode,
        doorLocked: sceneCtx.doorLocked,
        reunion: buildReunionDeltaSummary(chatState, name, safeFloor)
      };
    }
    if (col.kind === "same_place") {
      if (!passesMinLeave(name, 2)) continue;
      if (!samePlaceHit) {
        samePlaceHit = {
          npc: name,
          kind: "same_place",
          stance,
          matchedAnchor: col.matchedAnchor || "",
          reason: stance === "敌对" ? "狭路同地碰面" : "同地擦肩",
          location: col.location,
          sceneMode: sceneCtx.mode,
          doorLocked: sceneCtx.doorLocked,
          reunion: buildReunionDeltaSummary(chatState, name, safeFloor)
        };
      }
    } else if (col.kind === "same_area") {
      if (sceneCtx.mode === "crowded" || sceneCtx.mode === "intimate_or_sleep") continue;
      if (!passesMinLeave(name, cfg.minLeaveFloors)) continue;
      if (!sameAreaHit) {
        sameAreaHit = {
          npc: name,
          kind: "same_area",
          stance,
          matchedAnchor: col.matchedAnchor || "",
          reason: stance === "敌对" ? `同涉「${col.matchedAnchor || "该区域"}」狭路碰头` : `同在「${col.matchedAnchor || "该区域"}」一带活动`,
          location: col.location,
          sceneMode: sceneCtx.mode,
          doorLocked: sceneCtx.doorLocked,
          reunion: buildReunionDeltaSummary(chatState, name, safeFloor)
        };
      }
    }
  }
  if (samePlaceHit) return samePlaceHit;
  if (sameAreaHit) return sameAreaHit;

  if (sceneCtx.mode === "crowded") return null;

  // Enforce jittered global encounter cooldown before passive encounters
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
    if (isBossAntagonist(card)) continue;
    const elig = checkNpcSceneEligibility(chatState, q.npc, card, sceneCtx, { inSceneNames, playerName });
    if (!elig.eligible) continue;
    if (elig.score > bestApproachScore) {
      bestApproachScore = elig.score;
      bestApproach = {
        npc: q.npc,
        kind: "approach",
        stance: resolveNpcStance(card),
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

  // 3.5 High-bond NPC affection seeking / sneaking a look (3-temperament random wait range + 3-tier soft-distance buffer)
  let bestAffection = null;
  let bestAffectionScore = -1;
  for (const [name, card] of Object.entries(chatState.npcs || {})) {
    if (!isEligible(name)) continue;
    if (!isHighBondNpc(card) || isBossAntagonist(card)) continue;
    const stance = resolveNpcStance(card);
    if (stance === "敌对" && (Number(card.intimateTurns) || 0) < 2) continue;
    if (card.lastSeenFloor == null || safeFloor <= card.lastSeenFloor) continue;

    const dist = estimateSoftDistance(card, effectivePlayerLoc, recentReply, latestUserText);
    if (dist === "far") continue;

    const awayTurns = Math.floor((safeFloor - card.lastSeenFloor) / 2);
    const wait = computeAffectionSeekTurns(name, card, freq);
    if (awayTurns < wait.seekTurns) continue;
    if (!passesCooldown(name, Math.max(cfg.minLeaveFloors, wait.seekTurns * 2))) continue;

    if (dist === "mid") {
      const moveBlob = `${card["当前在做"] || ""} ${card["接下来想做"] || ""}`;
      const alreadyTraveled =
        (card.seekingSinceFloor != null && safeFloor - card.seekingSinceFloor >= 2) ||
        (SEEKING_TRAVEL_RE.test(moveBlob) && awayTurns >= wait.seekTurns + 1);
      if (!alreadyTraveled) continue;
    }

    const elig = checkNpcSceneEligibility(chatState, name, card, sceneCtx, { inSceneNames, playerName });
    if (!elig.eligible) continue;

    const score = computeEffectiveBond(card) + awayTurns * 4 + elig.score * 2;
    if (score > bestAffectionScore) {
      bestAffectionScore = score;
      bestAffection = {
        npc: name,
        kind: "affection_seek",
        stance,
        temperament: wait.temperament,
        waitTarget: wait.seekTurns,
        awayTurns,
        travelArrived: dist === "mid",
        reason:
          dist === "mid"
            ? `与主角关系亲密，离场约 ${awayTurns} 轮并已动身沿途寻来，此刻恰好赶到附近想看看主角在干什么`
            : `与主角关系亲密且已隔约 ${awayTurns} 轮未见，思念积攒后想顺路找来或偷偷看看主角在干什么`,
        location: String(card["位置"] || "").trim(),
        sceneMode: sceneCtx.mode,
        doorLocked: sceneCtx.doorLocked,
        dramaticTag: elig.tag,
        reunion: buildReunionDeltaSummary(chatState, name, safeFloor)
      };
    }
  }
  if (bestAffection) return bestAffection;

  // 3.6 Sitting Boss pressure dispatch (sends hostile minion NPC or unnamed faction henchmen/spies instead of Boss wandering streets)
  let bestDispatch = null;
  let bestDispatchPressure = -1;
  for (const [bossName, bossCard] of Object.entries(chatState.npcs || {})) {
    if (!isEligible(bossName) || !isBossAntagonist(bossCard)) continue;
    const pressure = Number(bossCard.bossPressure) || 0;
    if (pressure < cfg.bossThreshold) continue;
    const lastDispatch = Number.isFinite(Number(bossCard.bossLastDispatchFloor))
      ? Number(bossCard.bossLastDispatchFloor)
      : -999;
    if (safeFloor - lastDispatch < cfg.cooldownFloors) continue;

    if (pressure > bestDispatchPressure) {
      bestDispatchPressure = pressure;
      let minionNpc = "";
      let bestMinionScore = -1;
      for (const [mName, mCard] of Object.entries(chatState.npcs || {})) {
        if (mName === bossName || !isEligible(mName) || isBossAntagonist(mCard)) continue;
        if (resolveNpcStance(mCard) !== "敌对") continue;
        if (BUSY_OR_UNREACHABLE_RE.test(`${mCard["当前在做"] || ""}${mCard["当前状态"] || ""}`)) continue;
        const mBlob = `${mCard["身份锚点"] || ""} ${mCard["当前目标"] || ""} ${mCard["接下来想做"] || ""}`;
        const mScore = mBlob.includes(bossName) ? 10 : 3;
        if (mScore > bestMinionScore) {
          bestMinionScore = mScore;
          minionNpc = mName;
        }
      }
      bestDispatch = {
        npc: minionNpc || bossName,
        bossNpc: bossName,
        minionNpc,
        kind: "boss_dispatch",
        stance: "敌对",
        pressure,
        threshold: cfg.bossThreshold,
        reason: `主角近日风头渐盛（幕后警戒度 ${pressure}/${cfg.bossThreshold}），「${bossName}」遂派手下或眼线前去试探/找麻烦`,
        location: String(bossCard["位置"] || "").trim(),
        sceneMode: sceneCtx.mode,
        doorLocked: sceneCtx.doorLocked
      };
    }
  }
  if (bestDispatch) return bestDispatch;

  // 3.7 Active hostile hunter / rival stalking
  let bestHostile = null;
  let bestHostileScore = -1;
  for (const [name, card] of Object.entries(chatState.npcs || {})) {
    if (!isEligible(name) || isBossAntagonist(card)) continue;
    if (resolveNpcStance(card) !== "敌对") continue;
    const planBlob = `${card["藏起来的打算"] || ""} ${card["接下来想做"] || ""} ${card["当前目标"] || ""}`;
    const isActiveHunter = ACTIVE_HUNTER_RE.test(planBlob) || (Number(card.hostilityScore) || 0) >= 24;
    if (!isActiveHunter) continue;
    if (BUSY_OR_UNREACHABLE_RE.test(`${card["当前在做"] || ""}${card["当前状态"] || ""}`)) continue;
    if (DISTANT_LOC_RE.test(String(card["位置"] || ""))) continue;
    if (!passesCooldown(name)) continue;

    if (sceneCtx.mode === "intimate_or_sleep") {
      if (!/(刺杀|暗杀|潜入|夜袭)/.test(planBlob)) continue;
    }
    const fit = scoreNpcSceneFit(chatState, name, card, { focusText: sceneCtx.focusText, inSceneNames });
    const score = (Number(card.hostilityScore) || 0) + fit.score;
    if (score > bestHostileScore) {
      bestHostileScore = score;
      bestHostile = {
        npc: name,
        kind: "hostile_stalk",
        stance: "敌对",
        reason: `对主角心怀敌意且正盯梢/追查动向（非降智硬送人头，视安全度与时机盯梢/试探/截杀）`,
        location: String(card["位置"] || "").trim(),
        sceneMode: sceneCtx.mode,
        doorLocked: sceneCtx.doorLocked,
        dramaticTag: sceneCtx.mode === "intimate_or_sleep" ? "dramatic" : sceneCtx.mode === "high_tension" ? "crisis" : "",
        reunion: buildReunionDeltaSummary(chatState, name, safeFloor)
      };
    }
  }
  if (bestHostile) return bestHostile;

  // 4. Long-away reunion candidate (screened by scene eligibility; open mode requires fit score >= 2; skip sitting Boss)
  let bestReunion = null;
  let bestScore = -1;
  for (const [name, card] of Object.entries(chatState.npcs || {})) {
    if (!isEligible(name) || !passesCooldown(name) || isBossAntagonist(card)) continue;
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
        stance: resolveNpcStance(card),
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
 * Compute transparent encounter status diagnostics & Boss pressure alerts for UI display.
 */
export function diagnoseEncounterStatus(chatState, settings, opts = {}) {
  const candidate = selectBestEncounterCandidate(chatState, settings, opts);
  const freq = settings?.livingWorld?.encounterFrequency || "normal";
  const cfg = ENCOUNTER_FREQ_CFG[freq] || ENCOUNTER_FREQ_CFG.normal;
  const meta = ensureEncounterMeta(chatState);
  const safeFloor = Number.isFinite(Number(opts.currentFloor)) ? Number(opts.currentFloor) : 0;

  const bossAlerts = [];
  const seekingAlerts = [];
  for (const [name, card] of Object.entries(chatState?.npcs || {})) {
    if (!card || card.tracked === false || isDeceased(chatState, name)) continue;
    if (card.seekingSinceFloor != null && !(opts.inSceneNames || []).includes(name)) {
      seekingAlerts.push(name);
    }
    if (!isBossAntagonist(card)) continue;
    const pressure = Number(card.bossPressure) || 0;
    if (pressure > 0) {
      bossAlerts.push({ npc: name, pressure, threshold: cfg.bossThreshold });
    }
  }
  bossAlerts.sort((a, b) => b.pressure - a.pressure);

  if (candidate) return { candidate, statusText: "", bossAlerts, seekingAlerts };
  if (freq === "off") return { candidate: null, statusText: "偶遇频率已设为「关」（仅手动优先可触发）", bossAlerts, seekingAlerts };
  if (Array.isArray(opts.inSceneNames) && opts.inSceneNames.length >= 3) {
    return { candidate: null, statusText: "当前在场角色已有 3 位以上，暂不额外加人", bossAlerts, seekingAlerts };
  }
  if (meta.lastGlobalEncounterFloor >= 0) {
    const salt = chatState.storyTime || String(Object.keys(chatState.npcs || {}).length);
    const neededGap = computeGlobalEncounterGap(meta, cfg, salt);
    const remFloors = neededGap - (safeFloor - meta.lastGlobalEncounterFloor);
    if (remFloors > 0) {
      return {
        candidate: null,
        statusText: `全局喘息中（约还差 ${Math.max(1, Math.ceil(remFloors / 2))} 轮；回家/同地仍可直接触发）`,
        bossAlerts,
        seekingAlerts
      };
    }
  }
  const travelHint = seekingAlerts.length ? `（${seekingAlerts.join("、")} 因相距较远正动身沿途寻来）` : "";
  return { candidate: null, statusText: `暂无满足离场回合/地点/亲密或敌对条件的候选角色${travelHint}`, bossAlerts, seekingAlerts };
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

const ARC_MOTIFS_BY_STANCE = {
  敌对: [
    { motif: "争夺/竞逐", w: 25 },
    { motif: "私下交易/押注", w: 25 },
    { motif: "圈内裂变", w: 20 },
    { motif: "秘密/危机", w: 15 },
    { motif: "执念越界", w: 10 },
    { motif: "外部突压", w: 5 }
  ],
  戒备: [
    { motif: "争夺/竞逐", w: 25 },
    { motif: "私下交易/押注", w: 25 },
    { motif: "圈内裂变", w: 20 },
    { motif: "秘密/危机", w: 15 },
    { motif: "执念越界", w: 10 },
    { motif: "外部突压", w: 5 }
  ],
  亲密: [
    { motif: "外部突压", w: 25 },
    { motif: "执念越界", w: 25 },
    { motif: "秘密/危机", w: 20 },
    { motif: "圈内裂变", w: 15 },
    { motif: "争夺/竞逐", w: 10 },
    { motif: "私下交易/押注", w: 5 }
  ],
  友善: [
    { motif: "外部突压", w: 25 },
    { motif: "执念越界", w: 20 },
    { motif: "秘密/危机", w: 20 },
    { motif: "圈内裂变", w: 15 },
    { motif: "争夺/竞逐", w: 12 },
    { motif: "私下交易/押注", w: 8 }
  ],
  中立: [
    { motif: "争夺/竞逐", w: 20 },
    { motif: "外部突压", w: 20 },
    { motif: "秘密/危机", w: 20 },
    { motif: "私下交易/押注", w: 15 },
    { motif: "圈内裂变", w: 15 },
    { motif: "执念越界", w: 10 }
  ]
};

const OUTCOME_WEIGHTS_BY_FRICTION = {
  gentle: [45, 30, 15, 10],
  realistic: [25, 35, 25, 15],
  hardcore: [15, 35, 20, 30]
};
const OUTCOME_TONES = ["顺风得手", "带代价惨胜", "意外转向", "受挫吃瘪"];

function pickWeightedItem(items, seed) {
  if (!Array.isArray(items) || !items.length) return null;
  const total = items.reduce((acc, it) => acc + Math.max(1, Number(it.w) || 1), 0);
  const h = parseInt(fastHash(seed), 36);
  let target = (Number.isFinite(h) ? Math.abs(h) : 0) % total;
  for (const it of items) {
    const w = Math.max(1, Number(it.w) || 1);
    if (target < w) return it;
    target -= w;
  }
  return items[items.length - 1];
}

function ensureArcMeta(chatState) {
  if (!chatState.world || typeof chatState.world !== "object") chatState.world = {};
  if (!Array.isArray(chatState.world.arcs)) chatState.world.arcs = [];
  if (!chatState.world.arcMeta || typeof chatState.world.arcMeta !== "object") {
    chatState.world.arcMeta = { nextArcFloor: -1, recentMotifs: [], npcRecentTitles: {}, npcActivityTrack: {} };
  }
  const am = chatState.world.arcMeta;
  if (!Number.isSafeInteger(Number(am.nextArcFloor))) am.nextArcFloor = -1;
  if (!Array.isArray(am.recentMotifs)) am.recentMotifs = [];
  if (!am.npcRecentTitles || typeof am.npcRecentTitles !== "object") am.npcRecentTitles = {};
  if (!am.npcActivityTrack || typeof am.npcActivityTrack !== "object") am.npcActivityTrack = {};
  return am;
}

/**
 * Resolve effective NPC update tier ("core" | "normal" | "minor").
 * High-bond & sitting Boss NPCs default to "core" automatically unless manually locked otherwise.
 */
export function resolveNpcTier(card) {
  if (!card || typeof card !== "object") return "normal";
  if (card.tierLocked && NPC_TIERS.includes(card.tier)) return card.tier;
  if (card.tier === "core" || card.tier === "minor") return card.tier;
  if (isHighBondNpc(card) || isBossAntagonist(card)) return "core";
  return "normal";
}

/**
 * Select which tracked NPCs to refine in the current update turn:
 * Priority: inScene > active arcNpcs > core > due normal (oldest first) > due minor (oldest first),
 * capped by cost.maxNpcsPerUpdate (0 = unlimited). Or coreOnly=true to refine only ⭐ core NPCs.
 */
export function selectNpcsForUpdateTurn(
  chatState,
  settings,
  { inSceneNames = [], arcNpcs = [], currentFloor = 0, coreOnly = false } = {}
) {
  const npcs = chatState?.npcs || {};
  const trackedNames = Object.keys(npcs).filter(
    (n) => npcs[n]?.tracked !== false && !isDeceased(chatState, n)
  );
  const trackedSet = new Set(trackedNames);
  const safeFloor = Number.isFinite(Number(currentFloor)) ? Number(currentFloor) : 0;
  const lastUpd = (name) =>
    Number.isSafeInteger(Number(npcs[name]?.lastUpdatedFloor)) ? Number(npcs[name].lastUpdatedFloor) : -1;

  if (coreOnly) {
    const inSceneSet = new Set(inSceneNames || []);
    const selectedNames = trackedNames
      .filter((n) => resolveNpcTier(npcs[n]) === "core")
      .sort((a, b) => (inSceneSet.has(b) ? 1 : 0) - (inSceneSet.has(a) ? 1 : 0) || lastUpd(a) - lastUpd(b));
    const selectedSet = new Set(selectedNames);
    const deferredNames = trackedNames.filter((n) => !selectedSet.has(n));
    return { selectedNames, deferredNames, coreOnly: true, noCoreFound: selectedNames.length === 0 };
  }

  const rawCap = Number(settings?.cost?.maxNpcsPerUpdate);
  const cap = Number.isFinite(rawCap) ? Math.max(0, Math.round(rawCap)) : 6;
  const selectedNames = [];
  const selectedSet = new Set();
  const addName = (n) => {
    if (!n || !trackedSet.has(n) || selectedSet.has(n)) return;
    selectedSet.add(n);
    selectedNames.push(n);
  };

  // 1 & 2: Unconditional priority for in-scene & active spotlight arc NPCs
  for (const n of inSceneNames || []) addName(n);
  for (const n of arcNpcs || []) addName(n);

  const effectiveLimit = cap > 0 ? cap : Infinity;

  // 3: Core NPCs (always due, oldest updated first)
  const coreBucket = trackedNames
    .filter((n) => !selectedSet.has(n) && resolveNpcTier(npcs[n]) === "core")
    .sort((a, b) => lastUpd(a) - lastUpd(b));
  for (const n of coreBucket) {
    if (selectedNames.length >= effectiveLimit) break;
    addName(n);
  }

  // 4: Due normal NPCs (cadence 0 when <= 4 tracked NPCs; else every 4 floors)
  const normalCadence = trackedNames.length <= 4 ? 0 : 4;
  const normalBucket = trackedNames
    .filter((n) => {
      if (selectedSet.has(n) || resolveNpcTier(npcs[n]) !== "normal") return false;
      const lu = lastUpd(n);
      return normalCadence === 0 || lu < 0 || safeFloor - lu >= normalCadence;
    })
    .sort((a, b) => lastUpd(a) - lastUpd(b));
  for (const n of normalBucket) {
    if (selectedNames.length >= effectiveLimit) break;
    addName(n);
  }

  // 5: Due minor NPCs (every 10 floors off-stage)
  const minorBucket = trackedNames
    .filter((n) => {
      if (selectedSet.has(n) || resolveNpcTier(npcs[n]) !== "minor") return false;
      const lu = lastUpd(n);
      return lu < 0 || safeFloor - lu >= 10;
    })
    .sort((a, b) => lastUpd(a) - lastUpd(b));
  for (const n of minorBucket) {
    if (selectedNames.length >= effectiveLimit) break;
    addName(n);
  }

  const deferredNames = trackedNames.filter((n) => !selectedSet.has(n));
  return { selectedNames, deferredNames, coreOnly: false, noCoreFound: false };
}

/**
 * Track per-NPC recent activities & semantic stagnation counters (mutates state ONLY in runUpdateTurn).
 */
export function recordNpcActivityProgress(
  chatState,
  { inSceneNames = [], floorId = 0, storyTime = "", narrativeText = "", updatedNames = null } = {}
) {
  const am = ensureArcMeta(chatState);
  const inSceneSet = new Set(inSceneNames || []);
  const updatedSet = Array.isArray(updatedNames) ? new Set(updatedNames) : null;
  const curTime = String(storyTime || chatState.storyTime || "").trim();

  for (const [name, card] of Object.entries(chatState.npcs || {})) {
    if (!card || card.tracked === false || isDeceased(chatState, name)) continue;
    if (updatedSet && !updatedSet.has(name) && !inSceneSet.has(name)) continue;
    const prev = am.npcActivityTrack[name] || {
      lastLoc: "",
      staleCount: 0,
      locStaleCount: 0,
      recent: [],
      lastStoryTime: ""
    };
    const curDoing = String(card["当前在做"] || "").trim();
    const curLoc = String(card["位置"] || "").trim();
    const recent = Array.isArray(prev.recent) ? [...prev.recent] : [];
    const lastDoing = recent.length ? recent[recent.length - 1] : "";

    let staleCount = Number(prev.staleCount) || 0;
    if (inSceneSet.has(name)) {
      staleCount = 0;
    } else if (curDoing && lastDoing) {
      const sim = computeTextSimilarity(curDoing, lastDoing);
      const contPrefix = /^(继续|仍在|依旧|还是在|一直)/.test(curDoing);
      staleCount = sim >= 0.32 || (contPrefix && sim >= 0.2) ? staleCount + 1 : 0;
    } else if (!curDoing) {
      staleCount = 0;
    }

    let locStaleCount = Number(prev.locStaleCount) || 0;
    if (inSceneSet.has(name)) {
      locStaleCount = 0;
    } else if (curLoc && prev.lastLoc && curLoc === prev.lastLoc) {
      locStaleCount += 1;
    } else {
      locStaleCount = 0;
    }

    if (curDoing && curDoing !== lastDoing) {
      recent.push(curDoing);
    }

    am.npcActivityTrack[name] = {
      lastLoc: curLoc || prev.lastLoc || "",
      staleCount,
      locStaleCount,
      recent: recent.slice(-3),
      lastStoryTime: curTime || prev.lastStoryTime || ""
    };
  }
  return am.npcActivityTrack;
}

/**
 * Deterministic Swipe-safe weighted roll for arc climax/ending tone.
 */
export function rollArcOutcomeTone(arcId, step, npcName, card, friction = "gentle") {
  const base = OUTCOME_WEIGHTS_BY_FRICTION[friction] || OUTCOME_WEIGHTS_BY_FRICTION.gentle;
  const w = [...base];
  const injury = String(card?.["伤势/体力"] || "").trim();
  if (injury && !/^(无|没有|暂无|无伤|良好|健康|正常)$/i.test(injury)) {
    const shift = Math.min(10, Math.max(0, w[0] - 5));
    w[0] -= shift;
    w[1] += Math.ceil(shift / 2);
    w[3] += Math.floor(shift / 2);
  }
  const items = OUTCOME_TONES.map((tone, idx) => ({ tone, w: Math.max(1, w[idx]) }));
  const picked = pickWeightedItem(items, `${arcId}|${step}|${npcName}|${friction}`);
  return picked?.tone || "带代价惨胜";
}

const PUBLIC_OPEN_AREA_RE =
  /(街|市集|集市|夜市|茶楼|茶馆|酒馆|酒楼|客栈|咖啡|酒吧|商场|超市|广场|公园|码头|车站|学校|校园|学院|图书馆|药铺|医馆|商行|食堂|大厅|大堂|走廊|酒肆|坊市)/;
const PRIVATE_HOME_RE = /(卧室|房间|家里|家中|私宅|公寓|宿舍|闺房|书房|屋里|客厅)/;

function findPairRelation(chatState, aName, bName) {
  const list = Array.isArray(chatState?.world?.relations) ? chatState.world.relations : [];
  const sig = [aName, bName].sort().join("|");
  return list.find((r) => r && Array.isArray(r.npcs) && [...r.npcs].sort().join("|") === sig) || null;
}

/**
 * 3-Lane NPC Partner Matching:
 * 1) Existing relation (allows remote visits/letters/retaliation);
 * 2) Shared focus/world trend/cross-mention (never auto-infers rivalry from bondScore);
 * 3) Shared public open area (excludes private homes).
 */
function resolvePartnerCandidate(chatState, targetName, excludedSet) {
  const targetCard = chatState?.npcs?.[targetName];
  if (!targetCard) return null;
  const am = chatState?.world?.arcMeta;
  const tLoc = String(targetCard["位置"] || "");
  const tLocAnchors = extractLocationAnchors(tLoc);
  const tBlob = `${targetCard["身份锚点"] || ""} ${targetCard["心事"] || ""} ${targetCard["藏起来的打算"] || ""} ${targetCard["当前目标"] || ""}`;
  const activeTrendText = (chatState?.world?.trends || [])
    .filter((t) => t && t.status === "active")
    .map((t) => `${t.location || ""} ${t.content || ""}`)
    .join(" ");

  const pool = [];
  for (const [other, oCard] of Object.entries(chatState?.npcs || {})) {
    if (other === targetName || excludedSet.has(other) || !oCard || oCard.tracked === false || isDeceased(chatState, other)) {
      continue;
    }
    const oLoc = String(oCard["位置"] || "");
    const oBusy = `${oCard["当前在做"] || ""}${oCard["当前状态"] || ""}`;
    if (DISTANT_LOC_RE.test(oLoc) || BUSY_OR_UNREACHABLE_RE.test(oBusy)) continue;
    pool.push({ other, oCard, oLoc });
  }
  if (!pool.length) return null;

  // Lane 1: Existing relation (location-independent)
  for (const { other } of pool) {
    const rel = findPairRelation(chatState, targetName, other);
    if (rel && !rel.secretTo) {
      return {
        name: other,
        lane: "relation",
        reason: `已有关系[${rel.tag}]${rel.note ? `（${rel.note}）` : ""}`
      };
    }
  }

  // Lane 2: Shared focus / cross-mention / shared domain or active world trend
  for (const { other, oCard } of pool) {
    const oBlob = `${oCard["身份锚点"] || ""} ${oCard["心事"] || ""} ${oCard["藏起来的打算"] || ""} ${oCard["当前目标"] || ""}`;
    if (tBlob.includes(other) || oBlob.includes(targetName)) {
      return { name: other, lane: "focus", reason: "人设或心事中彼此牵涉" };
    }
    const sharedKw = DOMAIN_KEYWORDS.find((kw) => tBlob.includes(kw) && oBlob.includes(kw));
    if (sharedKw) {
      return { name: other, lane: "focus", reason: `共同关注「${sharedKw}」线索` };
    }
    if (activeTrendText) {
      const tTrendHit = tLocAnchors.find((a) => activeTrendText.includes(a));
      const oTrendHit = extractLocationAnchors(String(oCard["位置"] || "")).find((a) => activeTrendText.includes(a));
      if (tTrendHit && oTrendHit) {
        return { name: other, lane: "focus", reason: "同受当前世界近况波及" };
      }
    }
  }

  // Lane 3: Shared public open area (must NOT trap strangers in private homes)
  if (PUBLIC_OPEN_AREA_RE.test(tLoc) && !PRIVATE_HOME_RE.test(tLoc)) {
    for (const { other, oLoc } of pool) {
      if (!PUBLIC_OPEN_AREA_RE.test(oLoc) || PRIVATE_HOME_RE.test(oLoc)) continue;
      const oAnchors = extractLocationAnchors(oLoc);
      const sharedLoc = tLocAnchors.find((a) => oAnchors.includes(a));
      const tStale = Number(am?.npcActivityTrack?.[targetName]?.staleCount) || 0;
      const oStale = Number(am?.npcActivityTrack?.[other]?.staleCount) || 0;
      if (sharedLoc && (tStale >= 1 || oStale >= 1)) {
        return { name: other, lane: "public_area", reason: `同在公共区「${sharedLoc}」` };
      }
    }
  }
  return null;
}

/**
 * Strictly READ-ONLY planner for the unified Off-Stage Arc Director, Single-Authority Scheduling & 3-Lane Co-Interactions.
 */
export function planDirectorDirectives(
  chatState,
  settings,
  { inSceneNames = [], currentFloor = 0, prevStoryTime = "", storyTime = "", narrativeText = "", restrictToNames = null } = {}
) {
  const npcs = chatState?.npcs || {};
  const world = chatState?.world || {};
  const am = world.arcMeta || {};
  const inSceneSet = new Set(inSceneNames || []);
  const restrictSet = Array.isArray(restrictToNames) ? new Set(restrictToNames) : null;
  const safeFloor = Number.isSafeInteger(Number(currentFloor)) ? Number(currentFloor) : 0;
  const effectivePrevTime = prevStoryTime || chatState?.storyTime || "";
  const effectiveTime = storyTime || effectivePrevTime;
  const timeGapMin = estimateStoryTimeGapMinutes(effectivePrevTime, effectiveTime, narrativeText);
  const friction = settings?.livingWorld?.worldFriction || "gentle";
  const lwEnabled = settings?.livingWorld?.enabled !== false;
  const arcIntensity = settings?.livingWorld?.arcIntensity || "normal";
  const maxSlots = !lwEnabled || arcIntensity === "off" ? 0 : arcIntensity === "lively" ? 2 : 1;
  const freq = settings?.livingWorld?.encounterFrequency || "normal";

  // High-bond offstage NPCs who reached seek threshold take single-authority priority (avoid launching competing arcs)
  const seekingPrioritySet = new Set();
  if (lwEnabled && freq !== "off") {
    for (const [name, card] of Object.entries(npcs)) {
      if (!card || card.tracked === false || isDeceased(chatState, name) || inSceneSet.has(name)) continue;
      if (!isHighBondNpc(card) || isBossAntagonist(card)) continue;
      if (BUSY_OR_UNREACHABLE_RE.test(`${card["当前在做"] || ""}${card["当前状态"] || ""}`)) continue;
      if (DISTANT_LOC_RE.test(String(card["位置"] || ""))) continue;
      if (card.lastSeenFloor == null || safeFloor <= card.lastSeenFloor) continue;
      const awayTurns = Math.floor((safeFloor - card.lastSeenFloor) / 2);
      const wait = computeAffectionSeekTurns(name, card, freq);
      if (awayTurns >= wait.seekTurns) {
        seekingPrioritySet.add(name);
      }
    }
  }

  const lines = [];
  const spotlightPersonaNpcs = [];
  const activeArcHints = [];
  const handledArcNpcs = new Set();

  const allArcs = Array.isArray(world.arcs) ? world.arcs : [];
  const activeArcs = allArcs.filter(
    (a) => a && a.status === "active" && npcs[a.npc] && npcs[a.npc].tracked !== false && !isDeceased(chatState, a.npc)
  );

  // A. Track & pace active arcs
  if (maxSlots > 0) {
    for (const arc of activeArcs.slice(0, maxSlots)) {
      if (restrictSet && !restrictSet.has(arc.npc)) continue;
      handledArcNpcs.add(arc.npc);
      if (arc.partner && npcs[arc.partner]) handledArcNpcs.add(arc.partner);
      const card = npcs[arc.npc];
      const rel = arc.partner ? findPairRelation(chatState, arc.npc, arc.partner) : null;
      const partnerTag = arc.partner
        ? `（牵涉搭档：${arc.partner}${rel ? `·关系[${rel.tag}]` : ""}）`
        : "";

      if (inSceneSet.has(arc.npc)) {
        const msg = `- [支线交棒 id=${arc.id}] 角色「${arc.npc}」${partnerTag} 本轮已出场！若最新正文已顺势介入/推进其支线「${arc.title || arc.motif}」，请在顶层 "幕后支线" 返回 {"id":"${arc.id}","角色":"${arc.npc}","状态":"handover","余波":"一句话概括当前场内承接结果"}（若已彻底了结可返回 "状态":"done"）。`;
        lines.push(msg);
        activeArcHints.push({ id: arc.id, npc: arc.npc, step: arc.step, totalSteps: arc.totalSteps, handover: true });
        continue;
      }

      const canAdvance = timeGapMin >= 30 || safeFloor - (Number(arc.lastStepFloor) || 0) >= 2;
      const nextStep = canAdvance ? Math.min(arc.totalSteps, (Number(arc.step) || 1) + 1) : Number(arc.step) || 1;
      const isClimaxOrEnd = nextStep >= arc.totalSteps || (arc.totalSteps === 4 && nextStep === 3);
      const outcomeTone = arc.outcomeTone || rollArcOutcomeTone(arc.id, nextStep, arc.npc, card, friction);

      const paceGuide = canAdvance
        ? `可推进至第 ${nextStep}/${arc.totalSteps} 拍`
        : `剧情仅过片刻，请留在第 ${nextStep}/${arc.totalSteps} 拍做同场景细节展开，勿强行跨城/跳时段`;
      const toneGuide =
        canAdvance && isClimaxOrEnd
          ? `；结果基调暗骰=「${outcomeTone}」（须将实质后果写入 近期关键事件 / 衣物/随身物 / 伤势/体力 / 传闻${arc.partner ? `，并与「${arc.partner}」记入 幕后交集` : ""}；${nextStep >= arc.totalSteps ? '本拍收束完结并返回 "状态":"done"' : "本拍演高潮转折"}）`
          : "";

      lines.push(
        `- [推进支线 id=${arc.id}] 角色「${arc.npc}」${partnerTag} | 母题「${arc.motif}」| 标题「${arc.title || "待命名"}」| 上拍：${arc.lastBeatSummary || "刚起势"}。指令：严格贴合该角色「身份锚点/人设参考/世界书」${paceGuide}${toneGuide}。`
      );
      activeArcHints.push({ id: arc.id, npc: arc.npc, step: nextStep, totalSteps: arc.totalSteps, outcomeTone });
    }
  }

  // B. Launch at most 1 new arc when slots & rest window allow (skips seekingPrioritySet for single command authority)
  let newArcProposal = null;
  const nextArcFloor = Number.isSafeInteger(Number(am.nextArcFloor)) ? Number(am.nextArcFloor) : -1;
  if (maxSlots > 0 && activeArcs.length < maxSlots && (nextArcFloor < 0 || safeFloor >= nextArcFloor)) {
    const scoredCandidates = [];
    for (const [name, card] of Object.entries(npcs)) {
      if (
        !card ||
        card.tracked === false ||
        isDeceased(chatState, name) ||
        inSceneSet.has(name) ||
        handledArcNpcs.has(name) ||
        seekingPrioritySet.has(name) ||
        (restrictSet && !restrictSet.has(name))
      ) {
        continue;
      }
      const loc = String(card["位置"] || "");
      const busy = `${card["当前在做"] || ""}${card["当前状态"] || ""}`;
      if ((DISTANT_LOC_RE.test(loc) || BUSY_OR_UNREACHABLE_RE.test(busy)) && !isBossAntagonist(card)) continue;

      const awayTurns =
        card.lastSeenFloor != null && safeFloor > card.lastSeenFloor
          ? Math.min(12, Math.floor((safeFloor - card.lastSeenFloor) / 2) * 2)
          : 4;
      const stale = Number(am.npcActivityTrack?.[name]?.staleCount) || 0;
      const neverHadArc = !(am.npcRecentTitles?.[name]?.length > 0) ? 4 : 0;
      const hasCue =
        Boolean(String(card["藏起来的打算"] || "").trim()) ||
        Boolean(String(card["心事"] || "").trim()) ||
        (Array.isArray(card["未完成事项"]) && card["未完成事项"].some((x) => x && x["状态"] === "进行中"))
          ? 4
          : 0;
      const jitter = (parseInt(fastHash(`${safeFloor}|${name}|arc_pick`), 36) || 0) % 5;
      scoredCandidates.push({ name, card, score: awayTurns + stale * 5 + neverHadArc + hasCue + jitter });
    }

    scoredCandidates.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
    const picked = scoredCandidates[0];
    if (picked) {
      const { name, card } = picked;
      const stance = resolveNpcStance(card);
      const temper = classifyBondTemperament(card);
      const lengthPool =
        stance === "敌对" || stance === "戒备" || isBossAntagonist(card) || temper === "restrained"
          ? [{ v: 3, w: 50 }, { v: 4, w: 50 }]
          : temper === "clingy"
            ? [{ v: 2, w: 60 }, { v: 3, w: 40 }]
            : [{ v: 3, w: 55 }, { v: 2, w: 25 }, { v: 4, w: 20 }];
      const totalSteps = pickWeightedItem(lengthPool, `${safeFloor}|${name}|len`)?.v || 3;

      let motif = "";
      let seedText = "";
      let linkedPartner = "";
      const recentIx = (Array.isArray(world.interactions) ? world.interactions : [])
        .slice(0, 6)
        .find(
          (it) =>
            it &&
            Array.isArray(it.npcs) &&
            it.npcs.includes(name) &&
            /^(争执|暗算|撞破|交易|求助)$/.test(String(it.kind || "")) &&
            !(it.visibility === "oneway" && Array.isArray(it.awareNpcs) && !it.awareNpcs.includes(name)) &&
            (!(Array.isArray(it.surfacedBy) && it.surfacedBy.includes(name)) || it === world.interactions[0])
        );
      if (recentIx) {
        const peer = recentIx.npcs.find((x) => x && x !== name && npcs[x] && !isDeceased(chatState, x));
        motif = "交集余波";
        seedText = `延续近期与「${peer || "相关人"}」的[${recentIx.kind}]（${recentIx.summary}${recentIx.fallout ? `；余波：${recentIx.fallout}` : ""}）`;
        if (peer && !inSceneSet.has(peer) && !handledArcNpcs.has(peer)) linkedPartner = peer;
      } else {
        const plan = String(card["藏起来的打算"] || "").trim();
        const promise = (Array.isArray(card["未完成事项"]) ? card["未完成事项"] : []).find(
          (x) => x && x["状态"] === "进行中" && x["内容"]
        );
        const mind = String(card["心事"] || "").trim();
        const trend = (Array.isArray(world.trends) ? world.trends : []).find((t) => t && t.status === "active");
        if (plan) {
          motif = "既有线索";
          seedText = `将其「藏起来的打算」(${plan}) 推进成一场具体行动`;
        } else if (promise) {
          motif = "既有线索";
          seedText = `围绕未完成事项「${promise["内容"]}」起波折`;
        } else if (mind) {
          motif = "既有线索";
          seedText = `因心事「${mind}」按捺不住而付诸行动`;
        } else if (trend) {
          motif = "外部突压";
          seedText = `受当前世界近况「${trend.content}」波及`;
        } else {
          const fullPool = ARC_MOTIFS_BY_STANCE[stance] || ARC_MOTIFS_BY_STANCE["中立"];
          const recentSet = new Set((am.recentMotifs || []).slice(-3));
          const filtered = fullPool.filter((m) => !recentSet.has(m.motif));
          const pool = filtered.length ? filtered : fullPool;
          const drawn = pickWeightedItem(pool, `${safeFloor}|${name}|motif`);
          motif = drawn?.motif || "秘密/危机";
          seedText = `按母题「${motif}」结合该角色人设与世界书背景现生一场属于本世界观的大事件`;
        }
      }

      const partnerExclude = new Set([...inSceneSet, ...handledArcNpcs, name]);
      const partnerMatch = linkedPartner
        ? { name: linkedPartner, lane: "relation", reason: "延续既有交集" }
        : resolvePartnerCandidate(chatState, name, partnerExclude);
      const partner = partnerMatch?.name || "";
      const proposedId = `arc_${safeFloor}_${fastHash(`${safeFloor}|${name}|${motif}`).slice(0, 4)}`;
      const pastTitles = Array.isArray(am.npcRecentTitles?.[name]) ? am.npcRecentTitles[name] : [];

      spotlightPersonaNpcs.push(name);
      if (partner) spotlightPersonaNpcs.push(partner);

      const partnerHint = partner
        ? `；搭档/对手候选「${partner}」（${partnerMatch.reason}，若顺理成章请拉入同演，并在 幕后交集 记录）`
        : "";
      const pastHint = pastTitles.length ? `；严禁重复该角色过往已演桥段（${pastTitles.join(" / ")}）` : "";
      lines.push(
        `- [新开支线 id=${proposedId} 共${totalSteps}拍 第1拍] 为「${name}」开启个人大事（严守人设底线防OOC）：线索/方向=「${seedText}」${partnerHint}${pastHint}。请在顶层 "幕后支线" 返回 {"id":"${proposedId}","角色":"${name}"${partner ? `,"搭档":"${partner}"` : ""},"标题":"...","母题":"${motif}","总拍数":${totalSteps},"第几拍":1,"状态":"active","地点":"当前地点","当前进展":"第1拍起势简述"}。`
      );
      newArcProposal = { id: proposedId, npc: name, partner, motif, totalSteps, seedText };
      handledArcNpcs.add(name);
      if (partner) handledArcNpcs.add(partner);
    }
  }

  // C. Anti-stagnation ONLY for stalled non-spotlight off-stage NPCs (no spam on active ones)
  let stagnationCount = 0;
  const offstagePool = [];
  for (const [name, card] of Object.entries(npcs)) {
    if (!card || card.tracked === false || isDeceased(chatState, name) || inSceneSet.has(name)) continue;
    offstagePool.push({ name, card });
    if (handledArcNpcs.has(name) || seekingPrioritySet.has(name) || (restrictSet && !restrictSet.has(name)) || stagnationCount >= 4) continue;

    const track = am.npcActivityTrack?.[name];
    const staleCount = Number(track?.staleCount) || 0;
    const locStaleCount = Number(track?.locStaleCount) || 0;
    const immobile =
      isBossAntagonist(card) ||
      DISTANT_LOC_RE.test(String(card["位置"] || "")) ||
      BUSY_OR_UNREACHABLE_RE.test(`${card["当前在做"] || ""}${card["当前状态"] || ""}`);
    const needsStagnationNudge =
      staleCount >= 2 || (timeGapMin >= 45 && staleCount >= 1) || (!immobile && locStaleCount >= 3);
    const nextPlan = String(card["接下来想做"] || "").trim();

    if (needsStagnationNudge) {
      const recentList = (track?.recent || []).slice(-2).join(" / ") || String(card["当前在做"] || "");
      const paceRule =
        timeGapMin < 30 && staleCount < 3
          ? `仅过片刻：保留原地点勿瞬移，写出下一具体动作细节，禁近义词复述「${recentList}」`
          : `已历一定时间/原地停滞：须将旧事结项或转折，禁复述「${recentList}」${!immobile && locStaleCount >= 3 ? "；按身份锚点自然移动去新地点" : ""}`;
      const planTail = nextPlan ? `；另参照其「接下来想做」(${nextPlan})：条件已满足则落地执行，未满足则做前置准备` : "";
      lines.push(`- [防停滞] 「${name}」：${paceRule}${planTail}。`);
      stagnationCount++;
    }
  }

  // D. Optional 1-pair 3-Lane NPC co-interaction nudge (when no active/proposed arc partner)
  const hasArcPartner = Boolean(newArcProposal?.partner) || activeArcs.some((a) => Boolean(a.partner));
  if (
    lwEnabled &&
    settings?.livingWorld?.npcInteractionsEnabled !== false &&
    !hasArcPartner &&
    offstagePool.length >= 2
  ) {
    const recentIxPairs = new Set(
      (Array.isArray(world.interactions) ? world.interactions : [])
        .slice(0, 2)
        .map((it) => [...(it?.npcs || [])].sort().join("|"))
    );
    let nudged = null;

    // Lane 1: Relation-driven (location-independent)
    for (let i = 0; i < offstagePool.length && !nudged; i++) {
      for (let j = i + 1; j < offstagePool.length && !nudged; j++) {
        const A = offstagePool[i];
        const B = offstagePool[j];
        if (handledArcNpcs.has(A.name) || handledArcNpcs.has(B.name)) continue;
        const sig = [A.name, B.name].sort().join("|");
        if (recentIxPairs.has(sig)) continue;
        const rel = findPairRelation(chatState, A.name, B.name);
        if (!rel) continue;
        const staleA = Number(am.npcActivityTrack?.[A.name]?.staleCount) || 0;
        const staleB = Number(am.npcActivityTrack?.[B.name]?.staleCount) || 0;
        if (staleA < 1 && staleB < 1) continue;
        nudged = {
          a: A.name,
          b: B.name,
          reason: `已有关系[${rel.tag}]（可远程传信、登门试探或暗中行动，不限同地）`
        };
      }
    }

    // Lane 2: Shared focus / cross-mention
    if (!nudged) {
      for (let i = 0; i < offstagePool.length && !nudged; i++) {
        for (let j = i + 1; j < offstagePool.length && !nudged; j++) {
          const A = offstagePool[i];
          const B = offstagePool[j];
          if (handledArcNpcs.has(A.name) || handledArcNpcs.has(B.name)) continue;
          const sig = [A.name, B.name].sort().join("|");
          if (recentIxPairs.has(sig)) continue;
          const blobA = `${A.card["身份锚点"] || ""} ${A.card["心事"] || ""} ${A.card["当前目标"] || ""}`;
          const blobB = `${B.card["身份锚点"] || ""} ${B.card["心事"] || ""} ${B.card["当前目标"] || ""}`;
          const sharedKw = DOMAIN_KEYWORDS.find((kw) => blobA.includes(kw) && blobB.includes(kw));
          if (blobA.includes(B.name) || blobB.includes(A.name) || sharedKw) {
            nudged = {
              a: A.name,
              b: B.name,
              reason: sharedKw ? `共同涉及「${sharedKw}」` : "人设彼此牵涉"
            };
          }
        }
      }
    }

    // Lane 3: Shared public open area (strictly excludes private homes, requires both stale >= 2)
    if (!nudged) {
      for (let i = 0; i < offstagePool.length && !nudged; i++) {
        for (let j = i + 1; j < offstagePool.length && !nudged; j++) {
          const A = offstagePool[i];
          const B = offstagePool[j];
          if (handledArcNpcs.has(A.name) || handledArcNpcs.has(B.name)) continue;
          const sig = [A.name, B.name].sort().join("|");
          if (recentIxPairs.has(sig)) continue;
          const locA = String(A.card["位置"] || "");
          const locB = String(B.card["位置"] || "");
          if (
            !PUBLIC_OPEN_AREA_RE.test(locA) ||
            !PUBLIC_OPEN_AREA_RE.test(locB) ||
            PRIVATE_HOME_RE.test(locA) ||
            PRIVATE_HOME_RE.test(locB)
          ) {
            continue;
          }
          const staleA = Number(am.npcActivityTrack?.[A.name]?.staleCount) || 0;
          const staleB = Number(am.npcActivityTrack?.[B.name]?.staleCount) || 0;
          if (staleA < 2 || staleB < 2) continue;
          const ancA = extractLocationAnchors(locA);
          const ancB = extractLocationAnchors(locB);
          const sharedLoc = ancA.find((a) => ancB.includes(a));
          if (sharedLoc) {
            nudged = {
              a: A.name,
              b: B.name,
              reason: `同在公共区「${sharedLoc}」（须发生具体实事如交易/冲突/打听，禁写“擦肩看了一眼”）`
            };
          }
        }
      }
    }

    if (nudged) {
      lines.push(
        `- [可选双人撮合] 「${nudged.a}」与「${nudged.b}」：${nudged.reason}，若契合人设可顺势记一笔「幕后交集」（单向偷听/盯梢请标 "单向":true），不强求。`
      );
    }
  }

  return {
    promptBlock: lines.length ? `【活世界导演调度（仅作幕后推演指令，严守防全知）】\n${lines.join("\n")}` : "",
    spotlightPersonaNpcs: Array.from(new Set(spotlightPersonaNpcs)),
    arcNpcs: Array.from(handledArcNpcs),
    activeArcHints,
    newArcProposal
  };
}

/**
 * Commit parsed "幕后支线" updates, auto-handover on scene entry, and route outcomes into world/interactions/queue.
 */
export function applyArcUpdatesAndEffects(
  chatState,
  parsedArcs = [],
  { inSceneNames = [], floorId = 0, storyTime = "", settings = null, directorPlan = null, addedInteractionIds = [] } = {}
) {
  const am = ensureArcMeta(chatState);
  const npcs = chatState.npcs || {};
  const inSceneSet = new Set(inSceneNames || []);
  const safeFloor = Number.isSafeInteger(Number(floorId)) ? Number(floorId) : 0;
  const curTime = String(storyTime || chatState.storyTime || "").trim();
  const friction = settings?.livingWorld?.worldFriction || "gentle";
  const arcIntensity = settings?.livingWorld?.arcIntensity || "normal";

  const resolveName = (rawName) => {
    const t = String(rawName || "").trim();
    if (!t) return "";
    if (npcs[t]) return t;
    for (const [formal, c] of Object.entries(npcs)) {
      if (Array.isArray(c?.aliases) && c.aliases.includes(t)) return formal;
    }
    return "";
  };

  const addedIxSet = new Set(Array.isArray(addedInteractionIds) ? addedInteractionIds : []);
  const addedIxPairs = new Set(
    (chatState.world.interactions || [])
      .filter((it) => it && addedIxSet.has(it.id) && Array.isArray(it.npcs))
      .map((it) => [...it.npcs].sort().join("|"))
  );

  const rawList = Array.isArray(parsedArcs) ? parsedArcs : [];
  for (const raw of rawList) {
    if (!raw || typeof raw !== "object") continue;
    const rawId = String(raw.id || "").trim();
    let existing = rawId ? chatState.world.arcs.find((a) => a && a.id === rawId) : null;
    const npc = resolveName(raw["角色"] || raw.npc || existing?.npc || "");
    if (!npc || npcs[npc]?.tracked === false || isDeceased(chatState, npc)) continue;
    if (!existing) {
      existing = chatState.world.arcs.find((a) => a && a.npc === npc && a.status === "active");
    }

    const prop = directorPlan?.newArcProposal?.npc === npc ? directorPlan.newArcProposal : null;
    const partnerRaw = raw["搭档"] || raw["对手"] || raw.partner || existing?.partner || prop?.partner || "";
    const partner = resolveName(partnerRaw);
    const totalSteps = Math.max(
      2,
      Math.min(4, Math.round(Number(existing?.totalSteps || raw["总拍数"] || raw.totalSteps || prop?.totalSteps) || 3))
    );
    const step = Math.max(
      1,
      Math.min(totalSteps, Math.round(Number(raw["第几拍"] || raw.step) || (existing ? existing.step + 1 : 1)))
    );

    const statusStr = String(raw["状态"] || raw.status || "").trim().toLowerCase();
    let nextStatus = "active";
    if (/^(done|完成|已完结|完结|结束)$/.test(statusStr)) nextStatus = "done";
    else if (/^(handover|已交棒|交棒|入场)$/.test(statusStr)) nextStatus = "handover";
    else if (step >= totalSteps && String(raw["余波"] || raw.fallout || "").trim()) nextStatus = "done";

    const id = existing?.id || rawId || prop?.id || `arc_${safeFloor}_${fastHash(`${safeFloor}|${npc}`).slice(0, 4)}`;
    const prevStatus = existing?.status || "";
    const outcomeTone =
      existing?.outcomeTone ||
      String(raw["结果基调"] || raw.outcomeTone || "").trim() ||
      (step >= totalSteps || (totalSteps === 4 && step === 3)
        ? rollArcOutcomeTone(id, step, npc, npcs[npc], friction)
        : "");

    const title = String(raw["标题"] || raw.title || existing?.title || "").trim();
    const motif = String(raw["母题"] || raw.motif || existing?.motif || prop?.motif || "既有线索").trim();
    const lastBeatSummary = String(
      raw["当前进展"] || raw["进展"] || raw.lastBeatSummary || raw.summary || existing?.lastBeatSummary || ""
    ).trim();
    const fallout = String(raw["余波"] || raw.fallout || existing?.fallout || "").trim();
    const location = String(raw["地点"] || raw.location || npcs[npc]?.["位置"] || existing?.location || "").trim();

    const record = existing || {
      id,
      npc,
      partner: "",
      title: "",
      motif,
      status: "active",
      step: 1,
      totalSteps,
      outcomeTone: "",
      lastBeatSummary: "",
      fallout: "",
      location: "",
      surfacedOnStage: false,
      startedFloor: safeFloor,
      lastStepFloor: safeFloor,
      lastStoryTime: curTime
    };

    record.npc = npc;
    record.partner = partner && partner !== npc && !isDeceased(chatState, partner) ? partner : record.partner || "";
    if (title) record.title = title;
    if (motif) record.motif = motif;
    record.status = nextStatus;
    record.step = step;
    record.totalSteps = totalSteps;
    if (outcomeTone) record.outcomeTone = outcomeTone;
    if (lastBeatSummary) record.lastBeatSummary = lastBeatSummary;
    if (fallout) record.fallout = fallout;
    if (location) record.location = location;
    record.lastStepFloor = safeFloor;
    if (curTime) record.lastStoryTime = curTime;

    if (!existing) {
      chatState.world.arcs.unshift(record);
    }

    if ((nextStatus === "done" || nextStatus === "handover") && prevStatus !== "done" && prevStatus !== "handover") {
      record.surfacedOnStage = nextStatus === "handover" || inSceneSet.has(npc);

      const memTitle = record.title || record.lastBeatSummary.slice(0, 18);
      if (memTitle) {
        const list = Array.isArray(am.npcRecentTitles[npc]) ? [...am.npcRecentTitles[npc]] : [];
        if (!list.includes(memTitle)) list.push(memTitle);
        am.npcRecentTitles[npc] = list.slice(-3);
      }
      if (record.motif && record.motif !== "既有线索" && record.motif !== "交集余波") {
        am.recentMotifs = [...am.recentMotifs.filter((m) => m !== record.motif), record.motif].slice(-6);
      }

      const [minR, maxR] = arcIntensity === "lively" ? [2, 4] : [4, 8];
      const spanR = maxR - minR + 1;
      const rHash = parseInt(fastHash(`${record.id}|${safeFloor}|rest`), 36) || 0;
      am.nextArcFloor = safeFloor + minR + (Math.abs(rHash) % spanR);

      if (nextStatus === "done") {
        const pubImpact = String(raw["公开影响"] || raw.publicImpact || "").trim();
        if (pubImpact && settings?.livingWorld?.worldTrendsEnabled !== false) {
          upsertWorldTrend(chatState, {
            location: record.location || "全域",
            content: pubImpact,
            scope: "公开",
            storyTime: curTime
          });
        }
        if (record.partner && settings?.livingWorld?.npcInteractionsEnabled !== false) {
          const pairSig = [npc, record.partner].sort().join("|");
          if (!addedIxPairs.has(pairSig) && (record.fallout || record.lastBeatSummary)) {
            const ix = upsertNpcInteraction(chatState, {
              kind: record.motif === "争夺/竞逐" ? "争执" : "互动",
              npcs: [npc, record.partner],
              location: record.location,
              summary: `围绕「${record.title || record.motif}」：${record.lastBeatSummary}`,
              fallout: record.fallout,
              storyTime: curTime
            });
            if (ix) addedIxPairs.add(pairSig);
          }
        }
        const stance = resolveNpcStance(npcs[npc]);
        if (
          (record.outcomeTone === "受挫吃瘪" || raw["求助主角"] === true) &&
          (stance === "亲密" || stance === "友善") &&
          !inSceneSet.has(npc)
        ) {
          const qAction = `支线受挫想找主角商量：${record.title || record.lastBeatSummary || record.motif}`;
          if (!chatState.world.queue.some((q) => q && q.npc === npc && q.status === "pending")) {
            chatState.world.queue.push({
              id: `q_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
              npc,
              action: qAction,
              status: "pending",
              createdAt: Date.now()
            });
            if (chatState.world.queue.length > MAX_QUEUE) {
              chatState.world.queue = chatState.world.queue.slice(-MAX_QUEUE);
            }
          }
        }
      }
    }
  }

  // Auto-handover any active arc whose owner is now on stage
  for (const arc of chatState.world.arcs) {
    if (arc && arc.status === "active" && inSceneSet.has(arc.npc)) {
      arc.status = "handover";
      arc.surfacedOnStage = true;
      arc.lastStepFloor = safeFloor;
    }
  }

  const activeList = chatState.world.arcs.filter((a) => a && a.status === "active");
  const finishedList = chatState.world.arcs.filter((a) => a && a.status !== "active");
  chatState.world.arcs = [...activeList, ...finishedList].slice(0, MAX_ARCS);
  return chatState.world.arcs;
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
 * Run isolated per-NPC updates with strict max cap (1..10), supporting off / core / all modes,
 * skipping deceased NPCs, and using a max-3 concurrency pool to reduce 429 bursts.
 */
export async function runIsolatedNpcUpdates(host, chatState, settings, latestReply, opts = {}) {
  const mode = opts.mode || settings.livingWorld?.isolatedMode || (settings.livingWorld?.isolatedNpcCalls ? "all" : "off");
  if (mode === "off") return { updated: [], totalTokens: 0 };

  const maxNpcs = Math.max(1, Math.min(10, Number(settings.livingWorld?.isolatedMaxNpcs) || 3));
  const narrativeReply = extractNarrativeForPresence(latestReply);
  const inScene = resolveEffectiveInScene(chatState, narrativeReply, { currentFloor: opts.currentFloor ?? null });
  const candidates = Object.keys(chatState.npcs || {}).filter((name) => {
    const card = chatState.npcs[name];
    if (!card || card.tracked === false || isDeceased(chatState, name)) return false;
    if (mode === "core" && resolveNpcTier(card) !== "core") return false;
    return true;
  });
  if (!candidates.length) return { updated: [], totalTokens: 0 };

  const tierRank = (name) => {
    const t = resolveNpcTier(chatState.npcs[name]);
    return t === "core" ? 0 : t === "normal" ? 1 : 2;
  };
  const inSceneSet = new Set(inScene);
  const ordered = [...candidates]
    .sort((a, b) => {
      const aIn = inSceneSet.has(a) ? 0 : 1;
      const bIn = inSceneSet.has(b) ? 0 : 1;
      if (aIn !== bIn) return aIn - bIn;
      return tierRank(a) - tierRank(b);
    })
    .slice(0, maxNpcs);

  const isoMaxTokens = Math.max(1536, Math.min(8192, Number(settings.api?.maxTokens) || 4096));
  const updated = [];
  let totalTokens = 0;
  let budgetExhausted = false;
  const concurrency = Math.min(3, ordered.length);
  let cursor = 0;

  const runWorker = async (workerIdx) => {
    while (cursor < ordered.length && !budgetExhausted) {
      const idx = cursor++;
      const name = ordered[idx];
      if (workerIdx > 0 && idx === workerIdx) {
        await new Promise((r) => setTimeout(r, workerIdx * 200));
      } else if (idx >= concurrency) {
        await new Promise((r) => setTimeout(r, 150));
      }
      if (budgetExhausted) break;

      const isIn = inSceneSet.has(name);
      const packet = buildIsolatedNpcPacket(chatState, name, latestReply, isIn);
      if (!packet) continue;

      const res = await callSubApi(
        host,
        settings,
        [
          { role: "system", content: "你是严格的防全知单角色幕后状态更新器。只输出合法 JSON 对象。" },
          { role: "user", content: packet }
        ],
        {
          kind: `isolated:${name}`,
          budget: opts.budget,
          maxTokens: isoMaxTokens,
          cardChars: JSON.stringify(chatState.npcs[name]).length
        }
      );
      totalTokens += res.tokens || 0;
      if (res.budgetBlocked) {
        budgetExhausted = true;
        break;
      }
      if (!res.ok) continue;

      const parsed = parseJsonRobust(res.text);
      if (!parsed.ok || !parsed.data || typeof parsed.data !== "object") continue;
      const patch = parsed.data[name] && typeof parsed.data[name] === "object" ? parsed.data[name] : parsed.data;
      const card = chatState.npcs[name];
      if (!card) continue;

      for (const k of ["位置", "当前在做", "当前状态", "生活状态", "心事", "当前目标", "接下来想做", "近期关键事件"]) {
        if (typeof patch[k] === "string" && patch[k].trim()) {
          card[k] = patch[k].trim();
        }
      }
      updated.push(name);
    }
  };

  await Promise.all(Array.from({ length: concurrency }, (_, w) => runWorker(w)));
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

    const inScene = resolveEffectiveInScene(chatState, recentText, { currentFloor: opts.currentFloor ?? null });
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
  return stripEjsTemplates(`<npc_life_parallel>\n${sections.join("\n\n")}\n</npc_life_parallel>`);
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

  const inScene = resolveEffectiveInScene(chatState, recentReply, {
    latestUserText,
    currentFloor,
    includeUserMention: true
  });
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

  // 1.5 Named anti-sycophancy stance locks for in-scene guarded / hostile NPCs
  const stanceLockLines = [];
  if (!isContinue && inScene.length) {
    for (const name of inScene) {
      const card = chatState.npcs?.[name];
      if (!card || card.tracked === false || isDeceased(chatState, name)) continue;
      const stance = resolveNpcStance(card);
      if (stance === "敌对") {
        stanceLockLines.push(
          `- 【${name} · 敌对立场锁】：对主角抱有明确敌意、利益死结或轻蔑算计。严禁被几句嘴炮、示弱或小恩小惠当场感化、原谅或倒戈；即使表面暂且微笑周旋，底色也必是利用、试探、狮子大开口或伺机反制，绝不白送情报或主动兜底。`
        );
      } else if (stance === "戒备") {
        stanceLockLines.push(
          `- 【${name} · 戒备立场锁】：只认实际筹码与自身利害，严禁无端自来熟或免费效劳；无对等利益时自然推脱、抬价或留一手。`
        );
      }
      if (stanceLockLines.length >= 3) break;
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

  // 2.5 One-shot Depth=1 aftermath ripple hook for unsurfaced off-stage interactions of in-scene NPCs (respects one-way stealth)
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
          !(it.visibility === "oneway" && Array.isArray(it.awareNpcs) && it.awareNpcs.length && !it.awareNpcs.includes(name)) &&
          !(Array.isArray(it.surfacedBy) && it.surfacedBy.includes(name)) &&
          it.summary
      );
      if (!ix) continue;
      const others = ix.npcs.filter((x) => x !== name);
      const stealthTag = ix.visibility === "oneway" ? "·仅该角色单向暗中知情，对方毫不知情" : "";
      interactionRippleLines.push(
        `- ${name}（近期与${others.join("、")}发生[${ix.kind || "互动"}${stealthTag}]${ix.location ? `@${ix.location}` : ""}）：${ix.summary}${ix.fallout ? `；留下余波：${ix.fallout}` : ""}`
      );
      if (interactionRippleLines.length >= 2) break;
    }
  }

  // 2.6 Off-stage Arc Handover & Concluded Arc One-Shot Ripple (0 extra requests, capped)
  const arcHandoverLines = [];
  const arcRippleLines = [];
  if (!isContinue && settings.livingWorld?.arcIntensity !== "off") {
    const arcs = Array.isArray(chatState.world?.arcs) ? chatState.world.arcs : [];
    for (const arc of arcs) {
      if (!arc || !arc.npc || !chatState.npcs?.[arc.npc] || isDeceased(chatState, arc.npc)) continue;
      if (arc.status === "active") {
        const arcAncs = extractLocationAnchors(String(arc.location || ""));
        const playerVisitingLoc =
          Boolean(latestUserText) &&
          Boolean(arcAncs.some((anc) => anc && latestUserText.includes(anc)));
        if ((inScene.includes(arc.npc) || playerVisitingLoc) && arcHandoverLines.length < 1) {
          const pTag = arc.partner ? `（牵涉${arc.partner}）` : "";
          arcHandoverLines.push(
            `- ${arc.npc}${pTag} 正在进行的「${arc.title || arc.motif}」（第${arc.step}/${arc.totalSteps}拍${arc.location ? ` @${arc.location}` : ""}）：${arc.lastBeatSummary || "风波正酣"}。请顺当前剧情自然交棒，允许主角直接介入、碰撞或旁观余波（严禁机械旁白剧透）。`
          );
        }
      } else if (
        arc.status === "done" &&
        !arc.surfacedOnStage &&
        inScene.includes(arc.npc) &&
        (arc.fallout || arc.lastBeatSummary) &&
        arcRippleLines.length < 2
      ) {
        const pTag = arc.partner ? `（涉及${arc.partner}）` : "";
        arcRippleLines.push(
          `- ${arc.npc}${pTag} 刚经历「${arc.title || arc.motif}」：${arc.fallout || arc.lastBeatSummary}`
        );
      }
    }
  }

  // Throttle combined ripple lines to <= 2 (prioritize arc ripples, then interaction ripples)
  const remainIxCap = Math.max(0, 2 - arcRippleLines.length);
  if (interactionRippleLines.length > remainIxCap) {
    interactionRippleLines.length = remainIxCap;
  }

  // 2.7 In-Scene & Third-Party Relation Undercurrents (max 2, enforces one-way secret boundaries)
  const relationLines = [];
  const relations = Array.isArray(chatState.world?.relations) ? chatState.world.relations : [];
  if (!isContinue && inScene.length && relations.length) {
    const TENSION_REL_RE = /^(结怨|戒备|情敌|掌握把柄|暗中掌握\/盯梢|人情|盟友|上下级)$/;
    const seenPair = new Set();
    // Both in scene
    for (let i = 0; i < inScene.length && relationLines.length < 2; i++) {
      for (let j = i + 1; j < inScene.length && relationLines.length < 2; j++) {
        const a = inScene[i];
        const b = inScene[j];
        const rel = findPairRelation(chatState, a, b);
        if (!rel || !TENSION_REL_RE.test(rel.tag || "")) continue;
        const sig = [a, b].sort().join("|");
        seenPair.add(sig);
        const secretNote = rel.secretTo
          ? `（仅「${rel.secretTo}」单向知情，另一方毫不知情，严禁让不知情方提前警觉！）`
          : "";
        relationLines.push(
          `- ${a} × ${b} [${rel.tag}]：${rel.note || "彼此有暗流"}${secretNote}（同场互动按此关系张力演出，严禁无缘无故亲如一家）。`
        );
      }
    }
    // Third-party mention (A in scene, B off-stage mentioned in prose/user text)
    if (relationLines.length < 2) {
      const focusMentionBlob = [extractNarrativeForPresence(recentReply).slice(-450), latestUserText]
        .filter(Boolean)
        .join("\n");
      if (focusMentionBlob) {
        const inSceneSet = new Set(inScene);
        for (const [bName, bCard] of Object.entries(chatState.npcs || {})) {
          if (relationLines.length >= 2) break;
          if (!bCard || inSceneSet.has(bName) || isDeceased(chatState, bName)) continue;
          if (!textMentionsNpc(focusMentionBlob, bName, bCard.aliases)) continue;
          for (const aName of inScene) {
            if (relationLines.length >= 2) break;
            const sig = [aName, bName].sort().join("|");
            if (seenPair.has(sig)) continue;
            const rel = findPairRelation(chatState, aName, bName);
            if (!rel || !TENSION_REL_RE.test(rel.tag || "")) continue;
            if (rel.secretTo && rel.secretTo !== aName) continue;
            seenPair.add(sig);
            relationLines.push(
              `- 对话提及「${bName}」，而「${aName}」对其存有[${rel.tag}${rel.note ? `：${rel.note}` : ""}]，神色与措辞自然带出该态度。`
            );
          }
        }
      }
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
          playerName,
          playerLocation: chatState.playerLocation || ""
        })
      : null;

  if (
    !returningLines.length &&
    !stanceLockLines.length &&
    !secretLines.length &&
    !interactionRippleLines.length &&
    !arcHandoverLines.length &&
    !arcRippleLines.length &&
    !relationLines.length &&
    !encounter
  ) {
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

  if (stanceLockLines.length) {
    blocks.push(
      "【在场角色对主角立场锁定（严防无底线亲人洗白）】\n" + stanceLockLines.join("\n")
    );
  }

  if (relationLines.length) {
    blocks.push(
      "【在场人物关系暗流与第三方反应】\n" + relationLines.join("\n")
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

  if (arcHandoverLines.length) {
    blocks.push(
      "【幕后支线撞入现场（自然交棒主剧情）】\n" +
        arcHandoverLines.join("\n")
    );
  }

  if (arcRippleLines.length) {
    blocks.push(
      "【在场 NPC 近期幕后大事件余波（只露痕迹勿机械报幕）】\n" +
        "（严禁见面就背日志汇报经过！请自然体现在神态、伤痕/随身物或语气反差中；若对话有自然切口，角色可借机试探、求助、打听门路或谈条件，主角不接茬则不强行展开。）\n" +
        arcRippleLines.join("\n")
    );
  }

  if (encounter) {
    const deltaNote = encounter.reunion?.compactText ? `（${encounter.reunion.compactText}）` : "";
    const hostileTag = encounter.stance === "敌对" ? "（注意该角色当前对主角持「敌对」立场，绝不热络寒暄！）" : "";
    if (encounter.kind === "pinned") {
      blocks.push(
        "【玩家指定本轮偶遇（高优先自然切入）】\n" +
          `- 请在本轮顺着当前剧情节奏自然安排「${encounter.npc}」${encounter.location ? `（@${encounter.location}）` : ""}登场或照面${deltaNote}${hostileTag}；仅当玩家 OOC 明确禁止时才跳过。`
      );
    } else if (encounter.kind === "homecoming") {
      blocks.push(
        "【回家 / 来访照面（请核对空间）】\n" +
          `- ${encounter.npc} 当前位于「${encounter.location}」${deltaNote}${hostileTag}。若主角本轮确实回家/进门，请自然衔接照面。`
      );
    } else if (encounter.kind === "same_place") {
      blocks.push(
        "【同地自然碰面】\n" +
          `- ${encounter.npc} 当前位于「${encounter.location}」${deltaNote}${hostileTag}。除非剧情处于反锁私密独处或空间明显不符，请自然安排二人同地碰面或擦肩交锋。`
      );
    } else if (encounter.kind === "same_area") {
      blocks.push(
        `【同区域自然擦肩（主角正处于「${chatState.playerLocation || encounter.matchedAnchor}」一带）】\n` +
          `- ${encounter.npc} 此刻同样在「${encounter.location}」${deltaNote}${hostileTag}。请结合二人行动方向自然安排在街市/山道/大堂等开放地带擦肩撞见（若主角在反锁室内则跳过）。`
      );
    } else if (encounter.kind === "boss_dispatch") {
      const dispatchActor = encounter.minionNpc
        ? `派其手下「${encounter.minionNpc}」带人前去`
        : `派「${encounter.bossNpc}」势力的眼线、杀手或势力杂兵前去`;
      const spaceRule = encounter.doorLocked
        ? "主角当前在反锁屋内，严禁穿墙瞬移！请演成门外/窗外出现可疑眼线踩点、被塞入警告信或门外埋伏围堵的压迫悬念。"
        : "若处于公共区、野外或半途，可自然演成被盯梢、故意碰瓷挑衅、半路堵截或暗中试探；注意对方按势力风声寻迹而来，严禁透视主角隐藏秘密。";
      blocks.push(
        "【反派势力幕后发难（派手下 / 杂兵找麻烦 · Boss 稳坐幕后勿亲自逛街）】\n" +
          `- ${encounter.reason}。本轮请勿让「${encounter.bossNpc}」亲自大街偶遇，而是由其${dispatchActor}试探或找主角麻烦。${spaceRule}`
      );
    } else if (encounter.kind === "hostile_stalk") {
      const spaceRule = encounter.doorLocked
        ? "主角当前房门已反锁，严禁穿墙瞬移！如确有刺杀/潜入意图只可演门窗外窥伺异响，否则演成远处人群冷冷一瞥或离去前留下的暗中威胁感。"
        : "非降智送人头：若主角在安全区或人多处，请演成远处盯梢踩点、冷眼擦肩或试探底细；若在野外/暗巷或孤身落单且占优，可自然发难、堵路或截胡。";
      blocks.push(
        "【敌对角色盯梢 / 狭路试探】\n" +
          `- ${encounter.npc}${encounter.location ? `（@${encounter.location}）` : ""}：${encounter.reason}${deltaNote}。${spaceRule}`
      );
    } else if (encounter.dramaticTag === "dramatic") {
      const arrivalNote = encounter.travelArrived ? "（对方先前因相距较远已动身一路寻来，此刻刚巧赶到附近）" : "";
      const temperNote =
        encounter.temperament === "clingy"
          ? "其性情粘人急切，忍耐到头后直接找上门来，自带醋意或直白粘人反应。"
          : encounter.temperament === "restrained"
            ? "其性情高冷傲娇/强自克制，绝不直白承认想念，只能编个蹩脚借口折返或在门缝/阴影里偷偷瞧一眼。"
            : "";
      const lockGuide = encounter.doorLocked
        ? "注意：房门已反锁，严禁穿墙瞬移！请自然演成门把手突然被拧动、门外敲门/唤名或门口徘徊犹豫的脚步声悬念。"
        : "可自然演成深夜来访、找借口折返敲门、偷偷来看主角在干什么，或推门撞破当下修罗场。";
      blocks.push(
        "【高亲密夜访 / 偷偷探看 / 修罗场切入】\n" +
          `- ${encounter.npc}${encounter.location ? `（@${encounter.location}）` : ""}：${encounter.reason}${deltaNote}。${arrivalNote}${temperNote}${lockGuide}`
      );
    } else if (encounter.kind === "affection_seek") {
      const arrivalNote = encounter.travelArrived ? "（对方先前因相距较远已动身一路寻来，此刻刚巧赶到附近）" : "";
      const actGuide =
        encounter.temperament === "clingy"
          ? "该角色性情粘人直球，因惦记压不住直接主动找过来凑近主角，追问方才去哪了或黏在身旁确认你在做什么。"
          : encounter.temperament === "restrained"
            ? "该角色性情傲娇/高冷克制（或虽陷纠缠仍嘴硬），绝不承认是专门想你而来！请演成被主角发现他在拐角/远方暗中偷偷看着，或硬着头皮拿“顺路/公务/拿东西”当借口掩饰尴尬。"
            : "该角色性情温和自然，找个顺理成章的小借口（送点东西、顺路经过来看看你忙完没）自然来到主角视野里看看你在干什么。";
      blocks.push(
        "【高亲密主动寻觅 / 偷偷探看】\n" +
          `- ${encounter.npc}${encounter.location ? `（@${encounter.location}）` : ""}：${encounter.reason}${deltaNote}。${arrivalNote}${actGuide}`
      );
    } else if (encounter.dramaticTag === "crisis") {
      blocks.push(
        "【危局第三方介入（增援 / 搅局）】\n" +
          `- ${encounter.npc}${encounter.location ? `（@${encounter.location}）` : ""}：${encounter.reason}${deltaNote}${hostileTag}。请结合战局/潜行发展自然让其增援、观望或趁乱切入。`
      );
    } else {
      blocks.push(
        "【自然偶遇 / 顺路照面】\n" +
          `- ${encounter.npc}${encounter.location ? `（@${encounter.location}）` : ""}：${encounter.reason}${deltaNote}${hostileTag}。除非与主角 OOC 明确指令冲突或当前处于封闭密室，否则请顺当下行为节奏自然安排其现身或顺路照面。`
      );
    }
  }

  return stripEjsTemplates(`<npc_life_stage>\n${blocks.join("\n\n")}\n</npc_life_stage>`);
}
