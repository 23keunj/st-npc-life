export const VERSION = "4.3.2";
export const PLUGIN_NAME = "NPC Life · 活世界";

// Brand-new independent storage keys (zero collision with legacy Bifa)
export const KEYS = {
  SETTINGS: "npclife_v4_settings",
  CHAT_STATE: "npclife_v4_chat",
  FLOOR_SNAP: "npclife_v4_snap",
  EXT_SETTINGS_SLOT: "npc_life_v4",
  PROMPT_INJECT_ID: "npc_life_v4_world",
  STAGE_INJECT_ID: "npc_life_v4_stage",
  WORLDBOOK_ENTRY_NAME: "【NPC Life】NPC幕后生活",
  WORLDBOOK_MARKER: "<!-- NPCLIFE_V4_WB -->",
  LAST_WRITTEN_BOOK: "npclife_v4_last_written_book"
};

export const MAX_FLOOR_SNAPSHOTS = 10;
export const MAX_DIAGNOSTIC_LOGS = 5;
export const MAX_TERMINAL_LEDGER = 25;
export const MAX_RUMORS = 20;
export const MAX_QUEUE = 12;
export const MAX_WORLD_TRENDS = 5;
export const MAX_INTERACTIONS = 15;
export const MAX_ARCS = 12;
export const MAX_RELATIONS = 30;

export const WB_FIELD_DEFS = [
  { key: "身份锚点", label: "身份锚点", group: "core" },
  { key: "位置", label: "位置", group: "minimal" },
  { key: "当前在做", label: "当前在做", group: "minimal" },
  { key: "当前状态", label: "当前状态", group: "minimal" },
  { key: "生活状态", label: "生活状态", group: "core" },
  { key: "近期关键事件", label: "近期关键事件", group: "memory" },
  { key: "未完成事项", label: "未完成事项 / 承诺", group: "promises" },
  { key: "心事", label: "心事", group: "inner" },
  { key: "藏起来的打算", label: "藏起来的打算", group: "inner" },
  { key: "当前目标", label: "当前目标", group: "inner" },
  { key: "接下来想做", label: "接下来想做", group: "inner" },
  { key: "衣物/随身物", label: "衣着 / 随身物", group: "detail" },
  { key: "伤势/体力", label: "伤势 / 体力", group: "detail" }
];

export const WB_PRESETS = {
  // Default full excludes 藏起来的打算 so main AI won't spoil hidden NPC schemes (still opt-in via custom)
  full: WB_FIELD_DEFS.filter((f) => f.key !== "藏起来的打算").map((f) => f.key),
  minimal: ["位置", "当前在做", "当前状态"]
};

export const NPC_STANCES = ["亲密", "友善", "中立", "戒备", "敌对"];
export const NPC_TIERS = ["core", "normal", "minor"];
export const REASONING_EFFORT_LEVELS = ["default", "off", "low", "medium", "high", "max"];
export const ISOLATED_MODES = ["off", "core", "all"];

export const CLOCK_OUTCOMES = {
  dead: { label: "死亡", icon: "💀", fatal: true },
  critical: { label: "危急", icon: "⚠️", fatal: false },
  missing: { label: "失踪", icon: "🌫️", fatal: false },
  leave: { label: "离开 / 远行", icon: "🧳", fatal: false },
  betray: { label: "反目 / 背叛", icon: "🗡️", fatal: false }
};

export const GENERIC_TITLES = new Set([
  "店员", "小二", "伙计", "服务员", "侍者", "保安", "守卫", "卫兵", "士兵",
  "司机", "车夫", "船夫", "路人", "行人", "市民", "村民", "陌生人", "男人", "女人",
  "老人", "老头", "老太", "小孩", "黑衣人", "神秘人", "摊主", "老板"
]);

