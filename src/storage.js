import {
  ISOLATED_MODES,
  KEYS,
  MAX_ARCS,
  MAX_FLOOR_SNAPSHOTS,
  MAX_RELATIONS,
  NPC_STANCES,
  NPC_TIERS,
  REASONING_EFFORT_LEVELS,
  WB_PRESETS,
  createBlankNpcCard,
  createDefaultSettings,
  createEmptyChatState
} from "./constants.js";
import { normalizeAliases } from "./text.js";

function deepClone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

export function sanitizeApiProfile(raw = {}, fallbackIdx = 0) {
  const src = raw && typeof raw === "object" ? raw : {};
  const id = String(src.id || `prof_${Date.now().toString(36)}_${fallbackIdx}`).trim();
  const model = String(src.model || "").trim();
  const apiurl = String(src.apiurl || "").trim();
  const name = String(src.name || model || apiurl || `配置 ${fallbackIdx + 1}`).trim();
  const temp = Number(src.temperature);
  const maxTok = Number(src.maxTokens);
  const timeout = Number(src.timeoutSec);
  const rawEffort = String(src.reasoningEffort || "default").trim().toLowerCase();
  const reasoningEffort = REASONING_EFFORT_LEVELS.includes(rawEffort) ? rawEffort : "default";
  return {
    id,
    name,
    apiurl,
    key: String(src.key || "").trim(),
    model,
    direct: src.direct !== false,
    temperature: Number.isFinite(temp) ? Math.max(0, Math.min(2, temp)) : 0.5,
    sendTemperature: src.sendTemperature !== false,
    reasoningEffort,
    extraBody: String(src.extraBody || "").trim(),
    maxTokens: Number.isFinite(maxTok) && maxTok > 0 ? Math.round(maxTok) : 4096,
    timeoutSec: Number.isFinite(timeout) ? Math.max(15, Math.min(240, Math.round(timeout))) : 90
  };
}

