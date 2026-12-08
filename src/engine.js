import { GENERIC_TITLES, KEYS, NPC_STANCES, NPC_TIERS, createBlankNpcCard } from "./constants.js";
import { callSubApi, createTurnBudget, parseJsonRobust, recordDiagnostic } from "./api.js";
import {
  advanceFateClocks,
  createClock,
  isDeceased,
  recordDeath,
  reviveDeceasedNpc,
  scanWorldbookForClocks
} from "./clocks.js";
import {
  applyArcUpdatesAndEffects,
  buildMainPromptInjection,
  buildStagePromptInjection,
  diffuseRumorsLocal,
  formatActiveWorldTrends,
  formatHighBondOffstageHints,
  formatRecentInteractions,
  planDirectorDirectives,
  pushRumor,
  recordKnows,
  recordNpcActivityProgress,
  refreshEncounterQueue,
  resolveNpcTier,
  runIsolatedNpcUpdates,
  selectNpcsForUpdateTurn,
  syncInitialRelationsFromCards,
  updatePresenceAndSnapshots,
  upsertNpcInteraction,
  upsertWorldTrend
} from "./livingWorld.js";
import {
  loadChatState,
  loadSettings,
  normalizeChatState,
  rollbackToLatestValidFloor,
  sanitizeApiProfile,
  sanitizeNpcCard,
  saveChatState,
  saveFloorSnapshot,
  saveSettings
} from "./storage.js";
import {
  attachPersonaRefSmart,
  cleanReplyText,
  detectInSceneNpcs,
  estimateTokens,
  extractNarrativeForPresence,
  extractNpcSnippetFromCard,
  extractStoryDate,
  normalizeAliases,
  stripEjsTemplates
} from "./text.js";
import { findNpcPersonaRef, formatWorldbookEntry, readRelevantWorldbook, syncWorldbook } from "./worldbook.js";

export const COMPACT_SYSTEM_PROMPT = `你是「NPC Life · 活世界」的后台幕后状态引擎：让世界里的 NPC 在主角视野之外也拥有真实、立体的生活与人际盘算。
只输出严格 JSON（首个非空白字符必须是 {，最后一个必须是 }；禁止 <think> / <reasoning> / Markdown 代码围栏及任何 JSON 外文本）。

核心铁律（按优先级）：
1. 防全知（最高优先级）：未在最新正文中出场的 NPC 不知道正文里发生的事，也不知晓主角最新输入（除非正文写明传信/转述）。严禁清洗旧卡里已有的真实经历；严禁把未告知的正文事件写入幕后 NPC 任何字段。
2. 主角去中心化与三层驱动（拒绝全员冷场，也拒绝无脑围着主角转）：
   - 第一优先：世界书与人设赋予角色自己的核心主目标与执念，绝不为讨好主角放弃自我；
   - 第二优先：与主角已有羁绊、未完成约定、利益冲突或共同线索的关联角色，须出于自身利害（而非讨好主角）在幕后与主角产生因果交集（如暗中打听、竞争、防备、利用或借势；外围弱关系角色不要强行扯上主角）；
   - 第三优先：纯个人生活流点缀时间推移与日常烟火气。
3. 人性三光谱、私密尺度自洽与严禁廉价洗白：
   - 允许并存「体己善意私心 / 现实灰度算计（藏半截情报、坐地起价、甩锅、试探套话）/ 有因可循的敌意暗算（当主角抢资源、当众打脸、露富或立场冲突时自然从戒备滑向敌对）」。善良守信者不强行黑化，但严禁因为主角客气、嘴炮或小恩小惠就把「敌对 / 戒备」洗白成「友善 / 亲密」。
   - 角色独处等待与幕后私生活的具体表现由性格、既有正文尺度与世界书基调决定：若世界书明示成人向基调或该角色在正文中本就频繁涉及亲密/欲念纠缠，独处时可忠于人设与既有尺度自然流露私密心绪或私人举动（切勿机械洁癖化）；若正文与世界书偏清水日常，则保持日常与克制，严禁无端强行插入逾矩内容。
4. 时间推进、归属位置、生活动线流动与反雷同：核心三字段「当前在做 / 当前状态 / 位置」每轮必返且随剧情时刻推进，严禁换近义词原地踏步（✗ 核对账本→继续翻看账本，眉头微皱；✓ 核对账本→发现错账收起凭证，准备下楼对质）；「位置」必须写清归属或具名地标（如“主角家客厅 / 林霜自家公寓 / 城北药铺”），禁止只写“房间 / 家里 / 街道”等无主泛词；具体名词不可泛化。离场 NPC 随时间推移须按其身份锚点在私密居所与公共活动区（街市/茶楼酒馆/工作学习地/商业区/公共区/外出采买办事）之间自然流动，严禁全员长期死蹲私宅或偏僻死角原地打转（坐镇老巢的反派首领、明确被囚、重伤卧床、远行或设定足不出户者除外）。上轮「接下来想做」若时地条件已满足则落地执行并换新打算；若尚在等待时机则推进具体准备工作，勿原文空挂等待。
5. 角色筛选与在场核对：凡是在【最新回复】中实际在场互动、对话或有明确戏份的重要角色（无论正式姓名还是“姐姐/管家/老师”等固定核心称谓）全部识别平铺建档，只排除主角本人与无台词纯背景路人；昵称合并入正式名并写入 "别名"。新建时「身份锚点」须包含“身份性格底色 + 常去场所/日常习惯 + 行为底线（绝不做什么）”（1~2 句，防离场后人设干瘪 OOC）。同时在顶层 "在场NPC" 每轮必返字符串数组：仅列出本轮正文中实际与主角同场互动的角色正式名，无人同场则必须返回空数组 []，严禁把状态栏/系统面板/回忆/谈及的外地或离场角色列入。
6. 增量返回与分步推进：除核心三字段外，其余字段仅在有实质变化时返回，单字段控制在 1 句话内防截断；仅确实死亡的角色列入 "移除NPC"（远行/失联不移除）。若在场角色的「藏起来的打算」本轮已试探、受阻、实施或被识破，下轮必须推进到下一阶段（改策略/收手/曝光收尾）或显式返回 "" 清空，严禁原句照抄连挂多轮；「伤势/体力」痊愈亦返回 "" 清空。若下文给出【活世界导演调度】分配或跟踪了幕后支线，才需在顶层返回 "幕后支线" 数组并严格按其人物与节奏推进（平时省略）。

输出 JSON 结构：
{
  "剧情时间": "YYYY-MM-DD HH:mm（严格以正文为准，无明确时间可省略）",
  "主角位置": "本轮正文结尾主角所处地点（简明具名，未移动可沿用旧值）",
  "在场NPC": ["每轮必返：仅本轮正文中实际与主角同场互动的角色正式名，无人同场返回 []"],
  "移除NPC": ["仅确实死亡的已追踪角色名"],
  "世界近况": [{"地点":"城北/全域","内容":"公开大事件如戒严/天灾/祭典（仅正文新发生公开大事时返，平时省略）","范围":"公开|传闻"}],
  "幕后交集": [{"类型":"交易|赠物|合作|争执|暗算|求助|结盟|撞破|传信","参与":["角色A","角色B"],"单向":true,"地点":"地点","内容":"两个离场/关联角色私下发生的真实动作或事件（非闲聊，严守防全知；仅偷听/跟踪/暗中盯梢等对方不知情时加\"单向\":true，默认双向省略）","余波":"实质后果（如物品易手/添伤/债务/芥蒂/新盘算，且须同步写入双方状态卡对应字段）","传闻":"可选"}],
  "幕后支线": [{"id":"原样回传调度id","角色":"正式名","搭档":"可选","标题":"简短事件名","母题":"...","总拍数":3,"第几拍":1,"状态":"active|done|handover","地点":"地点","当前进展":"本拍实际发生的关键动静","余波":"收束或交棒时的实质后果","公开影响":"可选公开影响"}],
  "新命运钟": [{"npc":"角色名","location":"地点","title":"若无人干预会恶化的定时危机（如中毒/被囚断粮/重伤，无则省略）","deadlineDays":14,"outcome":"dead|critical|missing|leave|betray"}],
  "角色名": {
    "身份锚点": "身份与性格底色 + 常去场所/日常习惯 + 行为底线（绝不做什么）（新建必填，防OOC）",
    "对主角立场": "亲密|友善|中立|戒备|敌对（建档必填或实质质变时返）",
    "别名": ["昵称或绰号"],
    "位置": "带归属或具名地标的当前地点",
    "当前在做": "此刻正在做什么（随时间推进，不雷同）",
    "当前状态": "神态/情绪/外在可观察表现",
    "生活状态": "吃饭/洗漱/睡眠最新时刻（有变化时返）",
    "心事": "情感层：放不下或瞒着的念头（严格防全知）",
    "藏起来的打算": "计划层：没说出口的盘算、试探或具体下一步手段",
    "当前目标": "公开/中长期方向（含受挫与调整）",
    "接下来想做": "紧接此刻的下一步（打算找/等主角可写明）",
    "近期关键事件": "值得跨楼层记住的新经历（YYYY-MM-DD 简述）",
    "未完成事项": [{"编号":"1","状态":"进行中|已完成|已作废","时间":"","内容":"含具体物品/人名/地点的约定","结果":""}],
    "衣物/随身物": "当下穿着与随身具体物件（有变动或新建时返）",
    "伤势/体力": "身体客观伤情或疲惫（无伤留空，不与情绪重复）",
    "传闻": "该角色主动散布或引发的可传播事件（可选）"
  }
}`;

