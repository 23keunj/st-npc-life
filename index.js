import { VERSION } from "./src/constants.js";
import { createHostAdapter } from "./src/host.js";
import { createNpcLifeEngine } from "./src/engine.js";
import { mountUi } from "./src/ui.js";

function waitForSillyTavern(timeoutMs = 60000, intervalMs = 250) {
  return new Promise((resolve) => {
    const started = Date.now();
    const tick = () => {
      try {
        const ctx = globalThis.SillyTavern?.getContext?.();
        if (ctx && ctx.eventSource) {
          resolve(ctx);
          return;
        }
      } catch {}
      if (Date.now() - started >= timeoutMs) {
        resolve(null);
        return;
      }
      setTimeout(tick, intervalMs);
    };
    tick();
  });
}

function waitForBody(timeoutMs = 30000) {
  if (typeof document === "undefined") return Promise.resolve(false);
  if (document.body) return Promise.resolve(true);
  return new Promise((resolve) => {
    const started = Date.now();
    const done = (ok) => {
      document.removeEventListener("DOMContentLoaded", onReady);
      resolve(ok);
    };
    const onReady = () => {
      if (document.body) done(true);
    };
    document.addEventListener("DOMContentLoaded", onReady, { once: true });
    const tick = () => {
      if (document.body) {
        done(true);
        return;
      }
      if (Date.now() - started >= timeoutMs) {
        done(false);
        return;
      }
      setTimeout(tick, 100);
    };
    tick();
  });
}

// Wait asynchronously for optional TavernHelper without blocking initial UI mount
function waitBrieflyForTavernHelper(timeoutMs = 8000, intervalMs = 200) {
  return new Promise((resolve) => {
    const started = Date.now();
    const tick = () => {
      const th = globalThis.TavernHelper || globalThis.window?.TavernHelper;
      if (th && typeof th.getVariables === "function") {
        resolve(th);
        return;
      }
      if (Date.now() - started >= timeoutMs) {
        resolve(null);
        return;
      }
      setTimeout(tick, intervalMs);
    };
    tick();
  });
}

async function boot() {
  if (globalThis.__npcLifeV4Loaded) return;
  globalThis.__npcLifeV4Loaded = true;

  try {
    const [st, hasBody] = await Promise.all([waitForSillyTavern(60000, 250), waitForBody(30000)]);
    if (!st || !hasBody) {
      globalThis.__npcLifeV4Loaded = false;
      console.warn("[NPCLife v4] 未检测到 SillyTavern 上下文或 document.body，等待重试。");
      return;
    }

    const host = createHostAdapter();
    const engine = createNpcLifeEngine(host);
    // Mount floating orb & entry points IMMEDIATELY so mobile users never wait on TavernHelper
    const ui = mountUi(host, engine);
    const ev = host.events.types();

    waitBrieflyForTavernHelper(8000, 200).then((th) => {
      if (th) {
        engine.tryLateLegacyMigration();
      }
    });

  let lastAutoTriggeredKey = "";
  let autoTimer = null;

  const scheduleAutoUpdate = (source) => {
    const s = engine.getSettings();
    if (!s.enabled || !s.autoUpdate) return;
    if (autoTimer) clearTimeout(autoTimer);
    autoTimer = setTimeout(async () => {
      autoTimer = null;
      const latest = host.chat.getRecentAssistantMessages(1)[0];
      if (!latest) return;
      const key = `${host.chat.currentChatId()}|${latest.message_id}|${latest.swipe_id ?? 0}|${latest.message.length}`;
      if (key === lastAutoTriggeredKey) return;
      lastAutoTriggeredKey = key;

      console.info(`[NPCLife v4] 触发自动更新 (${source}, floor=#${latest.message_id})`);
      const orbEl = document.getElementById("nl4-orb");
      orbEl?.classList.add("busy");
      try {
        const res = await engine.runUpdateTurn({ force: false });
        if (res.ok && res.truncated) {
          host.toast.warn("NPC 更新输出被 maxTokens 截断（可能漏掉部分角色），请在「接口」调大最大输出 Token");
        } else if (!res.ok && !res.skipped) {
          host.toast.warn(`自动更新失败：${res.error || res.reason || "请查看设置→诊断日志"}`);
        }
      } catch (err) {
        console.error("[NPCLife v4] 自动更新异常:", err);
      } finally {
        orbEl?.classList.remove("busy");
      }
    }, 350);
  };

  // 1. After AI replies -> listen to both MESSAGE_RECEIVED & CHARACTER_MESSAGE_RENDERED (deduped)
  host.events.on(ev.MESSAGE_RECEIVED, () => scheduleAutoUpdate("MESSAGE_RECEIVED"));
  if (ev.CHARACTER_MESSAGE_RENDERED) {
    host.events.on(ev.CHARACTER_MESSAGE_RENDERED, () => scheduleAutoUpdate("CHARACTER_MESSAGE_RENDERED"));
  }

  // 2. Before main generation -> filter quiet/dryRun/impersonate, single-flight dual-channel prompt injection
  host.events.on(ev.GENERATION_STARTED, async (type, _params, dryRun) => {
    if (dryRun || type === "quiet" || type === "impersonate") return;
    await engine.handleBeforeGeneration({ type: String(type || ""), dryRun: Boolean(dryRun) });
  });

  // 3. Swipe / delete -> unified rollback for BOTH NPC cards & living-world/clocks!
  host.events.on(ev.MESSAGE_DELETED, async () => {
    lastAutoTriggeredKey = "";
    await engine.handleRollback();
  });

  host.events.on(ev.MESSAGE_SWIPED, async () => {
    lastAutoTriggeredKey = "";
    const lastId = host.chat.lastMessageId();
    await engine.handleRollback(Math.max(-1, lastId - 1));
  });

  // 4. Switch chat & app ready -> reload independent v4 chat state & ensure orb/menu mounted
  if (ev.APP_READY) {
    host.events.on(ev.APP_READY, () => {
      ui.ensureMounted?.();
      engine.reloadForCurrentChat();
      engine.handleBeforeGeneration().catch(() => {});
    });
  }

  host.events.on(ev.CHAT_CHANGED, () => {
    lastAutoTriggeredKey = "";
    ui.ensureMounted?.();
    engine.reloadForCurrentChat();
    engine.handleBeforeGeneration().catch(() => {});
  });

  globalThis.__npcLifeV4 = {
    version: VERSION,
    host,
    engine,
    ui,
    open: () => ui.open()
  };

  console.info(`[NPCLife v4] 已独立启动 v${VERSION}`);
  } catch (err) {
    globalThis.__npcLifeV4Loaded = false;
    throw err;
  }
}

if (typeof window !== "undefined") {
  boot().catch((err) => console.error("[NPCLife v4] 启动失败:", err));
}