function mergeSettings(raw) {
  const base = createDefaultSettings();
  if (!raw || typeof raw !== "object") return base;
  const lwRaw = raw.livingWorld || {};
  const validFriction =
    lwRaw.worldFriction === "realistic" || lwRaw.worldFriction === "hardcore" ? lwRaw.worldFriction : "gentle";
  const validFreq =
    lwRaw.encounterFrequency === "off" ||
    lwRaw.encounterFrequency === "low" ||
    lwRaw.encounterFrequency === "high"
      ? lwRaw.encounterFrequency
      : "normal";
  const validArcIntensity =
    lwRaw.arcIntensity === "off" || lwRaw.arcIntensity === "lively" ? lwRaw.arcIntensity : "normal";
  const rawDepth = Number(lwRaw.stageInjectDepth);
  const stageInjectDepth = Number.isFinite(rawDepth) ? Math.max(0, Math.min(5, Math.round(rawDepth))) : 1;
  const stageInjectRole = lwRaw.stageInjectRole === "user" ? "user" : "system";
  const rawInterval = Number(raw.autoUpdateInterval);
  const autoUpdateInterval = Number.isFinite(rawInterval) ? Math.max(1, Math.min(5, Math.round(rawInterval))) : 1;

  const profiles = Array.isArray(raw.apiProfiles)
    ? raw.apiProfiles.filter((p) => p && typeof p === "object").map((p, idx) => sanitizeApiProfile(p, idx))
    : [];
  const activeId = String(raw.activeApiProfileId || "").trim();
  const activeApiProfileId = profiles.some((p) => p.id === activeId) ? activeId : "";
  const rawApiEffort = String(raw.api?.reasoningEffort || "default").trim().toLowerCase();
  const validApiEffort = REASONING_EFFORT_LEVELS.includes(rawApiEffort) ? rawApiEffort : "default";
  const validIsolatedMode = ISOLATED_MODES.includes(lwRaw.isolatedMode)
    ? lwRaw.isolatedMode
    : lwRaw.isolatedNpcCalls === true
      ? "all"
      : "off";
  const rawIsolatedMax = Number(lwRaw.isolatedMaxNpcs);
  const isolatedMaxNpcs = Number.isFinite(rawIsolatedMax)
    ? Math.max(1, Math.min(10, Math.round(rawIsolatedMax)))
    : base.livingWorld.isolatedMaxNpcs;
  const rawMaxSubCalls = Number(raw.cost?.maxSubApiCallsPerTurn);
  const maxSubApiCallsPerTurn = Number.isFinite(rawMaxSubCalls)
    ? Math.max(0, Math.min(20, Math.round(rawMaxSubCalls)))
    : base.cost.maxSubApiCallsPerTurn;

  return {
    ...base,
    ...raw,
    autoUpdateInterval,
    apiProfiles: profiles,
    activeApiProfileId,
    api: {
      ...base.api,
      ...(raw.api || {}),
      sendTemperature: raw.api?.sendTemperature !== false,
      reasoningEffort: validApiEffort,
      extraBody: String(raw.api?.extraBody || "").trim()
    },
    worldbook: {
      ...base.worldbook,
      ...(raw.worldbook || {}),
      excludeKeywords: Array.isArray(raw.worldbook?.excludeKeywords)
        ? raw.worldbook.excludeKeywords
        : base.worldbook.excludeKeywords,
      customFields: Array.isArray(raw.worldbook?.customFields) && raw.worldbook.customFields.length
        ? raw.worldbook.customFields
        : [...WB_PRESETS.full]
    },
    livingWorld: {
      ...base.livingWorld,
      ...lwRaw,
      updateOnChatSwitch: lwRaw.updateOnChatSwitch !== false,
      stageInjectEnabled: lwRaw.stageInjectEnabled !== false,
      stageInjectDepth,
      stageInjectRole,
      npcInteractionsEnabled: lwRaw.npcInteractionsEnabled !== false,
      arcIntensity: validArcIntensity,
      encounterFrequency: validFreq,
      worldFriction: validFriction,
      isolatedMode: validIsolatedMode,
      isolatedNpcCalls: validIsolatedMode !== "off",
      isolatedMaxNpcs
    },
    cost: {
      ...base.cost,
      ...(raw.cost || {}),
      maxSubApiCallsPerTurn,
      maxNpcsPerUpdate: Number.isFinite(Number(raw.cost?.maxNpcsPerUpdate))
        ? Math.max(0, Math.min(20, Math.round(Number(raw.cost.maxNpcsPerUpdate))))
        : base.cost.maxNpcsPerUpdate
    },
    customSegments: Array.isArray(raw.customSegments) ? raw.customSegments : []
  };
}

const EMPTY_CARD_SENTINEL_RE = /^(无|没有|暂无|已清空|已解决|已放弃|已暴露|已恢复|痊愈|无伤)$/i;

/**
 * Sanitize an NPC card (strips legacy physio/romance bloat during migration or model merge).
 */