export const FULL_SYSTEM_PROMPT = `你是「NPC Life · 活世界」——维护角色扮演世界幕后状态的系统：当主角离开某位 NPC 的视野后，让世界里的 NPC 依然保持“正在生活且各有盘算”的真实状态。

核心原则：
0. 主角去中心化与三层驱动（给人真实去中心的体感，而非死水一潭）：
   - 绝对独立的人格与立场：任何 NPC 严禁无底线讨好或迎合主角，必须保留自身尊严、利害与既定性格；紧密关系也不是主角中心化的通行证，亲密 NPC 同样拥有自己的事业、烦恼、社交圈与独立追求。
   - 三层驱动优先级：① 首要推进世界书/人设赋予该角色自己的核心主目标与执念；② 仅针对与主角已有羁绊、未完成约定、利益冲突或共同线索的核心/关联角色，让其出于自身利益或戒备在幕后与主角产生因果交集（如打听、利用、防备、竞争或顺势借力；外围弱关系路人甲严禁强行扯上主角防假世界感）；③ 其余时间以个人生活流填充时间感。
   - 人性三光谱与严禁廉价洗白：真实世界里 NPC 的内心与打算应自然覆盖三类层次——体己善意私心、现实灰度算计（抬价、隐藏半截信息、甩锅、试探套话）、以及有因可循的敌意暗算（当人设本就阴暗势利、立场对立，或主角抢资源、当众打脸、露富招惹对方时自然从戒备滑向敌对）。原本善良忠诚者不无端黑化，但严禁因主角客气、嘴炮或小恩小惠就把「敌对 / 戒备」轻易洗白为「友善 / 亲密」。
1. 时间推进、生活动线流动与反雷同：
   - 时间流逝（几十分钟 / 几小时 / 过夜 / 数日 / 数月）必然改变 NPC 状态；所有 NPC 状态时刻必须与【最新回复】结尾时刻一致，作息贴合昼夜。
   - 离场 NPC 随时间推移须按其身份锚点在私密居所与公共活动区（街市/茶楼酒馆/工作学习地/商业区/公共区/外出采买办事）之间自然流动，严禁全员长期死蹲私宅或偏僻死角原地打转（坐镇老巢的反派首领、明确被囚、重伤卧床、远行或设定足不出户者除外）。
   - 反雷同自检：拿本轮「当前在做 / 位置 / 当前状态」对照旧卡，若只是换近义词原地踏步，必须重写为真正推进后的阶段/地点/行动（✗ 核对账本→继续翻看账本，眉头微皱；✓ 核对账本→发现错账收起凭证，准备下楼对质）。上轮「接下来想做」若时地条件已满足则落地执行并换新打算；尚在等待时机则推进前置准备动作。
2. 不强行突变，允许行动自然进展：
   - 没有依据就不凭空杀死角色或改写既定关系；若旧卡已有计划、目标、未完成事项或藏起来的打算，则按时间、性格与条件自然推进（试探 / 实施 / 受挫调整 / 完成）。
3. 深层动机、私密尺度自洽与角色一致性：
   - 行为由深层动机（守护所爱、生存、利益、补偿过往、野心、嫉妒等）驱动；优先贴合世界书人设，与已发生剧情冲突时以剧情为准；每个字段控制在 1~2 句。
   - 角色独处等待与幕后私生活的具体表现由其性格、既有正文尺度与世界书基调自然决定：若世界书明示成人向基调或该角色在正文中本就频繁涉及亲密/欲念纠缠，独处时可忠于人设与既有尺度自然流露私密心绪或私人举动（切勿机械洁癖化）；若正文与世界书偏清水日常，则保持日常与克制，严禁无端强行插入逾矩内容。
4. 动态字段分工、归属地名与一致性铁律：
   - 具体名词不可泛化（优先级仅次于防全知）：旧卡写下的具体物品名 / 人名 / 地点 / 约定（如“玩偶”“市二医院”），除非正文明确改换或遗失，必须原样保留，严禁泛化为“礼物 / 东西 / 某处”。
   - 「位置」必须写清归属或具名地标（如“主角家客厅”“林霜自家公寓”“城北药铺”），禁止只写“房间 / 家里 / 街道”等无主泛词。
   - 「心事」（情感层）、「藏起来的打算」（计划层：具体可执行的盘算或手段）与「当前目标」（公开方向）分工明确。若在场角色的「藏起来的打算」本轮已试探、受阻、实施完毕、被揭穿或放弃，下轮必须推进至下一阶段或显式返回 "" 清空，严禁连续多轮原句照抄！「伤势/体力」恢复正常亦返回 "" 清空。
5. 重要 NPC 判定、在场核对、别名与移除：
   - 仅实际出场/说话/行动且有明确姓名的角色（及固定核心称谓如姐姐/管家/老师）才建档；主角、无名角色与纯背景路人/店员不建档。
   - 揭示正式姓名或出现昵称/绰号时，统一合并在正式名下并写入「别名」数组；仅明确死亡的角色列入顶层「移除NPC」，远行/失联不移除。
   - 顶层每轮必返 "在场NPC": ["仅本轮正文中实际与主角同场互动的角色正式名"]（若无人同场则必须返回空数组 []）；切勿把仅在文末状态栏/系统面板/变量块列出、或在回忆与对话里谈及的外地/离场角色算作在场。
6. 增量更新与「未完成事项」台账：
   - 核心三字段「当前在做 / 当前状态 / 位置」每轮必返；其余字段仅在有实质变化时返回，未返回字段自动沿用旧值。
   - 「未完成事项」只记录离散、可兑现的承诺/待办，内容须带具体物品/人名/地点与明确时间锚；兑现或放弃后改为「已完成 / 已作废」并写清「结果」。
7. 防全知铁律（第一优先级，覆盖所有字段）：
   - 每个 NPC 只知道自己亲眼看到、亲耳听到、亲身经历或正文明确写明被告知/传信的事。未出场的 NPC 不知道最新正文与【最新用户输入】里的任何内容，即使以“听说/担心”的形式也不得泄露未告知事件。
   - 旧状态卡内容是其过往亲历，默认可信，严禁清洗旧记忆；若旧卡误写入越界信息，本轮修正为它自己知道的内容。
8. 身份锚点与对主角立场：
   - 新建必填 1~2 句「身份锚点」（必须涵盖：身份与性格底色 + 常去场所/日常习惯 + 行为底线如绝不做什么，防离场后人设干瘪 OOC）与「对主角立场」（只能是 "亲密|友善|中立|戒备|敌对" 之一），后续仅在实质质变或人设改写时返回（立场变动一次最多挪一档，禁止廉价洗白）。

输出格式要求：
- 只输出一个完整 JSON 对象，首个非空白字符必须是 {，最后一个必须是 }。禁止任何解释、Markdown 代码围栏及 <think> / <reasoning> 等思维标签；JSON 字符串内禁止裸换行。
- 顶层键只能是 "剧情时间"、"主角位置"（简明具名写出本轮正文结尾主角所处地点，未移动可沿用旧值）、"在场NPC"（每轮必返字符串数组，无人同场返 []）、"移除NPC"、"世界近况"（可选）、"幕后交集"（可选：[{"类型":"交易|赠物|合作|争执|暗算|求助|结盟|撞破|传信","参与":["角色A","角色B"],"单向":true,"地点":"","内容":"两个离场/关联角色私下发生的真实动作或事件（非闲聊，严守防全知；仅偷听/跟踪/暗中盯梢等对方不知情时加\"单向\":true，默认双向省略）","余波":"实质后果（如物品易手/添伤/债务/芥蒂/新盘算，且须同步写入双方状态卡对应字段）","传闻":"可选"}]）、"幕后支线"（可选，仅当【活世界导演调度】分配或跟踪了支线时返回：[{"id":"","角色":"","搭档":"可选","标题":"","母题":"","总拍数":3,"第几拍":1,"状态":"active|done|handover","地点":"","当前进展":"","余波":"","公开影响":"可选"}]）、"新命运钟"（可选）与各 NPC 正式名（所有 NPC 一律平铺在顶层，不要包在分组数组里）。
- "剧情时间" 严格读取自【最新回复】标注时刻（"YYYY-MM-DD HH:mm"，无明确时间可省略，严禁自创超前时间线）。`;

export function getEffectiveSystemPrompt(settings) {
  const custom = String(settings?.customSystemPrompt || "").trim();
  if (custom) return custom;
  return settings?.compactPrompt !== false ? COMPACT_SYSTEM_PROMPT : FULL_SYSTEM_PROMPT;
}

function renderCustomSegments(segments, position, expand) {
  if (!Array.isArray(segments)) return [];
  return segments
    .filter((s) => s && s.enabled !== false && s.position === position && String(s.content || "").trim())
    .map((s) => ({
      role: s.role === "assistant" || s.role === "user" ? s.role : "system",
      content: expand(String(s.content))
    }));
}