export function createDefaultSettings() {
  return {
    version: 4,
    enabled: true,
    autoUpdate: true,
    autoUpdateInterval: 1, // 1..5: update every N assistant replies
    autoTrack: true,
    minReplyChars: 120,
    recentReplyCount: 2,
    showFloatingButton: true,
    orbAutoHideEdge: true,
    uiLayout: "auto", // "auto" | "desktop" | "mobile"

    // Sub-API config (STRICTLY secondary API only, 0 main-model fallback)
    apiProfiles: [], // [{ id, name, apiurl, key, model, direct, temperature, sendTemperature, reasoningEffort, extraBody, maxTokens, timeoutSec }]
    activeApiProfileId: "",
    api: {
      apiurl: "",
      key: "",
      model: "",
      direct: true,
      temperature: 0.5,
      sendTemperature: true,
      reasoningEffort: "default",
      extraBody: "",
      maxTokens: 4096,
      timeoutSec: 90
    },

    // Prompt & custom segments
    compactPrompt: true,
    prefillJson: false,
    customSystemPrompt: "",
    customSegments: [],

    // Worldbook read/write & export filtering (Default: full per user preference; 1-click minimal)
    worldbook: {
      readEnabled: true,
      writeTarget: "chat", // "chat" | "primary" | "off"
      nativeInjectFallback: true, // If worldbook write is off or TavernHelper unavailable, inject NPC table via ST native setExtensionPrompt
      injectDepth: 3, // IN_CHAT depth for ST native setExtensionPrompt (0..10)
      excludeKeywords: [],
      injectMode: "full", // "full" | "minimal" | "custom"
      customFields: [...WB_PRESETS.full]
    },

    // Living world & fate clocks
    livingWorld: {
      enabled: true,
      updateOnChatSwitch: true, // 切换聊天/角色时沿用旧行为自动后台更新；关闭后仅在真实生成前更新
      worldTrendsEnabled: true,
      secretScriptEnabled: true, // Inject in-scene NPCs' hidden plans as actor subtext (max 3, Show Don't Tell)
      stageInjectEnabled: true, // Dedicated depth=1 stage channel for OOC-subordinate actor subtext & encounters
      stageInjectDepth: 1,
      stageInjectRole: "system", // "system" | "user"
      npcInteractionsEnabled: true, // 0-extra-request off-stage NPC-to-NPC interactions
      arcIntensity: "normal", // "off" | "normal" | "lively": off-stage multi-beat arc director
      encounterFrequency: "normal", // "off" | "low" | "normal" | "high"
      worldFriction: "gentle", // "gentle" | "realistic" | "hardcore"
      isolatedMode: "off", // "off" | "core" | "all"
      isolatedNpcCalls: false,
      isolatedMaxNpcs: 3,
      fateClocks: true,
      autoCreateClocksFromProse: true,
      godView: false,
      autoScanWorldbook: false,
      llmRumorRewrite: false
    },

    // Cost control & token slimming
    cost: {
      maxSubApiCallsPerTurn: 3,
      maxNpcsPerUpdate: 6, // Max NPCs refined per update request (0 = unlimited)
      tokenSlimMode: true,
      worldbookCharCap: 6000,
      replyCharCap: 0, // 0 = do not truncate prose (default)
      skipIdleTurns: false // false = off-stage NPCs update every turn (default)
    },

    _migratedFromLegacy: false
  };
}

export function createEmptyChatState() {
  return {
    version: 4,
    storyTime: "",
    playerLocation: "",
    lastProcessedFloor: -1,
    updateCount: 0,
    lastUpdateAt: 0,
    npcs: {}, // { [name]: NpcCard }
    world: {
      ledger: { knows: [], events: [] },
      rumors: [],
      queue: [],
      trends: [], // [{ id, location, content, scope, status, storyTime, createdAt }]
      interactions: [], // [{ id, npcs, location, summary, storyTime, createdAt }]
      relations: [], // [{ id, npcs, tag, note, secretTo, updatedFloor, storyTime }]
      arcs: [], // [{ id, npc, partner, title, motif, status, step, totalSteps, outcomeTone, lastBeatSummary, fallout, location, surfacedOnStage, startedFloor, lastStepFloor, lastStoryTime }]
      arcMeta: {
        nextArcFloor: -1,
        recentMotifs: [],
        npcRecentTitles: {},
        npcActivityTrack: {}
      },
      clocks: [],
      deceased: {}, // { [name]: { at, reason, clockId, revealed, revealedAt, location, traces } }
      clockScanHashes: [],
      lastStoryDate: "",
      encounterMeta: {
        pinnedNpc: "",
        blockedNpcs: [],
        cooldowns: {},
        lastInScene: [],
        lastInSceneFloor: -1,
        secretRepeat: {},
        lastGlobalEncounterFloor: -1
      }
    }
  };
}

export function createBlankNpcCard(overrides = {}) {
  return {
    身份锚点: "",
    对主角立场: "",
    aliases: [],
    tracked: true,
    tier: "normal",
    tierLocked: false,
    位置: "",
    当前在做: "",
    当前状态: "",
    生活状态: "",
    心事: "",
    藏起来的打算: "",
    当前目标: "",
    接下来想做: "",
    近期关键事件: "",
    未完成事项: [],
    "衣物/随身物": "",
    "伤势/体力": "",
    ...overrides
  };
}