export function sanitizeNpcCard(name, raw = {}) {
  const card = createBlankNpcCard();
  const src = raw && typeof raw === "object" ? raw : {};
  const strFields = [
    "身份锚点", "位置", "当前在做", "当前状态", "生活状态",
    "心事", "藏起来的打算", "当前目标", "接下来想做", "近期关键事件",
    "衣物/随身物", "伤势/体力"
  ];
  for (const k of strFields) {
    if (src[k] != null) {
      const cleaned = String(src[k]).trim();
      card[k] = (k === "藏起来的打算" || k === "伤势/体力") && EMPTY_CARD_SENTINEL_RE.test(cleaned) ? "" : cleaned;
    }
  }
  const rawStance = String(src["对主角立场"] || src["对主角态度"] || src.stance || "").trim();
  card["对主角立场"] = NPC_STANCES.includes(rawStance) ? rawStance : "";
  const extraAliases = [];
  if (src["曾用名"]) extraAliases.push(String(src["曾用名"]));
  if (Array.isArray(src.aliases)) extraAliases.push(...src.aliases);
  if (Array.isArray(src["别名"])) extraAliases.push(...src["别名"]);
  card.aliases = normalizeAliases(extraAliases, name);
  card.tracked = src.tracked !== false;
  const rawTier = String(src.tier || "").trim();
  card.tier = NPC_TIERS.includes(rawTier) ? rawTier : "normal";
  card.tierLocked = Boolean(src.tierLocked);
  if (src.lastUpdatedFloor != null && Number.isSafeInteger(Number(src.lastUpdatedFloor))) {
    card.lastUpdatedFloor = Number(src.lastUpdatedFloor);
  }

  if (Array.isArray(src["未完成事项"])) {
    card["未完成事项"] = src["未完成事项"]
      .filter((x) => x && typeof x === "object" && (x["内容"] || x.content))
      .slice(-12)
      .map((x, idx) => ({
        编号: String(x["编号"] || idx + 1),
        状态: String(x["状态"] || "进行中"),
        时间: String(x["时间"] || ""),
        内容: String(x["内容"] || x.content || "").trim(),
        结果: String(x["结果"] || "").trim()
      }));
  }

  if (src.lastSeenFloor != null && Number.isSafeInteger(Number(src.lastSeenFloor))) {
    card.lastSeenFloor = Number(src.lastSeenFloor);
  }
  if (typeof src.lastSeenTime === "string" && src.lastSeenTime.trim()) {
    card.lastSeenTime = src.lastSeenTime.trim();
  }
  if (src.leaveSnapshot && typeof src.leaveSnapshot === "object") {
    const snap = src.leaveSnapshot;
    card.leaveSnapshot = {
      floor: Number.isSafeInteger(Number(snap.floor)) ? Number(snap.floor) : -1,
      storyTime: String(snap.storyTime || "").trim(),
      位置: String(snap["位置"] || "").trim(),
      当前状态: String(snap["当前状态"] || "").trim(),
      "衣物/随身物": String(snap["衣物/随身物"] || "").trim(),
      "伤势/体力": String(snap["伤势/体力"] || "").trim(),
      未完成数: Math.max(0, Math.round(Number(snap["未完成数"]) || 0))
    };
  }
  if (src.bondScore != null && Number.isFinite(Number(src.bondScore)) && Number(src.bondScore) > 0) {
    card.bondScore = Math.max(0, Math.min(100, Math.round(Number(src.bondScore))));
  }
  if (src.intimateTurns != null && Number.isFinite(Number(src.intimateTurns)) && Number(src.intimateTurns) > 0) {
    card.intimateTurns = Math.max(0, Math.round(Number(src.intimateTurns)));
  }
  if (src.hostilityScore != null && Number.isFinite(Number(src.hostilityScore)) && Number(src.hostilityScore) > 0) {
    card.hostilityScore = Math.max(0, Math.min(100, Math.round(Number(src.hostilityScore))));
  }
  if (src.bossPressure != null && Number.isFinite(Number(src.bossPressure)) && Number(src.bossPressure) > 0) {
    card.bossPressure = Math.max(0, Math.min(100, Math.round(Number(src.bossPressure))));
  }
  if (src.bossLastDispatchFloor != null && Number.isSafeInteger(Number(src.bossLastDispatchFloor))) {
    card.bossLastDispatchFloor = Number(src.bossLastDispatchFloor);
  }
  if (src.bossPeakFloor != null && Number.isSafeInteger(Number(src.bossPeakFloor))) {
    card.bossPeakFloor = Number(src.bossPeakFloor);
  }
  if (src.seekingSinceFloor != null && Number.isSafeInteger(Number(src.seekingSinceFloor))) {
    card.seekingSinceFloor = Number(src.seekingSinceFloor);
  }
  return card;
}

/**
 * Load global v4 settings; on first launch perform one-way non-destructive migration from legacy 3.6 Bifa.
 */