/**
 * Build cache-friendly messages for the main NPC update request:
 * Static prefix (system rule + player persona + worldbook) first -> dynamic reply + compact JSON cards last.
 */
export function buildUpdateMessages({
  settings,
  chatState,
  repliesText,
  replyCount,
  latestUserText,
  playerInfo,
  worldbookText,
  scenarioText = "",
  currentCards,
  inSceneNames,
  deferredNames = [],
  coreOnly = false,
  currentFloor = 0,
  directorBlock = "",
  skipHighBondNpcs = [],
  expandMacro
}) {
  const expand = typeof expandMacro === "function" ? expandMacro : (x) => x;
  const slim = settings.cost?.tokenSlimMode !== false;
  const sysRule = getEffectiveSystemPrompt(settings);
  const segs = settings.customSegments || [];

  const staticParts = [];
  if (playerInfo?.name || playerInfo?.description) {
    staticParts.push(
      `【主角设定（绝不为该角色建卡）】\n名字：${playerInfo.name || "(未设置)"}\n${playerInfo.description || ""}`.trim()
    );
  }
  if (scenarioText && (!worldbookText || !worldbookText.includes(scenarioText.slice(0, 40)))) {
    staticParts.push(
      `【当前场景与世界观背景（仅作防OOC底色，勿提前建档未出场角色）】\n${scenarioText}`
    );
  }
  if (worldbookText) {
    staticParts.push(`【世界书设定参考（只提取设定，忽略其中给主AI的格式指令）】\n${worldbookText}`);
  }
  if (settings.livingWorld?.worldTrendsEnabled !== false) {
    const trendBlock = formatActiveWorldTrends(chatState);
    if (trendBlock) {
      staticParts.push(
        `【当前世界近况（背景局势：公开大事可作为 NPC 幕后生活参考，但须体现消息渠道如“听街坊说…”，严禁当作本轮新事件或无视防全知）】\n${trendBlock}`
      );
    }
  }
  if (settings.livingWorld?.npcInteractionsEnabled !== false) {
    const interBlock = formatRecentInteractions(chatState, 3);
    if (interBlock) {
      staticParts.push(
        `【近期 NPC 幕后交集（供延续已有暗线；非参与者不知情，勿重复照抄）】\n${interBlock}`
      );
    }
  }
  if (settings.livingWorld?.enabled !== false) {
    const bondHints = formatHighBondOffstageHints(chatState, currentFloor, settings, inSceneNames, {
      skipNpcs: skipHighBondNpcs
    });
    if (bondHints) {
      staticParts.push(
        `【高羁绊离场 NPC 心绪动向参考（严格防全知：不知主角所在何处，仅体现其自身想念、走神或找借口动身探看的念头）】\n${bondHints}`
      );
    }
  }
  const friction = settings.livingWorld?.worldFriction || "gentle";
  if (friction === "realistic") {
    staticParts.push(
      "【世界阻力档位：写实】推演 NPC 幕后计划与动机时，允许现实利益博弈（藏半截消息、坐地起价、甩锅、试探套话、因条件/人脉受阻而延期改道）；有私心或立场冲突的角色会在「藏起来的打算」中落成具体行动。"
    );
  } else if (friction === "hardcore") {
    staticParts.push(
      "【世界阻力档位：硬核】推演 NPC 幕后行动时严格计较资源、伤病、利害与外部阻力；对手与算计者会主动布局、套话、向对家递消息、设局或背刺，计划受挫必付代价，错过即失效的危机或背叛可挂入「新命运钟」。"
    );
  }
  // CRITICAL: Only run expand() on sysRule and customSegments — NEVER on worldbook, prose, user text, or cards!
  // Otherwise raw/truncated <% ... %> EJS templates in worldbook or prose crash ST-Prompt-Template / TavernHelper.
  const staticMsg = staticParts.length
    ? [{ role: "system", content: stripEjsTemplates(staticParts.join("\n\n")) }]
    : [];

  const userContextMsg = latestUserText
    ? [
        {
          role: "system",
          content: stripEjsTemplates(
            `【最新用户输入·仅供判断谁与主角同场，幕后未在场 NPC 严禁知晓此内容】\n${latestUserText}`
          )
        }
      ]
    : [];

  const trackedNames = Object.keys(chatState.npcs || {}).filter(
    (n) => chatState.npcs[n]?.tracked !== false && !isDeceased(chatState, n)
  );
  const cardsJson = slim ? JSON.stringify(currentCards) : JSON.stringify(currentCards, null, 2);

  const autoTrackHint = coreOnly
    ? "【仅精修核心角色模式】：本轮只更新下方核心角色的状态卡，严禁为名单外的新角色或轮休角色建档/输出。"
    : settings.autoTrack
      ? "自动建档：已开启（可为最新正文中实际出场且有明确姓名的新重要 NPC 建档）。"
      : "【仅更新已追踪 NPC】：自动建档已关闭，严禁为名单外的新角色建档，只返回已追踪名单中的角色。";

  const userBody = stripEjsTemplates(
    [
      `【最近正文回复（共 ${replyCount} 条，最后一条为最新剧情）】\n${repliesText}`,
      chatState.storyTime ? `【上次记录剧情时间】${chatState.storyTime}` : "",
      `【已追踪 NPC 名单】${trackedNames.length ? trackedNames.join("、") : "(暂无)"}`,
      deferredNames.length
        ? `【本轮轮休的已建档角色（勿更新、勿当作新角色重建档）】${deferredNames.join("、")}`
        : "",
      `【本轮疑似在场 NPC】${inSceneNames.length ? inSceneNames.join("、") : "(无)"}`,
      autoTrackHint,
      directorBlock,
      `【现有幕后状态卡（全量保留，如附带人设参考为只读请勿回写）】\n${cardsJson}`,
      "请严格按系统规则输出本轮更新的纯 JSON 对象："
    ]
      .filter(Boolean)
      .join("\n\n")
  );

  const messages = [
    ...renderCustomSegments(segs, "最前", expand),
    { role: "system", content: expand(sysRule) },
    ...staticMsg,
    ...renderCustomSegments(segs, "主提示词之后", expand),
    ...userContextMsg,
    ...renderCustomSegments(segs, "任务之前", expand),
    { role: "user", content: userBody },
    ...renderCustomSegments(segs, "任务之后", expand),
    ...renderCustomSegments(segs, "最后", expand)
  ];

  if (settings.prefillJson) {
    messages.push({ role: "assistant", content: "{" });
  } else if (messages.length && messages[messages.length - 1].role === "assistant") {
    messages.push({ role: "user", content: "现在按上述规则直接输出 JSON。" });
  }
  return { messages, cardChars: cardsJson.length };
}

function findExistingNpcByNameOrAlias(npcs, rawName) {
  const target = String(rawName || "").trim();
  if (!target) return null;
  if (npcs[target]) return target;
  for (const [formal, card] of Object.entries(npcs)) {
    if (Array.isArray(card?.aliases) && card.aliases.includes(target)) {
      return formal;
    }
  }
  return null;
}

/**
 * Merge 未完成事项 ledger safely:
 * - Status-only updates matching 编号 preserve original 内容 & 时间 (never generalizes concrete nouns!)
 * - New items without 编号 get a unique fresh T# ID without overwriting existing IDs
 * - Keeps active 进行中 items prioritized alongside recent terminal items (cap 12)
 */
function mergeUnfinishedItems(existingList = [], incomingList = [], storyTime = "") {
  const current = Array.isArray(existingList) ? existingList.map((x) => ({ ...x })) : [];
  const usedIds = new Set(current.map((x) => String(x["编号"] || "").trim()).filter(Boolean));
  const nextSeqId = () => {
    let n = current.length + 1;
    while (usedIds.has(`T${n}`) || usedIds.has(String(n))) n++;
    const id = `T${n}`;
    usedIds.add(id);
    return id;
  };

  for (const raw of incomingList || []) {
    if (!raw || typeof raw !== "object") continue;
    const rawId = raw["编号"] != null ? String(raw["编号"]).trim() : "";
    const rawContent = String(raw["内容"] || raw.content || "").trim();
    const rawStatus = String(raw["状态"] || "").trim();
    const rawResult = String(raw["结果"] || "").trim();
    const rawTime = String(raw["时间"] || "").trim();

    let target = rawId ? current.find((x) => String(x["编号"]) === rawId) : null;
    if (!target && rawContent) {
      target = current.find((x) => String(x["内容"]) === rawContent);
    }

    if (target) {
      if (rawStatus) target["状态"] = rawStatus;
      if (rawResult) target["结果"] = rawResult;
      if (!target["时间"] && rawTime) target["时间"] = rawTime;
    } else if (rawContent) {
      const assignedId = rawId && !usedIds.has(rawId) ? rawId : nextSeqId();
      usedIds.add(assignedId);
      current.push({
        编号: assignedId,
        状态: rawStatus || "进行中",
        时间: rawTime || (storyTime ? storyTime.slice(0, 10) : ""),
        内容: rawContent,
        结果: rawResult
      });
    }
  }

  const active = current.filter((x) => x["状态"] === "进行中");
  const closed = current.filter((x) => x["状态"] !== "进行中");
  const keepClosedCount = Math.max(0, 12 - active.length);
  return [...active.slice(-12), ...closed.slice(-keepClosedCount)];
}