export function loadSettings(host) {
  const saved = host.storage.readGlobal(KEYS.SETTINGS);
  if (saved && typeof saved === "object") {
    return mergeSettings(saved);
  }

  const settings = createDefaultSettings();
  const legacy = host.storage.readLegacyGlobal?.();
  if (legacy && (legacy.bifaSettings || legacy.npcLifeSettings)) {
    const bf = legacy.bifaSettings || {};
    const nl = legacy.npcLifeSettings || {};
    const api = bf["接口"] || {};

    if (api.apiurl) settings.api.apiurl = String(api.apiurl).trim();
    if (api.key) settings.api.key = String(api.key).trim();
    if (api.model) settings.api.model = String(api.model).trim();
    if (typeof api["直连"] === "boolean") settings.api.direct = api["直连"];
    if (Number.isFinite(Number(api["温度"]))) settings.api.temperature = Number(api["温度"]);
    if (Number.isFinite(Number(api["最大令牌"])) && Number(api["最大令牌"]) > 0) {
      settings.api.maxTokens = Number(api["最大令牌"]);
    }

    const legacySegs = Array.isArray(bf["提示词"]?.["自定义段"])
      ? bf["提示词"]["自定义段"]
      : Array.isArray(bf["自定义段"])
        ? bf["自定义段"]
        : [];
    if (legacySegs.length) {
      settings.customSegments = legacySegs
        .filter((s) => s && typeof s === "object" && (s["内容"] || s.content))
        .map((s, idx) => ({
          id: String(s.id || `seg_${idx + 1}`),
          name: String(s["名称"] || s.name || `自定义段 ${idx + 1}`),
          role: String(s.role || s["角色"] || "system"),
          position: String(s["锚点"] || s["位置"] || s.position || "最前"),
          enabled: s["启用"] !== false && s.enabled !== false,
          content: String(s["内容"] || s.content || "")
        }));
    }

    if (bf["更新"]?.["世界书写入"] === "角色卡主世界书") settings.worldbook.writeTarget = "primary";
    else if (bf["更新"]?.["世界书写入"] === "关闭") settings.worldbook.writeTarget = "off";
    else settings.worldbook.writeTarget = "chat";
    if (typeof bf["更新"]?.["预填充"] === "boolean") settings.prefillJson = bf["更新"]["预填充"];

    if (typeof nl.enabled === "boolean") settings.enabled = nl.enabled;
    if (typeof nl.compactPrompt === "boolean") settings.compactPrompt = nl.compactPrompt;
    if (typeof nl.isolatedNpcCalls === "boolean") {
      settings.livingWorld.isolatedNpcCalls = nl.isolatedNpcCalls;
      if (nl.isolatedNpcCalls) settings.livingWorld.isolatedMode = "all";
    }
    if (Number.isFinite(Number(nl.isolatedMaxNpcs))) {
      settings.livingWorld.isolatedMaxNpcs = Math.max(1, Math.min(10, Math.round(Number(nl.isolatedMaxNpcs))));
    }
    if (typeof nl.fateClocks === "boolean") settings.livingWorld.fateClocks = nl.fateClocks;
    if (typeof nl.godView === "boolean") settings.livingWorld.godView = nl.godView;
    if (typeof nl.autoScanWorldbook === "boolean") settings.livingWorld.autoScanWorldbook = nl.autoScanWorldbook;
    if (Number.isFinite(Number(nl.maxSubApiCallsPerTurn))) {
      settings.cost.maxSubApiCallsPerTurn = Math.max(0, Math.min(20, Math.round(Number(nl.maxSubApiCallsPerTurn))));
    }
    if (Number.isFinite(Number(nl.worldbookCharCap))) {
      settings.cost.worldbookCharCap = Math.max(1000, Math.min(30000, Number(nl.worldbookCharCap)));
    }
    if (typeof nl.tokenSlimMode === "boolean") settings.cost.tokenSlimMode = nl.tokenSlimMode;

    settings._migratedFromLegacy = true;
    saveSettings(host, settings);
  }
  return settings;
}

export function saveSettings(host, settings) {
  const merged = mergeSettings(settings);
  host.storage.writeGlobal(KEYS.SETTINGS, merged);
  return merged;
}

export function normalizeChatState(raw) {
  const base = createEmptyChatState();
  if (!raw || typeof raw !== "object") return base;
  const npcs = {};
  if (raw.npcs && typeof raw.npcs === "object") {
    for (const [name, card] of Object.entries(raw.npcs)) {
      const cleanName = String(name || "").trim();
      if (!cleanName) continue;
      npcs[cleanName] = sanitizeNpcCard(cleanName, card);
    }
  }
  const w = raw.world && typeof raw.world === "object" ? raw.world : {};
  const em = w.encounterMeta && typeof w.encounterMeta === "object" ? w.encounterMeta : {};
  const cleanCooldowns = {};
  if (em.cooldowns && typeof em.cooldowns === "object") {
    for (const [k, v] of Object.entries(em.cooldowns)) {
      if (k && Number.isFinite(Number(v))) cleanCooldowns[k] = Number(v);
    }
  }
  const cleanSecretRepeat = {};
  if (em.secretRepeat && typeof em.secretRepeat === "object") {
    for (const [k, v] of Object.entries(em.secretRepeat)) {
      if (k && v && typeof v === "object" && v.hash) {
        cleanSecretRepeat[k] = {
          hash: String(v.hash),
          count: Math.max(1, Math.round(Number(v.count) || 1))
        };
      }
    }
  }
  return {
    ...base,
    storyTime: String(raw.storyTime || ""),
    playerLocation: String(raw.playerLocation || "").trim(),
    lastProcessedFloor: Number.isFinite(Number(raw.lastProcessedFloor)) ? Number(raw.lastProcessedFloor) : -1,
    updateCount: Number(raw.updateCount) || 0,
    lastUpdateAt: Number(raw.lastUpdateAt) || 0,
    snapshotFloors: Array.isArray(raw.snapshotFloors)
      ? raw.snapshotFloors.filter((x) => Number.isSafeInteger(x))
      : [],
    npcs,
    world: {
      ledger: {
        knows: Array.isArray(w.ledger?.knows) ? w.ledger.knows : [],
        events: Array.isArray(w.ledger?.events) ? w.ledger.events : []
      },
      rumors: Array.isArray(w.rumors) ? w.rumors : [],
      queue: Array.isArray(w.queue) ? w.queue : [],
      trends: Array.isArray(w.trends) ? w.trends : [],
      interactions: Array.isArray(w.interactions)
        ? w.interactions
            .filter((it) => it && typeof it === "object" && Array.isArray(it.npcs) && it.npcs.length >= 2 && it.summary)
            .map((it) => ({
              id: String(it.id || `ix_${Date.now().toString(36)}`),
              kind: String(it.kind || "互动").trim().slice(0, 8) || "互动",
              npcs: Array.from(new Set(it.npcs.map((n) => String(n || "").trim()).filter(Boolean))),
              location: String(it.location || "").trim(),
              summary: String(it.summary || "").trim(),
              fallout: String(it.fallout || "").trim(),
              surfacedBy: Array.isArray(it.surfacedBy)
                ? Array.from(new Set(it.surfacedBy.map((n) => String(n || "").trim()).filter(Boolean)))
                : [],
              visibility: it.visibility === "oneway" ? "oneway" : "mutual",
              awareNpcs: Array.isArray(it.awareNpcs)
                ? Array.from(new Set(it.awareNpcs.map((n) => String(n || "").trim()).filter(Boolean)))
                : [],
              storyTime: String(it.storyTime || "").trim(),
              createdAt: Number(it.createdAt) || Date.now()
            }))
        : [],
      relations: Array.isArray(w.relations)
        ? w.relations
            .filter((r) => r && typeof r === "object" && Array.isArray(r.npcs) && r.npcs.length >= 2)
            .slice(0, MAX_RELATIONS)
            .map((r) => {
              const pair = Array.from(new Set(r.npcs.map((n) => String(n || "").trim()).filter(Boolean))).slice(0, 2);
              return pair.length >= 2
                ? {
                    id: String(r.id || `rel_${Date.now().toString(36)}`),
                    npcs: pair,
                    tag: String(r.tag || "关联").trim().slice(0, 12) || "关联",
                    note: String(r.note || "").trim().slice(0, 160),
                    secretTo: String(r.secretTo || "").trim(),
                    updatedFloor: Number.isSafeInteger(Number(r.updatedFloor)) ? Number(r.updatedFloor) : -1,
                    storyTime: String(r.storyTime || "").trim()
                  }
                : null;
            })
            .filter(Boolean)
        : [],
      clocks: Array.isArray(w.clocks) ? w.clocks : [],
      deceased: w.deceased && typeof w.deceased === "object" ? w.deceased : {},
      clockScanHashes: Array.isArray(w.clockScanHashes) ? w.clockScanHashes : [],
      lastStoryDate: String(w.lastStoryDate || ""),
      encounterMeta: {
        pinnedNpc: String(em.pinnedNpc || "").trim(),
        blockedNpcs: Array.isArray(em.blockedNpcs)
          ? Array.from(new Set(em.blockedNpcs.map((n) => String(n || "").trim()).filter(Boolean)))
          : [],
        cooldowns: cleanCooldowns,
        lastInScene: Array.isArray(em.lastInScene)
          ? Array.from(new Set(em.lastInScene.map((n) => String(n || "").trim()).filter(Boolean)))
          : [],
        lastInSceneFloor: Number.isSafeInteger(Number(em.lastInSceneFloor)) ? Number(em.lastInSceneFloor) : -1,
        secretRepeat: cleanSecretRepeat,
        lastGlobalEncounterFloor: Number.isSafeInteger(Number(em.lastGlobalEncounterFloor))
          ? Number(em.lastGlobalEncounterFloor)
          : -1
      },
      arcs: Array.isArray(w.arcs)
        ? w.arcs
            .filter((a) => a && typeof a === "object" && (a.npc || a.title))
            .slice(0, MAX_ARCS)
            .map((a) => ({
              id: String(a.id || `arc_${Date.now().toString(36)}`),
              npc: String(a.npc || "").trim(),
              partner: String(a.partner || "").trim(),
              title: String(a.title || "").trim(),
              motif: String(a.motif || "").trim(),
              status: a.status === "done" || a.status === "handover" ? a.status : "active",
              step: Math.max(1, Math.min(6, Math.round(Number(a.step) || 1))),
              totalSteps: Math.max(2, Math.min(4, Math.round(Number(a.totalSteps) || 3))),
              outcomeTone: String(a.outcomeTone || "").trim(),
              lastBeatSummary: String(a.lastBeatSummary || "").trim(),
              fallout: String(a.fallout || "").trim(),
              location: String(a.location || "").trim(),
              surfacedOnStage: Boolean(a.surfacedOnStage),
              startedFloor: Number.isSafeInteger(Number(a.startedFloor)) ? Number(a.startedFloor) : -1,
              lastStepFloor: Number.isSafeInteger(Number(a.lastStepFloor)) ? Number(a.lastStepFloor) : -1,
              lastStoryTime: String(a.lastStoryTime || "").trim()
            }))
        : [],
      arcMeta: (() => {
        const am = w.arcMeta && typeof w.arcMeta === "object" ? w.arcMeta : {};
        const cleanTitles = {};
        if (am.npcRecentTitles && typeof am.npcRecentTitles === "object") {
          for (const [k, list] of Object.entries(am.npcRecentTitles)) {
            if (!k || !Array.isArray(list)) continue;
            cleanTitles[k] = list.map((x) => String(x || "").trim()).filter(Boolean).slice(-3);
          }
        }
        const cleanTrack = {};
        if (am.npcActivityTrack && typeof am.npcActivityTrack === "object") {
          for (const [k, tr] of Object.entries(am.npcActivityTrack)) {
            if (!k || !tr || typeof tr !== "object") continue;
            cleanTrack[k] = {
              lastLoc: String(tr.lastLoc || "").trim(),
              staleCount: Math.max(0, Math.round(Number(tr.staleCount) || 0)),
              locStaleCount: Math.max(0, Math.round(Number(tr.locStaleCount) || 0)),
              recent: Array.isArray(tr.recent)
                ? tr.recent.map((x) => String(x || "").trim()).filter(Boolean).slice(-3)
                : [],
              lastStoryTime: String(tr.lastStoryTime || "").trim()
            };
          }
        }
        return {
          nextArcFloor: Number.isSafeInteger(Number(am.nextArcFloor)) ? Number(am.nextArcFloor) : -1,
          recentMotifs: Array.isArray(am.recentMotifs)
            ? am.recentMotifs.map((x) => String(x || "").trim()).filter(Boolean).slice(-6)
            : [],
          npcRecentTitles: cleanTitles,
          npcActivityTrack: cleanTrack
        };
      })()
    }
  };
}