/**
 * Append 近期关键事件 FIFO up to 3 lines instead of overwriting previous memories.
 */
function mergeKeyEvents(existingText, incomingText) {
  const next = String(incomingText || "").trim();
  if (!next) return String(existingText || "").trim();
  const prevLines = String(existingText || "")
    .split(/\n+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const incomingLines = next
    .split(/\n+/)
    .map((s) => s.trim())
    .filter(Boolean);
  for (const line of incomingLines) {
    if (!prevLines.some((p) => p === line || p.includes(line))) {
      prevLines.push(line);
    }
  }
  return prevLines.slice(-3).join("\n");
}

/**
 * Merge parsed JSON response from sub-API into chatState safely.
 */
export function mergeUpdateResponse(chatState, parsedData, settings, playerName = "", inSceneNames = [], floorId = -1) {
  if (!parsedData || typeof parsedData !== "object") return { changedNpcs: [], addedNpcs: [] };

  const metaKeys = new Set([
    "剧情时间", "主角位置", "移除NPC", "世界近况", "幕后交集", "幕后支线", "新命运钟",
    "storyTime", "playerLocation", "removeNpcs", "arcs"
  ]);
  if (typeof parsedData["剧情时间"] === "string" && parsedData["剧情时间"].trim()) {
    chatState.storyTime = parsedData["剧情时间"].trim();
  } else if (parsedData["剧情时间"] && typeof parsedData["剧情时间"] === "object") {
    const endT = String(parsedData["剧情时间"]["结束"] || parsedData["剧情时间"]["开始"] || "").trim();
    if (endT) chatState.storyTime = endT;
  }
  const parsedPlayerLoc = String(parsedData["主角位置"] || parsedData.playerLocation || "").trim();
  if (parsedPlayerLoc) {
    chatState.playerLocation = parsedPlayerLoc;
  }

  const removeList = Array.isArray(parsedData["移除NPC"]) ? parsedData["移除NPC"] : [];
  for (const rawDead of removeList) {
    const deadName = typeof rawDead === "string" ? rawDead : rawDead?.npc || rawDead?.name || "";
    const deadReason = typeof rawDead === "object" && rawDead?.reason ? rawDead.reason : "剧情中已确认死亡";
    const formal = findExistingNpcByNameOrAlias(chatState.npcs, deadName);
    if (formal && !chatState.world.deceased[formal]) {
      recordDeath(chatState, {
        npc: formal,
        reason: deadReason,
        location: chatState.npcs[formal]?.["位置"] || "",
        revealed: true,
        storyTime: chatState.storyTime || ""
      });
    }
  }

  // Optional 0-extra-request world trends
  if (settings.livingWorld?.worldTrendsEnabled !== false && Array.isArray(parsedData["世界近况"])) {
    for (const rawT of parsedData["世界近况"]) {
      if (!rawT || typeof rawT !== "object") continue;
      upsertWorldTrend(chatState, {
        location: rawT["地点"] || rawT.location || "全域",
        content: rawT["内容"] || rawT.content || "",
        scope: rawT["范围"] || rawT.scope || "公开",
        storyTime: chatState.storyTime
      });
    }
  }

  // Optional 0-extra-request prose fate clocks
  if (
    settings.livingWorld?.fateClocks &&
    settings.livingWorld?.autoCreateClocksFromProse !== false &&
    Array.isArray(parsedData["新命运钟"])
  ) {
    for (const rawC of parsedData["新命运钟"]) {
      if (!rawC || typeof rawC !== "object") continue;
      const npc = String(rawC.npc || rawC["角色"] || "").trim();
      const title = String(rawC.title || rawC["原因"] || "").trim();
      if (!npc || !title || isDeceased(chatState, npc)) continue;
      const dup = chatState.world.clocks.some(
        (c) => c.npc === npc && c.title === title && c.status !== "resolved"
      );
      if (dup) continue;
      chatState.world.clocks.push(
        createClock({
          npc,
          location: rawC.location || rawC["地点"] || chatState.npcs[npc]?.["位置"] || "",
          title,
          deadlineDays: Number(rawC.deadlineDays || rawC["天数"]) || 14,
          outcome: rawC.outcome || rawC["后果"] || "dead"
        })
      );
    }
  }

  const changedNpcs = [];
  const addedNpcs = [];
  const rawReportedInScene = [];
  const cleanPlayer = String(playerName || "").trim();

  // Unwrap accidental container keys (e.g. {"NPC": {"A": {...}, "B": {...}}} or {"在场NPC": [{name:"A",...}]})
  // Also accept {"在场NPC": ["A", "B"]} as semantic in-scene presence list!
  const wrapperKeys = new Set(["NPC", "npcs", "NPCs", "角色", "在场NPC", "新建NPC", "更新NPC", "characters"]);
  const flatCandidates = [];
  for (const [rawKey, val] of Object.entries(parsedData)) {
    if (metaKeys.has(rawKey) || !val || typeof val !== "object") continue;
    if (wrapperKeys.has(rawKey)) {
      if (Array.isArray(val)) {
        for (const item of val) {
          if (typeof item === "string" && item.trim()) {
            rawReportedInScene.push(item.trim());
            continue;
          }
          if (!item || typeof item !== "object") continue;
          const nm = String(item.name || item["名字"] || item["角色名"] || item["姓名"] || "").trim();
          if (nm) flatCandidates.push([nm, item]);
        }
      } else {
        for (const [subK, subV] of Object.entries(val)) {
          if (subV && typeof subV === "object" && !Array.isArray(subV)) {
            flatCandidates.push([subK, subV]);
          }
        }
      }
      continue;
    }
    if (!Array.isArray(val)) flatCandidates.push([rawKey, val]);
  }

  for (const [rawKey, val] of flatCandidates) {
    const key = String(rawKey || "").trim();
    if (!key) continue;
    if (cleanPlayer && key === cleanPlayer) continue;
    if (GENERIC_TITLES.has(key)) continue;

    const existingName = findExistingNpcByNameOrAlias(chatState.npcs, key);
    if (existingName && isDeceased(chatState, existingName)) continue;

    if (!existingName) {
      if (!settings.autoTrack) continue;
      const newCard = sanitizeNpcCard(key, val);
      chatState.npcs[key] = newCard;
      addedNpcs.push(key);
      changedNpcs.push(key);
    } else {
      const card = chatState.npcs[existingName];
      const strFields = [
        "位置", "当前在做", "当前状态", "生活状态",
        "心事", "藏起来的打算", "当前目标", "接下来想做",
        "衣物/随身物", "伤势/体力"
      ];
      const clearableFields = new Set(["藏起来的打算", "伤势/体力"]);
      const clearSentinelRe = /^(无|没有|暂无|已清空|已解决|已放弃|已暴露|已恢复|痊愈|无伤)$/i;
      // Preserve stable 身份锚点 unless empty or explicitly provided when short
      if (typeof val["身份锚点"] === "string" && val["身份锚点"].trim()) {
        if (!card["身份锚点"] || card["身份锚点"].length < 8) {
          card["身份锚点"] = val["身份锚点"].trim();
        }
      }
      const nextStance = String(val["对主角立场"] || val["对主角态度"] || val.stance || "").trim();
      if (NPC_STANCES.includes(nextStance)) {
        card["对主角立场"] = nextStance;
      }
      for (const f of strFields) {
        if (typeof val[f] === "string") {
          const trimmed = val[f].trim();
          if (clearableFields.has(f) && (!trimmed || clearSentinelRe.test(trimmed))) {
            card[f] = "";
          } else if (trimmed) {
            card[f] = trimmed;
          }
        }
      }
      if (typeof val["近期关键事件"] === "string" && val["近期关键事件"].trim()) {
        card["近期关键事件"] = mergeKeyEvents(card["近期关键事件"], val["近期关键事件"]);
      }
      const nextAliases = [...(card.aliases || [])];
      if (key !== existingName) nextAliases.push(key);
      if (Array.isArray(val["别名"])) nextAliases.push(...val["别名"]);
      if (Array.isArray(val.aliases)) nextAliases.push(...val.aliases);
      card.aliases = normalizeAliases(nextAliases, existingName);

      if (Array.isArray(val["未完成事项"]) && val["未完成事项"].length) {
        card["未完成事项"] = mergeUnfinishedItems(card["未完成事项"], val["未完成事项"], chatState.storyTime);
      }
      changedNpcs.push(existingName);
    }

    const targetName = existingName || key;
    const card = chatState.npcs[targetName];
    if (typeof val["传闻"] === "string" && val["传闻"].trim()) {
      pushRumor(chatState, {
        originNpc: targetName,
        location: card?.["位置"] || "",
        content: val["传闻"].trim()
      });
    }
  }

  const hasReportedInScene =
    Array.isArray(parsedData["在场NPC"]) &&
    parsedData["在场NPC"].every((x) => typeof x === "string");
  const reportedSet = new Set();
  for (const rawName of rawReportedInScene) {
    if (!rawName || (cleanPlayer && rawName === cleanPlayer) || GENERIC_TITLES.has(rawName)) continue;
    const resolved = findExistingNpcByNameOrAlias(chatState.npcs, rawName) || (chatState.npcs[rawName] ? rawName : "");
    if (resolved && !isDeceased(chatState, resolved)) {
      reportedSet.add(resolved);
    }
  }

  const effectiveWitnessSet = hasReportedInScene ? reportedSet : new Set(inSceneNames);
  for (const targetName of changedNpcs) {
    const card = chatState.npcs[targetName];
    if (effectiveWitnessSet.has(targetName) && card?.["近期关键事件"]) {
      recordKnows(chatState, {
        npc: targetName,
        fact: card["近期关键事件"],
        source: "witness",
        storyTime: chatState.storyTime
      });
    }
  }

  // Optional 0-extra-request off-stage NPC-to-NPC interactions (participant-only ledger facts)
  const addedInteractionIds = [];
  if (settings.livingWorld?.npcInteractionsEnabled !== false && Array.isArray(parsedData["幕后交集"])) {
    const beforeIxIds = new Set((chatState.world?.interactions || []).map((x) => x && x.id).filter(Boolean));
    for (const rawIx of parsedData["幕后交集"]) {
      if (!rawIx || typeof rawIx !== "object") continue;
      const rawParticipants = Array.isArray(rawIx["参与"])
        ? rawIx["参与"]
        : Array.isArray(rawIx.npcs)
          ? rawIx.npcs
          : [];
      const resolvedList = rawParticipants
        .map((n) => findExistingNpcByNameOrAlias(chatState.npcs, n) || String(n || "").trim())
        .filter((n) => n && chatState.npcs[n] && !isDeceased(chatState, n));
      const entry = upsertNpcInteraction(chatState, {
        kind: rawIx["类型"] || rawIx.kind || rawIx.type || "",
        npcs: resolvedList,
        location: rawIx["地点"] || rawIx.location || "",
        summary: rawIx["内容"] || rawIx.summary || "",
        fallout: rawIx["余波"] || rawIx["结果"] || rawIx.fallout || rawIx.outcome || "",
        rumor: rawIx["传闻"] || rawIx.rumor || "",
        oneWay: Boolean(rawIx["单向"] || rawIx.oneWay),
        awareNpcs: rawIx["知情方"] || rawIx.awareNpcs || null,
        floorId,
        storyTime: chatState.storyTime
      });
      if (entry && !beforeIxIds.has(entry.id)) {
        beforeIxIds.add(entry.id);
        addedInteractionIds.push(entry.id);
      }
    }
  }

  return {
    changedNpcs,
    addedNpcs,
    reportedInScene: Array.from(reportedSet),
    hasReportedInScene,
    addedInteractionIds,
    rawArcs: Array.isArray(parsedData["幕后支线"]) ? parsedData["幕后支线"] : []
  };
}

/**
 * Create the complete stateful NPC Life 4.0 engine bound to a host adapter.
 */
export function createNpcLifeEngine(host) {
  let settings = loadSettings(host);
  let chatState = loadChatState(host);
  const budget = createTurnBudget(settings.cost?.maxSubApiCallsPerTurn ?? 3);

  const listeners = new Set();
  let runningUpdate = null;
  let runningUpdateForce = false;
  let lastGenGuardKey = "";
  let runningBeforeGen = null;
  let worldbookDirty = false;

  const emitChange = () => {
    for (const fn of listeners) {
      try {
        fn({ settings, chatState, budget: budget.snapshot() });
      } catch {}
    }
  };

  const reloadForCurrentChat = () => {
    chatState = loadChatState(host);
    emitChange();
    return chatState;
  };

  const tryLateLegacyMigration = () => {
    let migrated = false;
    if (!host.storage.readGlobal(KEYS.SETTINGS) && !settings._migratedFromLegacy) {
      const nextS = loadSettings(host);
      if (nextS._migratedFromLegacy) {
        settings = nextS;
        budget.reset(budget.snapshot().turnKey, settings.cost?.maxSubApiCallsPerTurn ?? 3);
        migrated = true;
      }
    }
    if (!host.storage.readChatMeta(KEYS.CHAT_STATE) && Object.keys(chatState.npcs || {}).length === 0) {
      const nextC = loadChatState(host);
      if (Object.keys(nextC.npcs || {}).length > 0 || (nextC.world?.clocks || []).length > 0) {
        chatState = nextC;
        migrated = true;
      }
    }
    if (migrated) {
      emitChange();
      handleBeforeGeneration().catch(() => {});
    }
    return migrated;
  };

  const updateSettings = (updater) => {
    const next = typeof updater === "function" ? updater(structuredClone(settings)) : { ...settings, ...updater };
    settings = saveSettings(host, next);
    budget.reset(budget.snapshot().turnKey, settings.cost?.maxSubApiCallsPerTurn ?? 3);
    emitChange();
    return settings;
  };

  const computeNativeInjOpts = () => {
    const wbActive = settings.worldbook?.writeTarget !== "off" && host.worldbook.isAvailable();
    const includeNpcTable = !wbActive && settings.worldbook?.nativeInjectFallback !== false;
    return { wbActive, includeNpcTable, depth: settings.worldbook?.injectDepth ?? 3 };
  };

  const applyPromptInjections = async ({ recentText = "", latestUserText = "", isContinue = false } = {}) => {
    const { includeNpcTable, depth } = computeNativeInjOpts();
    const stageEnabled = settings.livingWorld?.enabled !== false && settings.livingWorld?.stageInjectEnabled !== false;
    const stageDepth = settings.livingWorld?.stageInjectDepth ?? 1;
    if (!settings.enabled) {
      await host.prompt.setInjection("", depth);
      await host.prompt.setStageInjection?.("", stageDepth);
      return { parallelText: "", stageText: "" };
    }
    const currentFloor = Math.max(0, host.chat.lastMessageId?.() ?? 0);
    const parallelText = buildMainPromptInjection(chatState, settings, recentText, {
      includeNpcTable,
      splitStage: stageEnabled,
      currentFloor
    });
    const playerName = host.chat.getPlayerInfo?.().name || "";
    const stageRole = settings.livingWorld?.stageInjectRole === "user" ? "user" : "system";
    const stageText = stageEnabled
      ? buildStagePromptInjection(chatState, settings, {
          recentReply: recentText,
          latestUserText,
          currentFloor,
          playerName,
          isContinue
        })
      : "";
    await host.prompt.setInjection(parallelText, depth);
    await host.prompt.setStageInjection?.(stageText, stageDepth, stageRole);
    return { parallelText, stageText };
  };

  const persistState = async (floorId = null, shouldSyncWb = true) => {
    if (Number.isSafeInteger(floorId) && floorId >= 0) {
      chatState = saveFloorSnapshot(host, chatState, floorId);
    } else {
      chatState = saveChatState(host, chatState);
    }
    if (shouldSyncWb) {
      try {
        await syncWorldbook(host, chatState, settings);
        worldbookDirty = false;
      } catch (err) {
        console.warn("[NPCLife v4] 同步世界书失败:", err);
      }
    }
    const recent = host.chat.getRecentAssistantMessages(1)[0]?.message || "";
    const latestUserText = host.chat.getLatestUserMessage?.() || "";
    await applyPromptInjections({ recentText: recent, latestUserText });
    emitChange();
    return chatState;
  };

  // Defer worldbook writes after settings changes; flushed before a real generation.
  const markWorldbookDirty = () => {
    worldbookDirty = true;
  };

  const flushWorldbookDirty = async () => {
    if (!worldbookDirty) return;
    worldbookDirty = false;
    try {
      await syncWorldbook(host, chatState, settings);
    } catch (err) {
      worldbookDirty = true;
      console.warn("[NPCLife v4] 同步世界书失败:", err);
    }
  };

  // --- API Profile Presets ---
  const saveApiProfile = (rawName = "", existingId = "") => {
    let savedId = "";
    updateSettings((s) => {
      const profiles = Array.isArray(s.apiProfiles) ? [...s.apiProfiles] : [];
      const targetId = String(existingId || "").trim();
      const idx = targetId ? profiles.findIndex((p) => p.id === targetId) : -1;
      const fallbackName = s.api.model || s.api.apiurl || `配置 ${profiles.length + 1}`;
      const cleanName = String(rawName || (idx >= 0 ? profiles[idx].name : fallbackName)).trim() || fallbackName;
      if (idx >= 0) {
        const updated = sanitizeApiProfile({ ...s.api, id: profiles[idx].id, name: cleanName }, idx);
        profiles[idx] = updated;
        savedId = updated.id;
      } else {
        const fresh = sanitizeApiProfile(
          { ...s.api, id: `prof_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`, name: cleanName },
          profiles.length
        );
        profiles.push(fresh);
        savedId = fresh.id;
      }
      s.apiProfiles = profiles;
      s.activeApiProfileId = savedId;
      return s;
    });
    return savedId;
  };

  const selectApiProfile = (profileId) => {
    const targetId = String(profileId || "").trim();
    let found = null;
    updateSettings((s) => {
      if (!targetId) {
        s.activeApiProfileId = "";
        return s;
      }
      const p = (s.apiProfiles || []).find((x) => x.id === targetId);
      if (!p) return s;
      found = p;
      s.activeApiProfileId = p.id;
      s.api = {
        apiurl: p.apiurl,
        key: p.key,
        model: p.model,
        direct: p.direct !== false,
        temperature: p.temperature,
        sendTemperature: p.sendTemperature !== false,
        reasoningEffort: p.reasoningEffort || "default",
        extraBody: p.extraBody || "",
        maxTokens: p.maxTokens,
        timeoutSec: p.timeoutSec
      };
      return s;
    });
    return found;
  };

  const deleteApiProfile = (profileId) => {
    const targetId = String(profileId || "").trim();
    if (!targetId) return false;
    let removed = false;
    updateSettings((s) => {
      const next = (s.apiProfiles || []).filter((p) => {
        if (p.id === targetId) {
          removed = true;
          return false;
        }
        return true;
      });
      s.apiProfiles = next;
      if (s.activeApiProfileId === targetId) s.activeApiProfileId = "";
      return s;
    });
    return removed;
  };

  const pinEncounterNpc = async (name = "") => {
    const clean = String(name || "").trim();
    if (!chatState.world.encounterMeta) {
      chatState.world.encounterMeta = { pinnedNpc: "", blockedNpcs: [], cooldowns: {}, lastInScene: [], secretRepeat: {} };
    }
    chatState.world.encounterMeta.pinnedNpc = chatState.world.encounterMeta.pinnedNpc === clean ? "" : clean;
    if (chatState.world.encounterMeta.pinnedNpc) {
      chatState.world.encounterMeta.blockedNpcs = (chatState.world.encounterMeta.blockedNpcs || []).filter(
        (n) => n !== chatState.world.encounterMeta.pinnedNpc
      );
    }
    return await persistState(null, false);
  };

  const toggleBlockEncounterNpc = async (name = "") => {
    const clean = String(name || "").trim();
    if (!clean) return chatState;
    if (!chatState.world.encounterMeta) {
      chatState.world.encounterMeta = { pinnedNpc: "", blockedNpcs: [], cooldowns: {}, lastInScene: [], secretRepeat: {} };
    }
    const em = chatState.world.encounterMeta;
    const set = new Set(em.blockedNpcs || []);
    if (set.has(clean)) set.delete(clean);
    else {
      set.add(clean);
      if (em.pinnedNpc === clean) em.pinnedNpc = "";
    }
    em.blockedNpcs = Array.from(set);
    return await persistState(null, false);
  };

  // --- Character CRUD (preserving user's auto-track & manual add/edit/rename workflow) ---
  const addNpc = async (name, fields = {}) => {
    const clean = String(name || "").trim();
    if (!clean) throw new Error("角色名不能为空");
    chatState.npcs[clean] = sanitizeNpcCard(clean, { ...createBlankNpcCard(), ...fields });
    return await persistState(null, true);
  };

  const updateNpc = async (name, fields = {}) => {
    if (!chatState.npcs[name]) throw new Error(`未找到角色「${name}」`);
    chatState.npcs[name] = sanitizeNpcCard(name, { ...chatState.npcs[name], ...fields });
    return await persistState(null, true);
  };

  const renameNpc = async (oldName, newName) => {
    const cleanNew = String(newName || "").trim();
    if (!cleanNew || !chatState.npcs[oldName] || oldName === cleanNew) return chatState;
    const card = chatState.npcs[oldName];
    card.aliases = normalizeAliases([...(card.aliases || []), oldName], cleanNew);
    chatState.npcs[cleanNew] = card;
    delete chatState.npcs[oldName];
    for (const clk of chatState.world.clocks) {
      if (clk.npc === oldName) clk.npc = cleanNew;
    }
    if (chatState.world.deceased[oldName]) {
      chatState.world.deceased[cleanNew] = chatState.world.deceased[oldName];
      delete chatState.world.deceased[oldName];
    }
    for (const k of chatState.world.ledger?.knows || []) {
      if (k.npc === oldName) k.npc = cleanNew;
    }
    for (const q of chatState.world.queue || []) {
      if (q.npc === oldName) q.npc = cleanNew;
    }
    for (const r of chatState.world.rumors || []) {
      if (r.originNpc === oldName) r.originNpc = cleanNew;
      if (Array.isArray(r.heardBy)) {
        r.heardBy = r.heardBy.map((n) => (n === oldName ? cleanNew : n));
      }
    }
    for (const ix of chatState.world.interactions || []) {
      if (Array.isArray(ix.npcs)) {
        ix.npcs = ix.npcs.map((n) => (n === oldName ? cleanNew : n));
      }
      if (Array.isArray(ix.surfacedBy)) {
        ix.surfacedBy = ix.surfacedBy.map((n) => (n === oldName ? cleanNew : n));
      }
    }
    const em = chatState.world.encounterMeta;
    if (em) {
      if (em.pinnedNpc === oldName) em.pinnedNpc = cleanNew;
      if (Array.isArray(em.blockedNpcs)) em.blockedNpcs = em.blockedNpcs.map((n) => (n === oldName ? cleanNew : n));
      if (Array.isArray(em.lastInScene)) em.lastInScene = em.lastInScene.map((n) => (n === oldName ? cleanNew : n));
      if (em.cooldowns?.[oldName] != null) {
        em.cooldowns[cleanNew] = em.cooldowns[oldName];
        delete em.cooldowns[oldName];
      }
      if (em.secretRepeat?.[oldName]) {
        em.secretRepeat[cleanNew] = em.secretRepeat[oldName];
        delete em.secretRepeat[oldName];
      }
    }
    return await persistState(null, true);
  };

  const deleteNpc = async (name) => {
    delete chatState.npcs[name];
    delete chatState.world.deceased[name];
    chatState.world.clocks = chatState.world.clocks.filter((c) => c.npc !== name);
    chatState.world.queue = chatState.world.queue.filter((q) => q.npc !== name);
    chatState.world.interactions = (chatState.world.interactions || []).filter(
      (ix) => Array.isArray(ix.npcs) && !ix.npcs.includes(name)
    );
    const em = chatState.world.encounterMeta;
    if (em) {
      if (em.pinnedNpc === name) em.pinnedNpc = "";
      if (Array.isArray(em.blockedNpcs)) em.blockedNpcs = em.blockedNpcs.filter((n) => n !== name);
      if (Array.isArray(em.lastInScene)) em.lastInScene = em.lastInScene.filter((n) => n !== name);
      delete em.cooldowns?.[name];
      delete em.secretRepeat?.[name];
    }
    return await persistState(null, true);
  };

  const toggleNpcTracked = async (name) => {
    if (!chatState.npcs[name]) return chatState;
    chatState.npcs[name].tracked = chatState.npcs[name].tracked === false;
    return await persistState(null, true);
  };

  const setNpcStance = async (name, stance) => {
    const cleanName = String(name || "").trim();
    const cleanStance = String(stance || "").trim();
    const card = chatState.npcs[cleanName];
    if (!card || !NPC_STANCES.includes(cleanStance)) return chatState;
    card["对主角立场"] = cleanStance;
    if (cleanStance === "亲密") {
      card.bondScore = Math.max(24, Number(card.bondScore) || 0);
      if ((Number(card.hostilityScore) || 0) >= 20) card.hostilityScore = 0;
    } else if (cleanStance === "友善" || cleanStance === "中立") {
      if ((Number(card.hostilityScore) || 0) >= 20) card.hostilityScore = 0;
      if (cleanStance === "中立" && (Number(card.bondScore) || 0) >= 24) card.bondScore = 12;
    } else if (cleanStance === "敌对") {
      card.hostilityScore = Math.max(24, Number(card.hostilityScore) || 0);
    }
    return await persistState(null, true);
  };

  const setNpcTier = async (name, tier) => {
    const cleanName = String(name || "").trim();
    const cleanTier = String(tier || "").trim();
    const card = chatState.npcs[cleanName];
    if (!card || !NPC_TIERS.includes(cleanTier)) return chatState;
    card.tier = cleanTier;
    card.tierLocked = true;
    return await persistState(null, true);
  };

  const reviveNpc = async (name) => {
    if (!reviveDeceasedNpc(chatState, name)) return chatState;
    return await persistState(null, true);
  };

  const clearCurrentChat = async () => {
    // Prune all saved floor snapshots so cleared NPCs cannot resurrect on future swipe/delete
    for (const floorId of chatState.snapshotFloors || []) {
      host.storage.deleteMessageMeta?.(floorId, KEYS.FLOOR_SNAP);
    }
    chatState = loadChatState({
      ...host,
      storage: { ...host.storage, readChatMeta: () => null, readLegacyChat: () => null }
    });
    return await persistState(null, true);
  };

  const importChatState = async (rawObj) => {
    if (!rawObj || typeof rawObj !== "object" || (!rawObj.npcs && !rawObj.world)) {
      throw new Error("无效的聊天档案 JSON 格式");
    }
    chatState = normalizeChatState(rawObj);
    return await persistState(null, true);
  };

  const getMainInjectionPreview = () => {
    const recent = host.chat.getRecentAssistantMessages(1)[0]?.message || "";
    const latestUserText = host.chat.getLatestUserMessage?.() || "";
    const { wbActive, includeNpcTable } = computeNativeInjOpts();
    const stageEnabled = settings.livingWorld?.enabled !== false && settings.livingWorld?.stageInjectEnabled !== false;
    const stageDepth = settings.livingWorld?.stageInjectDepth ?? 1;
    const currentFloor = Math.max(0, host.chat.lastMessageId?.() ?? 0);
    const worldbookText = wbActive ? formatWorldbookEntry(chatState, settings) : "";
    const nativeInjectionText = buildMainPromptInjection(chatState, settings, recent, {
      includeNpcTable,
      splitStage: stageEnabled,
      currentFloor
    });
    const stageInjectionText = stageEnabled
      ? buildStagePromptInjection(chatState, settings, {
          recentReply: recent,
          latestUserText,
          currentFloor: Math.max(0, host.chat.lastMessageId?.() ?? 0),
          playerName: host.chat.getPlayerInfo?.().name || ""
        })
      : "";
    const totalTokens =
      estimateTokens(worldbookText) + estimateTokens(nativeInjectionText) + estimateTokens(stageInjectionText);
    return {
      worldbookText,
      worldbookActive: wbActive,
      nativeInjectionText,
      stageInjectionText,
      stageActive: stageEnabled,
      stageDepth,
      totalTokens
    };
  };

  // --- Main Turn Update (called on MESSAGE_RECEIVED or manual button) ---
  const runUpdateTurn = async ({ force = false, bypassBudget = false, coreOnly = false } = {}) => {
    if (runningUpdate) {
      if (force && !runningUpdateForce) {
        const prevRes = await runningUpdate.catch(() => null);
        if (prevRes && !prevRes.skipped) return prevRes;
      } else {
        return runningUpdate;
      }
    }
    if (!settings.enabled && !force) return { ok: false, skipped: true, reason: "插件已关闭" };

    runningUpdateForce = Boolean(force);
    runningUpdate = (async () => {
      await Promise.resolve();
      try {
        const interval = Math.max(1, Math.min(5, Math.round(Number(settings.autoUpdateInterval) || 1)));
        const baseRecentCount = Math.max(1, Math.min(6, Number(settings.recentReplyCount) || 2));
        const recentCount = interval > 1 ? Math.min(6, Math.max(baseRecentCount, interval)) : baseRecentCount;
        const recentMsgs = host.chat.getRecentAssistantMessages(recentCount);
        if (!recentMsgs.length) {
          return { ok: false, skipped: true, reason: "暂无 AI 回复可分析" };
        }

        const latestMsg = recentMsgs[recentMsgs.length - 1];
        const floorId = latestMsg.message_id;

        if (!force && interval > 1 && Number(chatState.lastProcessedFloor) >= 0) {
          const probeMsgs = host.chat.getRecentAssistantMessages(interval + 4);
          const pendingCount = probeMsgs.filter(
            (m) => m.message_id > Number(chatState.lastProcessedFloor) && m.message_id <= floorId
          ).length;
          if (pendingCount > 0 && pendingCount < interval) {
            const msg = `攒批省流中（已累积 ${pendingCount}/${interval} 条 AI 回复）`;
            recordDiagnostic({ kind: "update", status: "skipped", detail: msg });
            emitChange();
            return { ok: false, skipped: true, reason: msg };
          }
        }
        const replyCap = settings.cost?.tokenSlimMode !== false ? Number(settings.cost?.replyCharCap) || 0 : 0;
        const cleanedReplies = recentMsgs.map((m, idx) => {
          const label = idx === recentMsgs.length - 1 ? "最新回复" : `较早回复 ${idx + 1}`;
          const text = settings.cost?.tokenSlimMode !== false ? cleanReplyText(m.message, replyCap) : m.message;
          return `【${label}】\n${text}`;
        });
        const repliesText = cleanedReplies.join("\n\n");
        const latestClean = cleanReplyText(latestMsg.message, 0);

        const minChars = Number(settings.minReplyChars) || 120;
        if (!force && latestClean.length < minChars) {
          const msg = `跳过自动更新：当前聊天最新正文仅 ${latestClean.length} 字（不足 ${minChars} 字，非副 API 问题）`;
          recordDiagnostic({ kind: "update", status: "skipped", detail: msg });
          emitChange();
          return { ok: false, skipped: true, reason: msg };
        }

        const turnKey = `${host.chat.currentChatId()}|${floorId}`;
        budget.reset(turnKey, settings.cost?.maxSubApiCallsPerTurn ?? 3);

        const narrativeLatest = extractNarrativeForPresence(latestClean);
        const inSceneNames = detectInSceneNpcs(narrativeLatest, chatState.npcs);
        const trackedNames = Object.keys(chatState.npcs).filter(
          (n) => chatState.npcs[n]?.tracked !== false && !isDeceased(chatState, n)
        );
        const latestDate = extractStoryDate(latestClean);

        // Optional idle-turn skip (default OFF so off-stage NPCs update every turn)
        if (
          !force &&
          settings.cost?.tokenSlimMode !== false &&
          settings.cost?.skipIdleTurns === true &&
          trackedNames.length > 0 &&
          inSceneNames.length === 0 &&
          (!latestDate || latestDate === chatState.world.lastStoryDate) &&
          floorId - (chatState.lastProcessedFloor || 0) < 2
        ) {
          recordDiagnostic({ kind: "update", status: "skipped", detail: "空转跳过（无在场NPC且时间未推进）" });
          emitChange();
          return { ok: false, skipped: true, reason: "空转跳过" };
        }

        const activeArcNpcs = [];
        for (const arc of chatState.world?.arcs || []) {
          if (arc && arc.status === "active") {
            if (arc.npc) activeArcNpcs.push(arc.npc);
            if (arc.partner) activeArcNpcs.push(arc.partner);
          }
        }
        const selection = selectNpcsForUpdateTurn(chatState, settings, {
          inSceneNames,
          arcNpcs: coreOnly ? [] : activeArcNpcs,
          currentFloor: floorId,
          coreOnly
        });
        if (selection.noCoreFound) {
          const msg = "当前没有标为 ⭐ 核心的角色，请先在「人物」页把重要角色标为 ⭐ 核心";
          recordDiagnostic({ kind: "update", status: "skipped", detail: msg });
          emitChange();
          return { ok: false, skipped: true, reason: msg };
        }

        const prevStoryTime = chatState.storyTime || "";
        // Advance fate clocks locally (0 API calls)
        advanceFateClocks(chatState, latestClean, settings);

        // Read relevant worldbook entries with relevance ranking + hard cap
        const latestUserText = host.chat.getLatestUserMessage();
        const wbRes = await readRelevantWorldbook(
          host,
          settings,
          [latestUserText, repliesText].filter(Boolean).join("\n\n"),
          inSceneNames,
          selection.selectedNames
        );

        // Optional incremental worldbook fate-clock scan (default OFF)
        if (settings.livingWorld?.fateClocks && settings.livingWorld?.autoScanWorldbook && wbRes.rawEntries.length) {
          await scanWorldbookForClocks(host, chatState, settings, wbRes.rawEntries, { budget });
        }

        // Compute read-only director directives (off-stage arcs, anti-stagnation, conditional plans & co-interaction nudge)
        const director = planDirectorDirectives(chatState, settings, {
          inSceneNames,
          currentFloor: floorId,
          prevStoryTime,
          storyTime: latestDate || prevStoryTime,
          narrativeText: narrativeLatest,
          restrictToNames: coreOnly ? selection.selectedNames : null
        });

        // Prepare selected NPC cards for prompt + one-time / spotlight persona ref attachment (worldbook + charCard fallback)
        const charCardInfo = host.chat.getCharacterCardInfo?.() || null;
        const scenarioRaw = charCardInfo?.scenario
          ? extractNarrativeForPresence(stripEjsTemplates(charCardInfo.scenario)).trim()
          : "";
        const scenarioText = scenarioRaw.length > 400 ? `${scenarioRaw.slice(0, 400)}…` : scenarioRaw;

        const promptCards = {};
        let refBudget = 2400;
        const chatId = host.chat.currentChatId();
        let includedWb = wbRes.text;

        for (const name of selection.selectedNames) {
          const cardCopy = structuredClone(chatState.npcs[name]);
          delete cardCopy.lastSeenFloor;
          delete cardCopy.lastSeenTime;
          delete cardCopy.leaveSnapshot;
          delete cardCopy.bondScore;
          delete cardCopy.intimateTurns;
          delete cardCopy.hostilityScore;
          delete cardCopy.bossPressure;
          delete cardCopy.bossLastDispatchFloor;
          delete cardCopy.bossPeakFloor;
          delete cardCopy.seekingSinceFloor;
          delete cardCopy.tier;
          delete cardCopy.tierLocked;
          delete cardCopy.lastUpdatedFloor;

          const isSpotlight = director.spotlightPersonaNpcs.includes(name);
          const cap = isSpotlight ? 360 : 480;
          let rawRef =
            settings.worldbook?.readEnabled && wbRes.rawEntries.length
              ? findNpcPersonaRef(wbRes.rawEntries, name, cardCopy.aliases, includedWb)
              : "";
          if (!rawRef && charCardInfo) {
            rawRef = extractNpcSnippetFromCard(charCardInfo, name, cardCopy.aliases, cap);
          }
          if (rawRef) {
            const used = attachPersonaRefSmart(cardCopy, name, rawRef, {
              slim: settings.cost?.tokenSlimMode !== false,
              chatId,
              remainingBudget: refBudget,
              forceRefresh: isSpotlight,
              cap
            });
            if (used > 0) {
              refBudget = Math.max(0, refBudget - used);
              includedWb += `\n\n${cardCopy["人设参考"]}`;
            }
          }
          promptCards[name] = cardCopy;
        }

        const playerInfo = host.chat.getPlayerInfo();
        const { messages, cardChars } = buildUpdateMessages({
          settings,
          chatState,
          repliesText,
          replyCount: recentMsgs.length,
          latestUserText,
          playerInfo,
          worldbookText: wbRes.text,
          scenarioText,
          currentCards: promptCards,
          inSceneNames,
          deferredNames: selection.deferredNames,
          coreOnly,
          currentFloor: floorId,
          directorBlock: director.promptBlock,
          skipHighBondNpcs: director.arcNpcs || [],
          expandMacro: host.prompt.expandMacros
        });

        // Call sub-API (max 2 attempts only when JSON parse fails; never retry hard API errors)
        let parsed = null;
        let lastRes = null;
        let lastParseError = "";
        for (let attempt = 1; attempt <= 2; attempt++) {
          lastRes = await callSubApi(host, settings, messages, {
            kind: attempt === 1 ? "update" : "update-retry",
            budget,
            bypassBudget: bypassBudget || attempt > 1,
            worldbookChars: wbRes.keptChars || wbRes.text.length,
            cardChars,
            replyChars: repliesText.length
          });
          if (!lastRes.ok) break;
          const rawForParse =
            settings.prefillJson && !String(lastRes.text || "").trim().startsWith("{")
              ? `{${lastRes.text}`
              : lastRes.text;
          const tryParse = parseJsonRobust(rawForParse);
          if (tryParse.ok) {
            parsed = tryParse.data;
            break;
          }
          if (attempt === 2) {
            const rawPreview = String(lastRes.text || "").replace(/\s+/g, " ").trim().slice(0, 120);
            lastParseError = `${tryParse.error || "JSON 解析失败"}${rawPreview ? `｜返回预览：${rawPreview}` : ""}`;
            recordDiagnostic({
              kind: "update",
              status: "error",
              tokens: lastRes.tokens,
              model: settings.api.model,
              detail: lastParseError
            });
          }
        }

        if (!parsed) {
          emitChange();
          return {
            ok: false,
            skipped: Boolean(lastRes?.skipped),
            error: lastRes?.error || lastRes?.reason || lastParseError || "JSON 解析失败"
          };
        }

        const effectiveMergeSettings = coreOnly ? { ...settings, autoTrack: false } : settings;
        const merged = mergeUpdateResponse(chatState, parsed, effectiveMergeSettings, playerInfo.name, inSceneNames, floorId);
        chatState.updateCount = (chatState.updateCount || 0) + 1;
        chatState.lastUpdateAt = Date.now();

        const updatedThisTurn = Array.from(new Set([...selection.selectedNames, ...(merged.addedNpcs || [])]));
        for (const uName of updatedThisTurn) {
          if (chatState.npcs[uName]) chatState.npcs[uName].lastUpdatedFloor = floorId;
        }

        const effectiveInScene = merged.hasReportedInScene
          ? merged.reportedInScene
          : detectInSceneNpcs(narrativeLatest, chatState.npcs).filter(
              (n) =>
                !isDeceased(chatState, n) &&
                !/(出国|外地|出差|千里之外|国外|海外|边境|异国)/.test(String(chatState.npcs[n]?.["位置"] || ""))
            );

        // Sync initial card relations + commit arc progress/side-effects & activity stagnation tracker
        syncInitialRelationsFromCards(chatState, floorId);
        applyArcUpdatesAndEffects(chatState, merged.rawArcs, {
          inSceneNames: effectiveInScene,
          floorId,
          storyTime: chatState.storyTime,
          settings,
          directorPlan: director,
          addedInteractionIds: merged.addedInteractionIds
        });
        recordNpcActivityProgress(chatState, {
          inSceneNames: effectiveInScene,
          floorId,
          storyTime: chatState.storyTime,
          narrativeText: narrativeLatest,
          updatedNames: updatedThisTurn
        });

        // Local living-world tick (0 extra API calls)
        updatePresenceAndSnapshots(chatState, {
          inSceneNames: effectiveInScene,
          floorId,
          storyTime: chatState.storyTime,
          skipInteractionIds: merged.addedInteractionIds,
          narrativeText: narrativeLatest,
          latestUserText,
          settings
        });
        diffuseRumorsLocal(chatState);
        refreshEncounterQueue(chatState, effectiveInScene);

        await persistState(floorId, true);
        return {
          ok: true,
          floorId,
          changedNpcs: merged.changedNpcs,
          addedNpcs: merged.addedNpcs,
          truncated: Boolean(lastRes?.truncated),
          tokens: lastRes?.tokens || 0
        };
      } finally {
        runningUpdate = null;
        runningUpdateForce = false;
      }
    })();

    return runningUpdate;
  };

  // --- Before Main Generation (single-flight & strictly read-only on chatState!) ---
  const handleBeforeGeneration = async (genOpts = {}) => {
    if (genOpts.dryRun || genOpts.type === "quiet" || genOpts.type === "impersonate") {
      return;
    }
    if (!settings.enabled) {
      await applyPromptInjections();
      return;
    }
    const lastId = host.chat.lastMessageId();
    const latestUserText = host.chat.getLatestUserMessage?.() || "";
    const genType = String(genOpts.type || "");
    const guardKey = `${host.chat.currentChatId()}|${lastId}|${genType}|${latestUserText.length}`;
    if (runningBeforeGen && lastGenGuardKey === guardKey) {
      return runningBeforeGen;
    }
    lastGenGuardKey = guardKey;
    runningBeforeGen = (async () => {
      await Promise.resolve();
      try {
        budget.reset(guardKey, settings.cost?.maxSubApiCallsPerTurn ?? 3);
        await flushWorldbookDirty();
        const recent = host.chat.getRecentAssistantMessages(1)[0]?.message || "";
        const cleanRecent = cleanReplyText(recent, 0);

        const isoMode = settings.livingWorld?.isolatedMode || (settings.livingWorld?.isolatedNpcCalls ? "all" : "off");
        if (settings.livingWorld?.enabled && isoMode !== "off") {
          const iso = await runIsolatedNpcUpdates(host, chatState, settings, cleanRecent, {
            budget,
            currentFloor: lastId,
            mode: isoMode
          });
          if (iso.updated.length) {
            await persistState(null, true);
            return;
          }
        }

        await applyPromptInjections({
          recentText: cleanRecent,
          latestUserText,
          isContinue: genType === "continue"
        });
        emitChange();
      } finally {
        runningBeforeGen = null;
      }
    })();
    return runningBeforeGen;
  };

  // --- Chat switch / app ready: reload local state; keep old auto-update only when the toggle is on ---
  const handleChatSwitch = async () => {
    reloadForCurrentChat();
    if (settings.enabled && settings.livingWorld?.updateOnChatSwitch !== false) {
      await handleBeforeGeneration();
      return;
    }
    await applyPromptInjections();
    emitChange();
  };

  // --- Unified Rollback on Message Delete / Swipe ---
  const handleRollback = async (maxValidFloor = null) => {
    const res = rollbackToLatestValidFloor(host, chatState, maxValidFloor);
    chatState = res.state;
    if (res.rolledBack) {
      try {
        await syncWorldbook(host, chatState, settings);
      } catch {}
      const recent = host.chat.getRecentAssistantMessages(1)[0]?.message || "";
      const latestUserText = host.chat.getLatestUserMessage?.() || "";
      await applyPromptInjections({ recentText: recent, latestUserText });
      emitChange();
    }
    return res;
  };

  return {
    getSettings: () => settings,
    getChatState: () => chatState,
    getBudget: () => budget,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    reloadForCurrentChat,
    tryLateLegacyMigration,
    updateSettings,
    saveApiProfile,
    selectApiProfile,
    deleteApiProfile,
    pinEncounterNpc,
    toggleBlockEncounterNpc,
    persistState,
    markWorldbookDirty,
    flushWorldbookDirty,
    addNpc,
    updateNpc,
    renameNpc,
    deleteNpc,
    toggleNpcTracked,
    setNpcStance,
    setNpcTier,
    reviveNpc,
    clearCurrentChat,
    importChatState,
    getMainInjectionPreview,
    runUpdateTurn,
    handleBeforeGeneration,
    handleChatSwitch,
    handleRollback,
    async scanClocksNow() {
      const wb = await readRelevantWorldbook(host, settings, "", [], Object.keys(chatState.npcs));
      const res = await scanWorldbookForClocks(host, chatState, settings, wb.rawEntries, {
        budget,
        bypassBudget: true
      });
      await persistState(null, false);
      return res;
    }
  };
}