/**
 * Load current chat state (with automatic one-way migration from legacy 3.6 chat snapshot if v4 chat state is empty).
 */
export function loadChatState(host) {
  const saved = host.storage.readChatMeta(KEYS.CHAT_STATE);
  if (saved && typeof saved === "object") {
    return normalizeChatState(saved);
  }

  const state = createEmptyChatState();
  state.snapshotFloors = [];

  const legacy = host.storage.readLegacyChat?.();
  if (legacy) {
    const snap = legacy.bifaSnap;
    if (snap?.NPC && typeof snap.NPC === "object") {
      for (const [name, card] of Object.entries(snap.NPC)) {
        state.npcs[name] = sanitizeNpcCard(name, card);
      }
      state.storyTime = String(snap["剧情时间"] || "");
      state.lastProcessedFloor = Number.isFinite(Number(snap["楼层"])) ? Number(snap["楼层"]) : -1;
    }
    const wd = legacy.worldData;
    if (wd && typeof wd === "object") {
      if (Array.isArray(wd.clocks)) state.world.clocks = deepClone(wd.clocks);
      if (wd.deceased && typeof wd.deceased === "object") state.world.deceased = deepClone(wd.deceased);
      if (Array.isArray(wd.clockScanHashes)) state.world.clockScanHashes = [...wd.clockScanHashes];
      if (wd.lastStoryDate) state.world.lastStoryDate = String(wd.lastStoryDate);
      if (Array.isArray(wd.ledger?.knows)) state.world.ledger.knows = deepClone(wd.ledger.knows);
      if (Array.isArray(wd.ledger?.events)) state.world.ledger.events = deepClone(wd.ledger.events);
      if (Array.isArray(wd.rumors)) state.world.rumors = deepClone(wd.rumors);
      if (Array.isArray(wd.queue)) state.world.queue = deepClone(wd.queue);
    }
    saveChatState(host, state);
  }
  return state;
}

export function saveChatState(host, state) {
  const clean = normalizeChatState(state);
  host.storage.writeChatMeta(KEYS.CHAT_STATE, clean);
  return clean;
}

/**
 * Save a unified per-floor snapshot (NPCs + living world + clocks) with a strict 10-floor rolling window.
 * Deletes snapshots older than the last 10 floors so chat .jsonl never bloats!
 */
export function saveFloorSnapshot(host, state, floorId) {
  const clean = normalizeChatState(state);
  if (!Number.isSafeInteger(floorId) || floorId < 0) {
    return saveChatState(host, clean);
  }

  const payload = {
    floor: floorId,
    storyTime: clean.storyTime,
    npcs: deepClone(clean.npcs),
    world: deepClone(clean.world)
  };
  host.storage.writeMessageMeta(floorId, KEYS.FLOOR_SNAP, payload);

  const floors = clean.snapshotFloors.filter((f) => f !== floorId);
  floors.push(floorId);
  floors.sort((a, b) => a - b);

  while (floors.length > MAX_FLOOR_SNAPSHOTS) {
    const oldest = floors.shift();
    host.storage.deleteMessageMeta(oldest, KEYS.FLOOR_SNAP);
  }

  clean.snapshotFloors = floors;
  clean.lastProcessedFloor = floorId;
  return saveChatState(host, clean);
}

/**
 * Roll back BOTH NPC cards AND living world / fate clocks cleanly on message deletion or swipe!
 */
export function rollbackToLatestValidFloor(host, currentState, maxValidFloor = null) {
  const state = normalizeChatState(currentState);
  const lastId = maxValidFloor != null ? maxValidFloor : host.chat.lastMessageId();

  // Remove any snapshot pointers beyond current lastId
  const validFloors = state.snapshotFloors
    .filter((f) => f <= lastId)
    .sort((a, b) => b - a);

  for (const f of validFloors) {
    const snap = host.storage.readMessageMeta(f, KEYS.FLOOR_SNAP);
    if (snap && typeof snap === "object" && snap.npcs) {
      state.npcs = normalizeChatState({ npcs: snap.npcs }).npcs;
      state.world = normalizeChatState({ world: snap.world }).world;
      state.storyTime = String(snap.storyTime || "");
      state.lastProcessedFloor = f;
      state.snapshotFloors = validFloors.slice().sort((a, b) => a - b);
      return { rolledBack: true, floor: f, state: saveChatState(host, state) };
    }
  }

  // No valid snapshot left at or below lastId -> keep structure clean at floor -1
  if (lastId < 0 || state.lastProcessedFloor > lastId) {
    const empty = createEmptyChatState();
    empty.snapshotFloors = [];
    return { rolledBack: true, floor: -1, state: saveChatState(host, empty) };
  }
  return { rolledBack: false, floor: state.lastProcessedFloor, state };
}
