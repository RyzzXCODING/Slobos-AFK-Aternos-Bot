"use strict";

const { addLog, getLogs } = require("./logger");
const mineflayer = require("mineflayer");
const { Movements, pathfinder, goals } = require("mineflayer-pathfinder");
const { GoalBlock } = goals;
const config = require("./settings.json");
const express = require("express");
const http = require("http");
const https = require("https");

// ============================================================
// EXPRESS SERVER - Keep Render/Aternos alive
// ============================================================
const app = express();
app.use(express.json());
const PORT = process.env.PORT || 5000;

// Multi-instance bot management
const MAX_INSTANCES = config.accounts ? config.accounts.length : 1;
const bots = []; // Array of bot instances: { id, account, bot, state, intervals, timeouts, isReconnecting, spawnHandled }

// Initialize bot instances from config
function initBotInstances() {
  const accounts = config.accounts && config.accounts.length > 0
    ? config.accounts
    : [config["bot-account"]];
  
  accounts.forEach((account, index) => {
    bots.push({
      id: index,
      account,
      bot: null,
      state: {
        connected: false,
        lastActivity: Date.now(),
        reconnectAttempts: 0,
        startTime: Date.now(),
        errors: [],
        wasThrottled: false,
      },
      intervals: [],
      timeouts: {
        reconnect: null,
        connection: null,
      },
      isReconnecting: false,
      spawnHandled: false,
      running: true,
    });
  });
  
  addLog(`[Init] Initialized ${bots.length} bot instance(s)`);
}

// Get instance by ID or return all
function getInstance(id) {
  if (id === undefined || id === null || id === "all") return bots;
  const idx = parseInt(id, 10);
  return bots[idx] ? [bots[idx]] : [];
}

// Clear timeouts for a specific instance
function clearInstanceTimeouts(inst) {
  if (inst.timeouts.reconnect) {
    clearTimeout(inst.timeouts.reconnect);
    inst.timeouts.reconnect = null;
  }
  if (inst.timeouts.connection) {
    clearTimeout(inst.timeouts.connection);
    inst.timeouts.connection = null;
  }
}

// Clear all intervals for a specific instance
function clearInstanceIntervals(inst) {
  if (inst.intervals.length > 0) {
    addLog(`[Cleanup] Clearing ${inst.intervals.length} intervals for ${inst.account.username}`);
    inst.intervals.forEach((id) => clearInterval(id));
    inst.intervals = [];
  }
}

// Add interval to a specific instance
function addInstanceInterval(inst, callback, delay) {
  const id = setInterval(callback, delay);
  inst.intervals.push(id);
  return id;
}

// Get reconnect delay for a specific instance
function getReconnectDelay(inst) {
  if (inst.state.wasThrottled) {
    inst.state.wasThrottled = false;
    const throttleDelay = 60000 + Math.floor(Math.random() * 60000);
    addLog(`[Bot:${inst.account.username}] Throttle detected - using extended delay: ${throttleDelay / 1000}s`);
    return throttleDelay;
  }
  
  const baseDelay = config.utils["auto-reconnect-delay"] || 3000;
  const maxDelay = config.utils["max-reconnect-delay"] || 30000;
  const delay = Math.min(
    baseDelay * Math.pow(2, inst.state.reconnectAttempts),
    maxDelay,
  );
  const jitter = Math.floor(Math.random() * 2000);
  return delay + jitter;
}

// Create bot for a specific instance
function createBotInstance(inst) {
  if (inst.isReconnecting) {
    addLog(`[Bot:${inst.account.username}] Already reconnecting, skipping...`);
    return;
  }
  if (!inst.running) {
    addLog(`[Bot:${inst.account.username}] Not running, skipping create`);
    return;
  }

  // Cleanup previous bot properly to avoid ghost bots
  if (inst.bot) {
    clearInstanceIntervals(inst);
    try {
      inst.bot.removeAllListeners();
      inst.bot.end();
    } catch (e) {
      addLog(`[Cleanup] Error ending previous bot for ${inst.account.username}:`, e.message);
    }
    inst.bot = null;
  }

  addLog(`[Bot:${inst.account.username}] Creating bot instance...`);
  const host = config.server.host || config.server.ip;
  const port = config.server.port || 25565;
  addLog(`[Bot:${inst.account.username}] Connecting to ${host}:${port}`);

  try {
    const botVersion =
      config.server.version && config.server.version.trim() !== ""
        ? config.server.version
        : false;
    
    inst.bot = mineflayer.createBot({
      username: inst.account.username,
      password: inst.account.password || undefined,
      auth: inst.account.type,
      host: host,
      port: port,
      version: botVersion,
      hideErrors: false,
      checkTimeoutInterval: 600000,
    });

    inst.bot.loadPlugin(pathfinder);

    // Connection timeout
    clearInstanceTimeouts(inst);
    inst.timeouts.connection = setTimeout(() => {
      if (!inst.state.connected) {
        addLog(`[Bot:${inst.account.username}] Connection timeout - no spawn received`);
        try {
          if (inst.bot) {
            inst.bot.removeAllListeners();
            inst.bot.end();
          }
        } catch (e) {
          /* ignore */
        }
        inst.bot = null;
        scheduleReconnect(inst);
      }
    }, 150000); // 150s - Aternos servers can take 90-120s to finish spawning a player

    // Guard against spawn firing twice
    inst.spawnHandled = false;

    inst.bot.once("spawn", () => {
      if (inst.spawnHandled) return;
      inst.spawnHandled = true;

      clearInstanceTimeouts(inst);
      inst.state.connected = true;
      inst.state.lastActivity = Date.now();
      inst.state.reconnectAttempts = 0;
      inst.isReconnecting = false;

      addLog(
        `[Bot:${inst.account.username}] [+] Successfully spawned on server! (Version: ${inst.bot.version})`,
      );
      if (
        config.discord &&
        config.discord.events &&
        config.discord.events.connect
      ) {
        sendDiscordWebhook(
          `[+] **Connected** to \`${host}\` as ${inst.account.username}`,
          0x4ade80,
        );
      }

      // Send join message
      inst.bot.chat("BOOM HELLO BRO!!!!");
      addLog(`[Bot:${inst.account.username}] [Chat] Sent join message: BOOM HELLO BRO!!!!`);

      // Use bot.version (auto-detected) instead of config value so minecraft-data always matches
      const mcData = require("minecraft-data")(inst.bot.version);
      const defaultMove = new Movements(inst.bot, mcData);
      defaultMove.allowFreeMotion = false;
      defaultMove.canDig = false;
      defaultMove.liquidCost = 1000;
      defaultMove.fallDamageCost = 1000;

      initializeModules(inst, mcData, defaultMove);

      // Attempt creative mode (only works if bot has OP and enabled in settings)
      setTimeout(() => {
        if (inst.bot && inst.state.connected && config.server["try-creative"]) {
          inst.bot.chat("/gamemode creative");
          addLog(`[Bot:${inst.account.username}] [INFO] Attempted to set creative mode (requires OP)`);
        }
      }, 3000);

      inst.bot.on("messagestr", (message) => {
        if (
          message.includes("commands.gamemode.success.self") ||
          message.includes("Set own game mode to Creative Mode")
        ) {
          addLog(`[Bot:${inst.account.username}] [INFO] Bot is now in Creative Mode.`);
        }
      });
    });

    // FIX: 'kicked' fires before 'end'. Remove the scheduleReconnect from 'kicked'
    // so that 'end' is the single source of reconnect truth, preventing double-trigger.
    inst.bot.on("kicked", (reason) => {
      const kickReason =
        typeof reason === "object" ? JSON.stringify(reason) : reason;
      addLog(`[Bot:${inst.account.username}] Kicked: ${kickReason}`);
      inst.state.connected = false;
      inst.state.errors.push({
        type: "kicked",
        reason: kickReason,
        time: Date.now(),
      });
      clearInstanceIntervals(inst);

      const reasonStr = String(kickReason).toLowerCase();
      if (
        reasonStr.includes("throttl") ||
        reasonStr.includes("wait before reconnect") ||
        reasonStr.includes("too fast")
      ) {
        addLog(
          `[Bot:${inst.account.username}] Throttle kick detected - will use extended reconnect delay`,
        );
        inst.state.wasThrottled = true;
      }

      if (
        config.discord &&
        config.discord.events &&
        config.discord.events.disconnect
      ) {
        sendDiscordWebhook(`[!] **Kicked** ${inst.account.username}: ${kickReason}`, 0xff0000);
      }
      // NOTE: do NOT call scheduleReconnect() here - 'end' will fire right after 'kicked' and handle it
    });

    // FIX: 'end' is the single reconnect trigger
    inst.bot.on("end", (reason) => {
      addLog(`[Bot:${inst.account.username}] Disconnected: ${reason || "Unknown reason"}`);
      inst.state.connected = false;
      clearInstanceIntervals(inst);
      inst.spawnHandled = false; // reset for next connection

      if (
        config.discord &&
        config.discord.events &&
        config.discord.events.disconnect
      ) {
        sendDiscordWebhook(
          `[-] **Disconnected** ${inst.account.username}: ${reason || "Unknown"}`,
          0xf87171,
        );
      }

      // ALWAYS reconnect — bot must never leave the server
      if (inst.running) {
        scheduleReconnect(inst);
      }
    });

    inst.bot.on("error", (err) => {
      const msg = err.message || "";
      addLog(`[Bot:${inst.account.username}] Error: ${msg}`);
      inst.state.errors.push({ type: "error", message: msg, time: Date.now() });
      // Don't reconnect on error - let 'end' event handle it
    });
  } catch (err) {
    addLog(`[Bot:${inst.account.username}] Failed to create bot: ${err.message}`);
    scheduleReconnect(inst);
  }
}

// Schedule reconnect for a specific instance
function scheduleReconnect(inst) {
  clearInstanceTimeouts(inst);

  // FIX: don't stack reconnect if already waiting
  if (inst.isReconnecting) {
    addLog(`[Bot:${inst.account.username}] Reconnect already scheduled, skipping duplicate.`);
    return;
  }

  inst.isReconnecting = true;
  inst.state.reconnectAttempts++;

  const delay = getReconnectDelay(inst);
  addLog(
    `[Bot:${inst.account.username}] Reconnecting in ${delay / 1000}s (attempt #${inst.state.reconnectAttempts})`,
  );

  inst.timeouts.reconnect = setTimeout(() => {
    inst.timeouts.reconnect = null;
    inst.isReconnecting = false;
    createBotInstance(inst);
  }, delay);
}

// Initialize modules for a specific instance
function initializeModules(inst, mcData, defaultMove) {
  addLog(`[Bot:${inst.account.username}] [Modules] Initializing all modules...`);
  const bot = inst.bot;

  // ---------- AUTO AUTH (REACTIVE) ----------
  if (config.utils["auto-auth"] && config.utils["auto-auth"].enabled) {
    const password = config.utils["auto-auth"].password;
    let authHandled = false;

    const tryAuth = (type) => {
      if (authHandled || !bot || !inst.state.connected) return;
      authHandled = true;
      if (type === "register") {
        bot.chat(`/register ${password} ${password}`);
        addLog(`[Bot:${inst.account.username}] [Auth] Detected register prompt - sent /register`);
      } else {
        bot.chat(`/login ${password}`);
        addLog(`[Bot:${inst.account.username}] [Auth] Detected login prompt - sent /login`);
      }
    };

    bot.on("messagestr", (message) => {
      if (authHandled) return;
      const msg = message.toLowerCase();
      if (
        msg.includes("/register") ||
        msg.includes("register ") ||
        msg.includes("지정된 비밀번호")
      ) {
        tryAuth("register");
      } else if (
        msg.includes("/login") ||
        msg.includes("login ") ||
        msg.includes("로그인")
      ) {
        tryAuth("login");
      }
    });

    // Failsafe: if no prompt after 10s, try login anyway
    setTimeout(() => {
      if (!authHandled && bot && inst.state.connected) {
        addLog(
          `[Bot:${inst.account.username}] [Auth] No prompt detected after 10s, sending /login as failsafe`,
        );
        bot.chat(`/login ${password}`);
        authHandled = true;
      }
    }, 10000);
  }

  // ---------- CHAT MESSAGES ----------
  if (config.utils["chat-messages"] && config.utils["chat-messages"].enabled) {
    const messages = config.utils["chat-messages"].messages;
    if (config.utils["chat-messages"].repeat) {
      let i = 0;
      addInstanceInterval(inst, () => {
        if (bot && inst.state.connected) {
          bot.chat(messages[i]);
          inst.state.lastActivity = Date.now();
          i = (i + 1) % messages.length;
        }
      }, config.utils["chat-messages"]["repeat-delay"] * 1000);
    } else {
      messages.forEach((msg, idx) => {
        setTimeout(() => {
          if (bot && inst.state.connected) bot.chat(msg);
        }, idx * 1000);
      });
    }
  }

  // ---------- MOVE TO POSITION ----------
  // FIX: only use position goal if circle-walk is NOT enabled (they fight over pathfinder)
  if (
    config.position &&
    config.position.enabled &&
    !(
      config.movement &&
      config.movement["circle-walk"] &&
      config.movement["circle-walk"].enabled
    )
  ) {
    bot.pathfinder.setMovements(defaultMove);
    bot.pathfinder.setGoal(
      new GoalBlock(config.position.x, config.position.y, config.position.z),
    );
    addLog(`[Bot:${inst.account.username}] [Position] Navigating to configured position...`);
  }

  // ---------- ANTI-AFK ----------
  if (config.utils["anti-afk"] && config.utils["anti-afk"].enabled) {
    // Arm swinging
    addInstanceInterval(inst,
      () => {
        if (!bot || !inst.state.connected) return;
        try {
          bot.swingArm();
        } catch (e) {}
      },
      10000 + Math.floor(Math.random() * 50000),
    );

    // Hotbar cycling
    addInstanceInterval(inst,
      () => {
        if (!bot || !inst.state.connected) return;
        try {
          const slot = Math.floor(Math.random() * 9);
          bot.setQuickBarSlot(slot);
        } catch (e) {}
      },
      30000 + Math.floor(Math.random() * 90000),
    );

    // Teabagging
    addInstanceInterval(inst,
      () => {
        if (
          !bot ||
          !inst.state.connected ||
          typeof bot.setControlState !== "function"
        )
          return;
        if (Math.random() > 0.9) {
          let count = 2 + Math.floor(Math.random() * 4);
          const doTeabag = () => {
            if (count <= 0 || !bot || typeof bot.setControlState !== "function")
              return;
            try {
              bot.setControlState("sneak", true);
              setTimeout(() => {
                if (bot && typeof bot.setControlState === "function")
                  bot.setControlState("sneak", false);
                count--;
                setTimeout(doTeabag, 150);
              }, 150);
            } catch (e) {}
          };
          doTeabag();
        }
      },
      120000 + Math.floor(Math.random() * 180000),
    );

    // FIX: micro-walk only when circle-walk is NOT running, to avoid interrupting pathfinder
    if (
      !(
        config.movement &&
        config.movement["circle-walk"] &&
        config.movement["circle-walk"].enabled
      )
    ) {
      addInstanceInterval(inst,
        () => {
          if (
            !bot ||
            !inst.state.connected ||
            typeof bot.setControlState !== "function"
          )
            return;
          try {
            const yaw = Math.random() * Math.PI * 2;
            bot.look(yaw, 0, true);
            bot.setControlState("forward", true);
            setTimeout(
              () => {
                if (bot && typeof bot.setControlState === "function")
                  bot.setControlState("forward", false);
              },
              500 + Math.floor(Math.random() * 1500),
            );
            inst.state.lastActivity = Date.now();
          } catch (e) {
            addLog(`[Bot:${inst.account.username}] [AntiAFK] Walk error:`, e.message);
          }
        },
        120000 + Math.floor(Math.random() * 360000),
      );
    }

    if (config.utils["anti-afk"].sneak) {
      try {
        if (typeof bot.setControlState === "function")
          bot.setControlState("sneak", true);
      } catch (e) {}
    }
  }

  // ---------- MOVEMENT MODULES ----------
  // FIX: check top-level movement.enabled flag
  if (config.movement && config.movement.enabled !== false) {
    // FIX: circle-walk and random-jump both jump - only run one jumping mechanism
    // random-jump is skipped if anti-afk jump is handled elsewhere; we only use random-jump here
    if (
      config.movement["circle-walk"] &&
      config.movement["circle-walk"].enabled
    ) {
      startCircleWalk(inst, defaultMove);
    }
    // FIX: only run random-jump if circle-walk is NOT running (circle-walk also keeps bot moving)
    if (
      config.movement["random-jump"] &&
      config.movement["random-jump"].enabled &&
      !(
        config.movement["circle-walk"] && config.movement["circle-walk"].enabled
      )
    ) {
      startRandomJump(inst);
    }
    if (
      config.movement["look-around"] &&
      config.movement["look-around"].enabled
    ) {
      startLookAround(inst);
    }
  }

  // ---------- CUSTOM MODULES ----------
  // FIX: avoidMobs AND combatModule conflict - if combat is enabled, don't run avoidMobs at the same time
  if (config.modules.avoidMobs && !config.modules.combat) {
    avoidMobs(inst);
  }
  if (config.modules.combat) {
    combatModule(inst, mcData);
  }
  if (config.modules.beds) {
    bedModule(inst, mcData);
  }
  if (config.modules.chat) {
    chatModule(inst);
  }

  addLog(`[Bot:${inst.account.username}] [Modules] All modules initialized!`);
}

// ============================================================
// MOVEMENT HELPERS (per instance)
// ============================================================
function startCircleWalk(inst, defaultMove) {
  const bot = inst.bot;
  const radius = config.movement["circle-walk"].radius;
  let angle = 0;
  let lastPathTime = 0;

  addInstanceInterval(inst, () => {
    if (!bot || !inst.state.connected) return;
    const now = Date.now();
    if (now - lastPathTime < 2000) return;
    lastPathTime = now;
    try {
      const x = bot.entity.position.x + Math.cos(angle) * radius;
      const z = bot.entity.position.z + Math.sin(angle) * radius;
      bot.pathfinder.setMovements(defaultMove);
      bot.pathfinder.setGoal(
        new GoalBlock(
          Math.floor(x),
          Math.floor(bot.entity.position.y),
          Math.floor(z),
        ),
      );
      angle += Math.PI / 4;
      inst.state.lastActivity = Date.now();
    } catch (e) {
      addLog(`[Bot:${inst.account.username}] [CircleWalk] Error:`, e.message);
    }
  }, config.movement["circle-walk"].speed);
}

function startRandomJump(inst) {
  const bot = inst.bot;
  addInstanceInterval(inst, () => {
    if (
      !bot ||
      !inst.state.connected ||
      typeof bot.setControlState !== "function"
    )
      return;
    try {
      bot.setControlState("jump", true);
      setTimeout(() => {
        if (bot && typeof bot.setControlState === "function")
          bot.setControlState("jump", false);
      }, 300);
      inst.state.lastActivity = Date.now();
    } catch (e) {
      addLog(`[Bot:${inst.account.username}] [RandomJump] Error:`, e.message);
    }
  }, config.movement["random-jump"].interval);
}

function startLookAround(inst) {
  const bot = inst.bot;
  addInstanceInterval(inst, () => {
    if (!bot || !inst.state.connected) return;
    try {
      const yaw = Math.random() * Math.PI * 2 - Math.PI;
      const pitch = (Math.random() * Math.PI) / 2 - Math.PI / 4;
      bot.look(yaw, pitch, false);
      inst.state.lastActivity = Date.now();
    } catch (e) {
      addLog(`[Bot:${inst.account.username}] [LookAround] Error:`, e.message);
    }
  }, config.movement["look-around"].interval);
}

// ============================================================
// CUSTOM MODULES (per instance)
// ============================================================

// Avoid mobs/players
function avoidMobs(inst) {
  const bot = inst.bot;
  const safeDistance = 5;
  addInstanceInterval(inst, () => {
    if (
      !bot ||
      !inst.state.connected ||
      typeof bot.setControlState !== "function"
    )
      return;
    try {
      const entities = Object.values(bot.entities).filter(
        (e) =>
          e.type === "mob" ||
          (e.type === "player" && e.username !== bot.username),
      );
      for (const e of entities) {
        if (!e.position) continue;
        const distance = bot.entity.position.distanceTo(e.position);
        if (distance < safeDistance) {
          bot.setControlState("back", true);
          setTimeout(() => {
            if (bot && typeof bot.setControlState === "function")
              bot.setControlState("back", false);
          }, 500);
          break;
        }
      }
    } catch (e) {
      addLog(`[Bot:${inst.account.username}] [AvoidMobs] Error:`, e.message);
    }
  }, 2000);
}

// Combat module
function combatModule(inst, mcData) {
  const bot = inst.bot;
  let lastAttackTime = 0;
  let lockedTarget = null;
  let lockedTargetExpiry = 0;

  // FIX: use physicsTick (not the deprecated physicTick)
  bot.on("physicsTick", () => {
    if (!bot || !inst.state.connected) return;
    if (!config.combat["attack-mobs"]) return;

    const now = Date.now();
    // FIX: 1.9+ attack cooldown - respect at least 600ms between swings
    if (now - lastAttackTime < 620) return;

    try {
      // FIX: only pick a new target if current one is gone or lock expired
      if (
        lockedTarget &&
        now < lockedTargetExpiry &&
        bot.entities[lockedTarget.id] &&
        lockedTarget.position
      ) {
        const dist = bot.entity.position.distanceTo(lockedTarget.position);
        if (dist < 4) {
          bot.attack(lockedTarget);
          lastAttackTime = now;
          return;
        } else {
          lockedTarget = null;
        }
      }

      // Pick a new target
      const mobs = Object.values(bot.entities).filter(
        (e) =>
          e.type === "mob" &&
          e.position &&
          bot.entity.position.distanceTo(e.position) < 4,
      );
      if (mobs.length > 0) {
        lockedTarget = mobs[0];
        lockedTargetExpiry = now + 3000; // stick to same mob for 3 seconds
        bot.attack(lockedTarget);
        lastAttackTime = now;
      }
    } catch (e) {
      addLog(`[Bot:${inst.account.username}] [Combat] Error:`, e.message);
    }
  });

  // FIX: autoEat - check foodPoints property on the item directly (works reliably)
  bot.on("health", () => {
    if (!config.combat["auto-eat"]) return;
    try {
      if (bot.food < 14) {
        const food = bot.inventory
          .items()
          .find((i) => i.foodPoints && i.foodPoints > 0);
        if (food) {
          bot
            .equip(food, "hand")
            .then(() => bot.consume())
            .catch((e) => addLog(`[Bot:${inst.account.username}] [AutoEat] Error:`, e.message));
        }
      }
    } catch (e) {
      addLog(`[Bot:${inst.account.username}] [AutoEat] Error:`, e.message);
    }
  });
}

// Bed module
function bedModule(inst, mcData) {
  const bot = inst.bot;
  let isTryingToSleep = false;

  addInstanceInterval(inst, async () => {
    if (!bot || !inst.state.connected) return;
    if (!config.beds["place-night"]) return; // FIX: check flag (was always skipping before)

    try {
      const isNight =
        bot.time.timeOfDay >= 12500 && bot.time.timeOfDay <= 23500;

      // FIX: use local guard instead of stale bot.isSleeping
      if (isNight && !isTryingToSleep) {
        const bedBlock = bot.findBlock({
          matching: (block) => block.name.includes("bed"),
          maxDistance: 8,
        });

        if (bedBlock) {
          isTryingToSleep = true;
          try {
            await bot.sleep(bedBlock);
            addLog(`[Bot:${inst.account.username}] [Bed] Sleeping...`);
          } catch (e) {
            // Can't sleep - maybe not night enough or monsters nearby
          } finally {
            isTryingToSleep = false;
          }
        }
      }
    } catch (e) {
      isTryingToSleep = false;
      addLog(`[Bot:${inst.account.username}] [Bed] Error:`, e.message);
    }
  }, 10000);
}

// Chat module
function chatModule(inst) {
  const bot = inst.bot;
  bot.on("chat", (username, message) => {
    if (!bot || username === bot.username) return;

    try {
      // FIX: send chat events to Discord if enabled
      if (
        config.discord &&
        config.discord.enabled &&
        config.discord.events &&
        config.discord.events.chat
      ) {
        sendDiscordWebhook(`💬 **${username}**: ${message}`, 0x7289da);
      }

      if (config.chat && config.chat.respond) {
        const lowerMsg = message.toLowerCase();
        if (lowerMsg.includes("hello") || lowerMsg.includes("hi")) {
          bot.chat(`Hello, ${username}!`);
        }
        if (message.startsWith("!tp ")) {
          const target = message.split(" ")[1];
          if (target) bot.chat(`/tp ${target}`);
        }
      }
    } catch (e) {
      addLog(`[Bot:${inst.account.username}] [Chat] Error:`, e.message);
    }
  });
}

// ============================================================
// CONSOLE COMMANDS
// ============================================================
const readline = require("readline");
const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
  terminal: false,
});

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  
  // Parse: [account] command
  // e.g., "0 say hello" or "all say hello" or just "say hello" (default first connected)
  const parts = trimmed.split(" ");
  let targetId = null;
  let cmd = trimmed;
  
  if (parts.length >= 2 && !isNaN(parseInt(parts[0], 10))) {
    targetId = parseInt(parts[0], 10);
    cmd = parts.slice(1).join(" ");
  } else if (parts[0] === "all") {
    targetId = "all";
    cmd = parts.slice(1).join(" ");
  }
  
  const instances = getInstance(targetId);
  if (instances.length === 0) {
    addLog("[Console] No matching bot instance");
    return;
  }
  
  const firstConnected = instances.find(inst => inst.state.connected && inst.bot);
  
  if (cmd.startsWith("say ")) {
    const msg = cmd.slice(4);
    instances.forEach(inst => {
      if (inst.bot && inst.state.connected) inst.bot.chat(msg);
    });
  } else if (cmd.startsWith("cmd ")) {
    const msg = "/" + cmd.slice(4);
    instances.forEach(inst => {
      if (inst.bot && inst.state.connected) inst.bot.chat(msg);
    });
  } else if (cmd === "status") {
    instances.forEach(inst => {
      const uptime = Math.floor((Date.now() - inst.state.startTime) / 1000);
      addLog(`[Bot:${inst.account.username}] Connected: ${inst.state.connected}, Uptime: ${formatUptime(uptime)}`);
    });
  } else if (cmd === "list") {
    if (firstConnected) firstConnected.bot.chat("/list");
    else addLog("[Console] No connected bot to run /list");
  } else if (cmd.startsWith("/")) {
    instances.forEach(inst => {
      if (inst.bot && inst.state.connected) inst.bot.chat(cmd);
    });
  } else {
    instances.forEach(inst => {
      if (inst.bot && inst.state.connected) inst.bot.chat(cmd);
    });
  }
});

// ============================================================
// DISCORD WEBHOOK INTEGRATION
// ============================================================
let lastDiscordSend = 0;
const DISCORD_RATE_LIMIT_MS = 5000; // min 5s between webhook calls

function sendDiscordWebhook(content, color = 0x0099ff) {
  if (
    !config.discord ||
    !config.discord.enabled ||
    !config.discord.webhookUrl ||
    config.discord.webhookUrl.includes("YOUR_DISCORD")
  )
    return;

  // FIX: Discord rate limiting - skip if sent too recently
  const now = Date.now();
  if (now - lastDiscordSend < DISCORD_RATE_LIMIT_MS) {
    addLog("[Discord] Rate limited - skipping webhook");
    return;
  }
  lastDiscordSend = now;

  const protocol = config.discord.webhookUrl.startsWith("https") ? https : http;
  const urlParts = new URL(config.discord.webhookUrl);

  const payload = JSON.stringify({
    username: config.name,
    embeds: [
      {
        description: content,
        color: color,
        timestamp: new Date().toISOString(),
        footer: { text: "Slobos AFK Bot" },
      },
    ],
  });

  const options = {
    hostname: urlParts.hostname,
    port: 443,
    path: urlParts.pathname + urlParts.search,
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      // FIX: use Buffer.byteLength instead of payload.length - handles non-ASCII (e.g. usernames with accents/emoji)
      "Content-Length": Buffer.byteLength(payload, "utf8"),
    },
  };

  const req = protocol.request(options, (res) => {
    // Silent success
  });

  req.on("error", (e) => {
    addLog(`[Discord] Error sending webhook: ${e.message}`);
  });

  req.write(payload);
  req.end();
}

// ============================================================
// CRASH RECOVERY - IMMORTAL MODE (per instance)
// ============================================================
process.on("uncaughtException", (err) => {
  const msg = err.message || "Unknown";
  addLog(`[FATAL] Uncaught Exception: ${msg}`);
  
  // Try to recover all instances
  bots.forEach(inst => {
    inst.state.errors.push({ type: "uncaught", message: msg, time: Date.now() });
    if (inst.state.errors.length > 100) {
      inst.state.errors = inst.state.errors.slice(-50);
    }
    inst.state.connected = false;
    clearInstanceIntervals(inst);
    if (inst.isReconnecting) {
      inst.isReconnecting = false;
      if (inst.timeouts.reconnect) {
        clearTimeout(inst.timeouts.reconnect);
        inst.timeouts.reconnect = null;
      }
    }
    if (inst.running) {
      setTimeout(() => scheduleReconnect(inst), 5000);
    }
  });
});

process.on("unhandledRejection", (reason) => {
  const msg = String(reason);
  addLog(`[FATAL] Unhandled Rejection: ${reason}`);
  
  bots.forEach(inst => {
    inst.state.errors.push({ type: "rejection", message: msg, time: Date.now() });
    if (inst.state.errors.length > 100) {
      inst.state.errors = inst.state.errors.slice(-50);
    }
    
    const isNetworkError =
      msg.includes("ETIMEDOUT") ||
      msg.includes("ECONNRESET") ||
      msg.includes("EPIPE") ||
      msg.includes("ENOTFOUND") ||
      msg.includes("timed out") ||
      msg.includes("PartialReadError");

    if (isNetworkError && !inst.isReconnecting) {
      addLog(`[Bot:${inst.account.username}] Network rejection — triggering reconnect...`);
      clearInstanceIntervals(inst);
      inst.state.connected = false;
      if (inst.bot) {
        try { inst.bot.end(); } catch (_) {}
        inst.bot = null;
      }
      if (inst.running) {
        scheduleReconnect(inst);
      }
    }
  });
});

process.on("SIGTERM", () => {
  addLog("[System] SIGTERM received — ignoring, bots will stay alive.");
});

process.on("SIGINT", () => {
  addLog("[System] SIGINT received — ignoring, bots will stay alive.");
});

// ============================================================
// HEALTH CHECK ENDPOINT (multi-instance)
// ============================================================
app.get("/health", (req, res) => {
  const instances = bots.map(inst => ({
    id: inst.id,
    username: inst.account.username,
    connected: inst.state.connected,
    uptime: Math.floor((Date.now() - inst.state.startTime) / 1000),
    coords: inst.bot && inst.bot.entity ? inst.bot.entity.position : null,
    lastActivity: inst.state.lastActivity,
    reconnectAttempts: inst.state.reconnectAttempts,
    running: inst.running,
  }));
  
  const connectedCount = instances.filter(i => i.connected).length;
  
  res.json({
    instances,
    summary: {
      total: instances.length,
      connected: connectedCount,
      memoryUsage: process.memoryUsage().heapUsed / 1024 / 1024,
    },
  });
});

app.get("/ping", (req, res) => res.send("pong"));

// ============================================================
// LOGS ENDPOINT
// ============================================================
app.get("/logs", (req, res) => {
  const logs = getLogs();

  const escapeHTML = (str) =>
    str.replace(
      /[&<>\"']/g,
      (m) =>
        ({
          "&": "&amp;",
          "<": "&lt;",
          ">": "&gt;",
          '"': "&quot;",
          "'": "&#39;",
        })[m],
    );

  const logCount = logs.length;

  res.send(`
    <!DOCTYPE html>
    <html lang="en">
      <head>
        <title>${config.name} - Logs</title>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <link rel="stylesheet" media="print" onload="this.media='all'"
              href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap">
        <style>
          *, *::before, *::after { box-sizing: border-box; }
          body {
            font-family: 'Inter', -apple-system, sans-serif;
            background: #0d1117;
            color: #e6edf3;
            margin: 0;
            padding: 40px 24px;
          }
          main {
            width: 100%;
            max-width: 760px;
            margin: 0 auto;
          }
          .back-btn {
            display: inline-flex;
            align-items: center;
            gap: 6px;
            font-size: 13px;
            font-weight: 500;
            color: #8b949e;
            text-decoration: none;
            background: #161b22;
            border: 1px solid #21262d;
            border-radius: 8px;
            padding: 7px 14px;
            margin-bottom: 32px;
            transition: color 0.2s, background 0.2s;
          }
          .back-btn:hover { background: #21262d; color: #c9d1d9; }
          .page-header {
            display: flex;
            align-items: flex-end;
            justify-content: space-between;
            margin-bottom: 20px;
            gap: 12px;
            flex-wrap: wrap;
          }
          .page-header-left h1 {
            font-size: 26px;
            font-weight: 700;
            color: #f0f6fc;
            margin: 0;
            line-height: 1.2;
          }
          .page-header-left p {
            font-size: 14px;
            color: #8b949e;
            margin: 6px 0 0;
          }
          .badge {
            font-size: 12px;
            font-weight: 600;
            color: #8b949e;
            background: #161b22;
            border: 1px solid #21262d;
            border-radius: 20px;
            padding: 4px 12px;
            white-space: nowrap;
          }
          .log-card {
            background: #0d1117;
            border: 1px solid #21262d;
            border-radius: 12px;
            overflow: hidden;
          }
          .log-card-header {
            background: #161b22;
            border-bottom: 1px solid #21262d;
            padding: 12px 18px;
            display: flex;
            align-items: center;
            gap: 8px;
          }
          .dot { width: 10px; height: 10px; border-radius: 50%; }
          .dot-red   { background: #ff5f57; }
          .dot-yellow{ background: #ffbd2e; }
          .dot-green { background: #28c840; }
          .log-card-title {
            font-size: 12px;
            font-weight: 500;
            color: #484f58;
            margin-left: 4px;
          }
          .log-body {
            padding: 16px 18px;
            max-height: 560px;
            overflow-y: auto;
            font-family: 'SF Mono', 'Fira Code', 'Consolas', monospace;
            font-size: 12.5px;
            line-height: 1.7;
          }
          .log-entry { display: block; padding: 1px 0; white-space: pre-wrap; word-break: break-all; }
          .log-entry.error   { color: #ff7b72; }
          .log-entry.warn    { color: #e3b341; }
          .log-entry.success { color: #3fb950; }
          .log-entry.control { color: #58a6ff; }
          .log-entry.default { color: #8b949e; }
          .empty-state {
            text-align: center;
            padding: 40px 20px;
            color: #484f58;
            font-size: 13px;
          }
          .refresh-bar {
            display: flex;
            align-items: center;
            justify-content: flex-end;
            gap: 6px;
            margin-top: 12px;
            font-size: 12px;
            color: #484f58;
          }
          .refresh-dot {
            width: 7px; height: 7px;
            border-radius: 50%;
            background: #3fb950;
            animation: pulse 2s infinite;
          }
          @keyframes pulse {
            0%, 100% { opacity: 1; }
            50% { opacity: 0.3; }
          }
          .console-row {
            display: flex;
            align-items: center;
            border-top: 1px solid #21262d;
            background: #0d1117;
            padding: 10px 18px;
            gap: 10px;
          }
          .console-prompt {
            font-family: 'SF Mono', 'Fira Code', 'Consolas', monospace;
            font-size: 13px;
            color: #3fb950;
            font-weight: 700;
            flex-shrink: 0;
            user-select: none;
          }
          .console-input {
            flex: 1;
            background: transparent;
            border: none;
            outline: none;
            font-family: 'SF Mono', 'Fira Code', 'Consolas', monospace;
            font-size: 12.5px;
            color: #e6edf3;
            caret-color: #3fb950;
          }
          .console-input::placeholder { color: #484f58; }
          .console-send {
            background: #0d2218;
            border: 1px solid #238636;
            color: #3fb950;
            font-size: 12px;
            font-weight: 600;
            padding: 5px 14px;
            border-radius: 6px;
            cursor: pointer;
            font-family: inherit;
            transition: background 0.2s;
            flex-shrink: 0;
          }
          .console-send:hover { background: #122d1a; }
          .console-send:disabled { opacity: 0.5; cursor: default; }
          .console-wrap { position: relative; }
          .cmd-suggestions {
            display: none;
            position: absolute;
            bottom: calc(100% + 6px);
            left: 0; right: 0;
            background: #161b22;
            border: 1px solid #30363d;
            border-radius: 10px;
            overflow: hidden;
            box-shadow: 0 8px 24px rgba(0,0,0,0.5);
            z-index: 10;
          }
          .cmd-suggestions.visible { display: block; }
          .cmd-item {
            display: flex;
            align-items: baseline;
            gap: 12px;
            padding: 9px 16px;
            cursor: pointer;
            transition: background 0.12s;
            border-bottom: 1px solid #21262d;
          }
          .cmd-item:last-child { border-bottom: none; }
          .cmd-item:hover, .cmd-item.active { background: #21262d; }
          .cmd-name {
            font-family: 'SF Mono', 'Fira Code', 'Consolas', monospace;
            font-size: 12.5px;
            font-weight: 700;
            color: #3fb950;
            flex-shrink: 0;
            min-width: 90px;
          }
          .cmd-desc { font-size: 12px; color: #6e7681; }
          footer { margin-top: 32px; text-align: center; }
          footer p { font-size: 12px; color: #484f58; margin: 0; }
        </style>
      </head>
      <body>
        <main>
          <a href="/" class="back-btn">&#8592; Back to Dashboard</a>
          <div class="page-header">
            <div class="page-header-left">
              <h1>Bot Logs</h1>
              <p>Live output from the AFK bots</p>
            </div>
            <span class="badge">${logCount} ${logCount === 1 ? "entry" : "entries"}</span>
          </div>
          <div class="log-card">
            <div class="log-card-header">
              <span class="dot dot-red"></span>
              <span class="dot dot-yellow"></span>
              <span class="dot dot-green"></span>
              <span class="log-card-title">bot.log</span>
            </div>
            <div class="log-body" id="log-body">
              ${logCount === 0
                ? `<div class="empty-state">No log entries yet. Start the bots to see output.</div>`
                : logs.map((l) => {
                    const escaped = escapeHTML(l);
                    const lower = l.toLowerCase();
                    let cls = "default";
                    if (lower.includes("error") || lower.includes("fail")) cls = "error";
                    else if (lower.includes("warn")) cls = "warn";
                    else if (lower.includes("[control]")) cls = "control";
                    else if (lower.includes("connect") || lower.includes("join") || lower.includes("spawn")) cls = "success";
                    return `<span class="log-entry ${cls}">${escaped}</span>`;
                  }).join("")
              }
            </div>
            <div class="console-wrap">
              <div class="cmd-suggestions" id="cmd-suggestions"></div>
              <div class="console-row">
                <span class="console-prompt">&gt;</span>
                <input
                  id="console-input"
                  class="console-input"
                  type="text"
                  placeholder="Type [id] command (e.g. '0 say hello' or 'all say hi')"
                  autocomplete="off"
                  spellcheck="false"
                >
                <button id="console-send" class="console-send">Send</button>
              </div>
            </div>
          </div>
          <div class="refresh-bar">
            <span class="refresh-dot"></span>
            <span id="refresh-label">Auto-refreshing every 5 seconds</span>
          </div>
          <footer>
            <p>AFK Bot Dashboard &middot; ${config.name}</p>
          </footer>
        </main>
        <script>
          (function() {
            var logBody  = document.getElementById('log-body');
            var input    = document.getElementById('console-input');
            var sendBtn  = document.getElementById('console-send');
            var label    = document.getElementById('refresh-label');
            var sugBox   = document.getElementById('cmd-suggestions');
            var refreshTimer = null;
            var typing = false;
            var activeIdx = -1;
            var COMMANDS = [
              { name: '/help',   desc: 'Show all available commands' },
              { name: '/pos',    desc: \"Show bot's current coordinates\" },
              { name: '/status', desc: 'Show connection status & uptime' },
              { name: '/list',   desc: 'List players on the server' },
              { name: '/say',    desc: 'Send a chat message in-game' },
            ];
            function scrollBottom() {
              if (logBody) logBody.scrollTop = logBody.scrollHeight;
            }
            function scheduleRefresh() {
              clearTimeout(refreshTimer);
              if (!typing) {
                refreshTimer = setTimeout(function() { location.reload(); }, 5000);
              }
            }
            function appendLocalEntry(text, cls) {
              var span = document.createElement('span');
              span.className = 'log-entry ' + (cls || 'control');
              span.textContent = text;
              logBody.appendChild(span);
              scrollBottom();
            }
            function hideSuggestions() {
              sugBox.classList.remove('visible');
              sugBox.innerHTML = '';
              activeIdx = -1;
            }
            function setActive(idx) {
              var items = sugBox.querySelectorAll('.cmd-item');
              items.forEach(function(el, i) {
                el.classList.toggle('active', i === idx);
              });
              activeIdx = idx;
            }
            function showSuggestions(val) {
              var query = val.toLowerCase();
              var matches = COMMANDS.filter(function(c) {
                return c.name.startsWith(query);
              });
              if (!matches.length) { hideSuggestions(); return; }
              sugBox.innerHTML = matches.map(function(c, i) {
                return '<div class="cmd-item" data-cmd="' + c.name + '">' +
                  '<span class="cmd-name">' + c.name + '</span>' +
                  '<span class="cmd-desc">' + c.desc + '</span>' +
                '</div>';
              }).join('');
              sugBox.querySelectorAll('.cmd-item').forEach(function(el) {
                el.addEventListener('mousedown', function(e) {
                  e.preventDefault();
                  input.value = el.dataset.cmd + ' ';
                  hideSuggestions();
                  input.focus();
                });
              });
              activeIdx = -1;
              sugBox.classList.add('visible');
            }
            input.addEventListener('input', function() {
              var val = input.value;
              if (val.startsWith('/')) {
                showSuggestions(val);
              } else {
                hideSuggestions();
              }
            });
            input.addEventListener('keydown', function(e) {
              var items = sugBox.querySelectorAll('.cmd-item');
              if (sugBox.classList.contains('visible') && items.length) {
                if (e.key === 'ArrowDown') {
                  e.preventDefault();
                  setActive(Math.min(activeIdx + 1, items.length - 1));
                  return;
                }
                if (e.key === 'ArrowUp') {
                  e.preventDefault();
                  setActive(Math.max(activeIdx - 1, 0));
                  return;
                }
                if (e.key === 'Tab' || (e.key === 'Enter' && activeIdx >= 0)) {
                  e.preventDefault();
                  var chosen = items[activeIdx >= 0 ? activeIdx : 0];
                  input.value = chosen.dataset.cmd + ' ';
                  hideSuggestions();
                  return;
                }
                if (e.key === 'Escape') {
                  hideSuggestions();
                  return;
                }
              }
              if (e.key === 'Enter') sendCommand();
            });
            function sendCommand() {
              var cmd = input.value.trim();
              if (!cmd) return;
              hideSuggestions();
              input.value = '';
              sendBtn.disabled = true;
              appendLocalEntry('> ' + cmd, 'control');
              fetch('/command', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ command: cmd })
              })
              .then(function(r) { return r.json(); })
              .then(function(data) {
                if (data.msg) {
                  data.msg.split('\\n').forEach(function(line) {
                    appendLocalEntry(line, data.success ? 'default' : 'error');
                  });
                }
              })
              .catch(function() {
                appendLocalEntry('Failed to send command.', 'error');
              })
              .finally(function() {
                sendBtn.disabled = false;
                input.focus();
                scheduleRefresh();
              });
            }
            sendBtn.addEventListener('click', sendCommand);
            input.addEventListener('focus', function() {
              typing = true;
              clearTimeout(refreshTimer);
              label.textContent = 'Auto-refresh paused while typing';
            });
            input.addEventListener('blur', function() {
              setTimeout(function() {
                hideSuggestions();
                typing = false;
                label.textContent = 'Auto-refreshing every 5 seconds';
                scheduleRefresh();
              }, 150);
            });
            scrollBottom();
            scheduleRefresh();
          })();
        </script>
      </body>
    </html>
  `);
});

// ============================================================
// CONTROL ENDPOINTS (multi-instance)
// ============================================================
app.post("/start", (req, res) => {
  const id = req.body.account !== undefined ? req.body.account : req.query.account;
  const instances = getInstance(id);
  
  if (instances.length === 0) {
    return res.json({ success: false, msg: "No matching bot instance" });
  }
  
  let started = 0;
  instances.forEach(inst => {
    if (!inst.running) {
      inst.running = true;
      inst.state.startTime = Date.now();
      inst.state.reconnectAttempts = 0;
      createBotInstance(inst);
      started++;
    }
  });
  
  addLog(`[Control] Started ${started} bot instance(s)`);
  res.json({ success: true, started, total: instances.length });
});

app.post("/stop", (req, res) => {
  const id = req.body.account !== undefined ? req.body.account : req.query.account;
  const instances = getInstance(id);
  
  if (instances.length === 0) {
    return res.json({ success: false, msg: "No matching bot instance" });
  }
  
  let stopped = 0;
  instances.forEach(inst => {
    if (inst.running) {
      inst.running = false;
      if (inst.bot) {
        inst.bot.end();
        inst.bot = null;
      }
      clearInstanceIntervals(inst);
      clearInstanceTimeouts(inst);
      inst.state.connected = false;
      stopped++;
    }
  });
  
  addLog(`[Control] Stopped ${stopped} bot instance(s)`);
  res.json({ success: true, stopped, total: instances.length });
});

app.post("/command", express.json(), (req, res) => {
  const cmd = (req.body.command || "").trim();
  const id = req.body.account !== undefined ? req.body.account : req.query.account;
  
  if (!cmd) return res.json({ success: false, msg: "Empty command." });
  
  const instances = getInstance(id);
  if (instances.length === 0) {
    return res.json({ success: false, msg: "No matching bot instance" });
  }
  
  addLog(`[Console] > ${cmd} (target: ${id === undefined ? 'first connected' : id})`);
  
  // Help command
  if (cmd === "/help") {
    const lines = [
      "Available commands:",
      "  /help          - Show this help message",
      "  /pos           - Show bot's current coordinates",
      "  /status        - Show bot connection status",
      "  /list          - Ask server for player list",
      "  /say <message> - Send a chat message in-game",
      "  /<anything>    - Send any Minecraft command directly",
      "  <text>         - Send plain chat (no slash needed)",
      "",
      "Targeting:",
      "  POST body: { command: 'say hi', account: 0 }",
      "  POST body: { command: 'say hi', account: 'all' }",
      "  Query: /command?account=0&command=say+hi",
    ];
    lines.forEach((l) => addLog(`[Console] ${l}`));
    return res.json({ success: true, msg: lines.join("\n") });
  }
  
  // /pos or /coords
  if (cmd === "/pos" || cmd === "/coords") {
    const results = instances.map(inst => {
      const pos = inst.bot && inst.bot.entity ? inst.bot.entity.position : null;
      return pos
        ? `[${inst.account.username}] Position: X=${Math.floor(pos.x)}  Y=${Math.floor(pos.y)}  Z=${Math.floor(pos.z)}`
        : `[${inst.account.username}] Position unavailable (bot not spawned)`;
    });
    const msg = results.join("\n");
    addLog(`[Console] ${msg}`);
    return res.json({ success: true, msg });
  }
  
  // /status
  if (cmd === "/status") {
    const results = instances.map(inst => {
      const status = inst.state.connected ? "Connected" : "Disconnected";
      const uptime = Math.floor((Date.now() - inst.state.startTime) / 1000);
      return `[${inst.account.username}] Status: ${status} | Uptime: ${uptime}s | Reconnects: ${inst.state.reconnectAttempts}`;
    });
    const msg = results.join("\n");
    addLog(`[Console] ${msg}`);
    return res.json({ success: true, msg });
  }
  
  // /list
  if (cmd === "/list") {
    const firstConnected = instances.find(inst => inst.bot && inst.state.connected);
    if (firstConnected) {
      firstConnected.bot.chat("/list");
      return res.json({ success: true, msg: "Requested player list from " + firstConnected.account.username });
    }
    return res.json({ success: false, msg: "No connected bot to run /list" });
  }
  
  // Send command to target instance(s)
  const connectedInstances = instances.filter(inst => inst.bot && typeof inst.bot.chat === "function");
  if (connectedInstances.length === 0) {
    const msg = instances.some(inst => inst.bot)
      ? "Bots are still connecting — try again in a moment."
      : "No bots running.";
    addLog(`[Console] ${msg}`);
    return res.json({ success: false, msg });
  }
  
  try {
    connectedInstances.forEach(inst => inst.bot.chat(cmd));
    const msg = `Sent to ${connectedInstances.length} bot(s): ${cmd}`;
    addLog(`[Console] ${msg}`);
    return res.json({ success: true, msg });
  } catch (err) {
    addLog(`[Console] Error: ${err.message}`);
    return res.json({ success: false, msg: err.message });
  }
});

// ============================================================
// MAIN DASHBOARD (multi-instance)
// ============================================================
app.get("/", (req, res) => {
  const host = config.server.host || config.server.ip;
  const port = config.server.port || 25565;
  const instanceCount = bots.length;
  
  res.send(`
    <!DOCTYPE html>
    <html lang="en">
      <head>
        <title>${config.name} Dashboard</title>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <link rel="stylesheet" media="print" onload="this.media='all'"
              href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap">
        <style>
          *, *::before, *::after { box-sizing: border-box; }
          body {
            font-family: 'Inter', -apple-system, sans-serif;
            background: #0d1117;
            color: #e6edf3;
            margin: 0;
            padding: 24px;
          }
          main { width: 100%; max-width: 1200px; margin: 0 auto; }
          header { margin-bottom: 28px; }
          header h1 { font-size: 26px; font-weight: 700; color: #f0f6fc; margin: 0; line-height: 1.2; }
          header p { font-size: 14px; color: #8b949e; margin: 6px 0 0; line-height: 1.5; }
          .summary {
            display: grid;
            grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
            gap: 12px;
            margin-bottom: 24px;
          }
          .summary-card {
            background: #161b22;
            border: 1px solid #21262d;
            border-radius: 10px;
            padding: 16px 20px;
            text-align: center;
          }
          .summary-card dt { font-size: 12px; color: #8b949e; font-weight: 600; margin-bottom: 4px; }
          .summary-card dd { margin: 0; font-size: 24px; font-weight: 700; color: #e6edf3; line-height: 1.3; }
          .instance-grid {
            display: grid;
            grid-template-columns: repeat(auto-fill, minmax(320px, 1fr));
            gap: 16px;
          }
          .instance-card {
            background: #161b22;
            border: 1px solid #21262d;
            border-radius: 12px;
            padding: 20px;
            transition: border-color 0.3s, box-shadow 0.3s;
          }
          .instance-card:hover { border-color: #30363d; }
          .instance-header {
            display: flex;
            align-items: center;
            gap: 12px;
            margin-bottom: 16px;
          }
          .instance-avatar {
            width: 44px; height: 44px;
            border-radius: 50%;
            display: flex; align-items: center; justify-content: center;
            font-size: 18px; font-weight: 700; flex-shrink: 0;
          }
          .instance-avatar.online  { background: #238636; }
          .instance-avatar.offline { background: #da3633; }
          .instance-avatar.connecting { background: #9e6a03; }
          .instance-info { flex: 1; min-width: 0; }
          .instance-name { font-size: 16px; font-weight: 700; color: #f0f6fc; margin: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
          .instance-status { font-size: 12px; color: #8b949e; margin: 2px 0 0; }
          .instance-stats {
            display: grid;
            grid-template-columns: 1fr 1fr;
            gap: 12px;
            margin-bottom: 16px;
          }
          .stat { background: #0d1117; border: 1px solid #21262d; border-radius: 8px; padding: 12px; }
          .stat dt { font-size: 11px; color: #8b949e; font-weight: 600; margin-bottom: 4px; }
          .stat dd { margin: 0; font-size: 15px; font-weight: 600; color: #e6edf3; line-height: 1.3; }
          .instance-controls { display: grid; gap: 8px; }
          .btn {
            min-height: 40px; border-radius: 8px;
            font-size: 13px; font-weight: 600;
            cursor: pointer; letter-spacing: 0.3px;
            transition: opacity 0.2s, filter 0.2s;
            font-family: inherit;
            border: none;
          }
          .btn:hover { filter: brightness(1.1); }
          .btn:active { opacity: 0.85; }
          .btn:disabled { opacity: 0.5; cursor: not-allowed; filter: none; }
          .btn-start { background: #0d2218; color: #3fb950; border: 2px solid #238636; }
          .btn-stop { background: #200d0d; color: #f85149; border: 2px solid #da3633; }
          .global-controls {
            display: flex;
            gap: 12px;
            margin-bottom: 24px;
            flex-wrap: wrap;
          }
          .global-controls .btn { flex: 1; min-width: 180px; }
          .global-controls .btn-secondary {
            background: #161b22; color: #8b949e;
            border: 1px solid #21262d;
          }
          .global-controls .btn-secondary:hover { background: #21262d; color: #c9d1d9; }
          footer { margin-top: 20px; text-align: center; }
          footer p { font-size: 12px; color: #484f58; margin: 0; }
          .loading { text-align: center; color: #8b949e; padding: 40px; }
        </style>
      </head>
      <body>
        <main>
          <header>
            <h1>${config.name} Dashboard</h1>
            <p>Minecraft AFK Bot &middot; ${instanceCount} instance(s) &middot; ${host}:${port}</p>
          </header>
          
          <div class="summary" id="summary">
            <div class="summary-card">
              <dt>Total Bots</dt>
              <dd id="total-count">${instanceCount}</dd>
            </div>
            <div class="summary-card">
              <dt>Connected</dt>
              <dd id="connected-count" style="color: #3fb950;">—</dd>
            </div>
            <div class="summary-card">
              <dt>Disconnected</dt>
              <dd id="disconnected-count" style="color: #f85149;">—</dd>
            </div>
            <div class="summary-card">
              <dt>Memory</dt>
              <dd id="memory-usage">—</dd>
            </div>
          </div>
          
          <div class="global-controls">
            <button class="btn btn-start" onclick="startAll()" id="start-all-btn">Start All</button>
            <button class="btn btn-stop" onclick="stopAll()" id="stop-all-btn">Stop All</button>
            <a href="/logs" class="btn btn-secondary">View Logs</a>
          </div>
          
          <section aria-label="Bot instances">
            <div class="instance-grid" id="instance-grid">
              <div class="loading">Loading bot status...</div>
            </div>
          </section>
          
          <footer>
            <p>Status updates every 5 seconds</p>
          </footer>
        </main>
        <script>
          function formatUptime(s) {
            const h = Math.floor(s / 3600);
            const m = Math.floor((s % 3600) / 60);
            const sec = s % 60;
            if (h > 0) return h + 'h ' + m + 'm ' + sec + 's';
            if (m > 0) return m + 'm ' + sec + 's';
            return sec + ' seconds';
          }
          
          async function update() {
            try {
              const r = await fetch('/health');
              const data = await r.json();
              const instances = data.instances || [];
              const summary = data.summary || {};
              
              // Update summary
              document.getElementById('total-count').textContent = summary.total || instances.length;
              document.getElementById('connected-count').textContent = summary.connected || 0;
              document.getElementById('disconnected-count').textContent = (summary.total || instances.length) - (summary.connected || 0);
              document.getElementById('memory-usage') = (summary.memoryUsage || 0).toFixed(1) + ' MB';
              
              // Update instance grid
              const grid = document.getElementById('instance-grid');
              if (instances.length === 0) {
                grid.innerHTML = '<div class="loading">No bot instances configured</div>';
                return;
              }
              
              grid.innerHTML = instances.map(inst => {
                const online = inst.connected;
                const statusClass = online ? 'online' : (inst.running ? 'connecting' : 'offline');
                const statusText = online ? 'Connected' : (inst.running ? 'Connecting...' : 'Stopped');
                const uptime = inst.uptime ? formatUptime(inst.uptime) : '—';
                const coords = inst.coords ? 'X ' + Math.floor(inst.coords.x) + ', Y ' + Math.floor(inst.coords.y) + ', Z ' + Math.floor(inst.coords.z) : '—';
                const avatarLetter = inst.username.slice(-1).toUpperCase();
                
                return '<div class="instance-card" data-id="' + inst.id + '">' +
                  '<div class="instance-header">' +
                    '<div class="instance-avatar ' + statusClass + '">' + avatarLetter + '</div>' +
                    '<div class="instance-info">' +
                      '<div class="instance-name">' + inst.username + '</div>' +
                      '<div class="instance-status">' + statusText + '</div>' +
                    '</div>' +
                  '</div>' +
                  '<div class="instance-stats">' +
                    '<div class="stat"><dt>Uptime</dt><dd id="uptime-' + inst.id + '">' + uptime + '</dd></div>' +
                    '<div class="stat"><dt>Reconnects</dt><dd>' + (inst.reconnectAttempts || 0) + '</dd></div>' +
                    '<div class="stat"><dt>Coords</dt><dd style="font-size: 11px;">' + coords + '</dd></div>' +
                    '<div class="stat"><dt>Last Seen</dt><dd id="last-' + inst.id + '">' + (inst.lastActivity ? new Date(inst.lastActivity).toLocaleTimeString() : '—') + '</dd></div>' +
                  '</div>' +
                  '<div class="instance-controls">' +
                    (inst.running ?
                      '<button class="btn btn-stop" onclick="stopOne(' + inst.id + ')" id="stop-' + inst.id + '">Stop</button>' :
                      '<button class="btn btn-start" onclick="startOne(' + inst.id + ')" id="start-' + inst.id + '">Start</button>'
                    ) +
                  '</div>' +
                '</div>';
              }).join('');
              
            } catch (e) {
              console.error('Update failed:', e);
            }
          }
          
          async function startAll() {
            const btn = document.getElementById('start-all-btn');
            btn.disabled = true;
            btn.textContent = 'Starting...';
            try {
              const r = await fetch('/start', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ account: 'all' }) });
              const data = await r.json();
              if (data.success) btn.textContent = 'Started ' + data.started;
              else alert('Failed: ' + data.msg);
            } catch (e) { alert('Error: ' + e); }
            btn.disabled = false;
            update();
          }
          
          async function stopAll() {
            const btn = document.getElementById('stop-all-btn');
            btn.disabled = true;
            btn.textContent = 'Stopping...';
            try {
              const r = await fetch('/stop', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ account: 'all' }) });
              const data = await r.json();
              if (data.success) btn.textContent = 'Stopped ' + data.stopped;
              else alert('Failed: ' + data.msg);
            } catch (e) { alert('Error: ' + e); }
            btn.disabled = false;
            update();
          }
          
          async function startOne(id) {
            const btn = document.getElementById('start-' + id);
            btn.disabled = true;
            btn.textContent = 'Starting...';
            try {
              const r = await fetch('/start', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ account: id }) });
              const data = await r.json();
              if (!data.success) alert('Failed: ' + data.msg);
            } catch (e) { alert('Error: ' + e); }
            btn.disabled = false;
            update();
          }
          
          async function stopOne(id) {
            const btn = document.getElementById('stop-' + id);
            btn.disabled = true;
            btn.textContent = 'Stopping...';
            try {
              const r = await fetch('/stop', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ account: id }) });
              const data = await r.json();
              if (!data.success) alert('Failed: ' + data.msg);
            } catch (e) { alert('Error: ' + e); }
            btn.disabled = false;
            update();
          }
          
          setInterval(update, 5000);
          update();
        </script>
      </body>
    </html>
  `);
});

// ============================================================
// TUTORIAL
// ============================================================
app.get("/tutorial", (req, res) => {
  res.send(`
    <!DOCTYPE html>
    <html lang="en">
      <head>
        <title>${config.name} - Setup Guide</title>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <link rel="stylesheet" media="print" onload="this.media='all'"
              href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap">
        <style>
          *, *::before, *::after { box-sizing: border-box; }
          body { font-family: 'Inter', -apple-system, sans-serif; background: #0d1117; color: #e6edf3; margin: 0; padding: 40px 24px; }
          main { width: 100%; max-width: 560px; margin: 0 auto; }
          .back-btn { display: inline-flex; align-items: center; gap: 6px; font-size: 13px; font-weight: 500; color: #8b949e; text-decoration: none; background: #161b22; border: 1px solid #21262d; border-radius: 8px; padding: 7px 14px; margin-bottom: 32px; transition: color 0.2s, background 0.2s; }
          .back-btn:hover { background: #21262d; color: #c9d1d9; }
          header { margin-bottom: 32px; }
          header h1 { font-size: 26px; font-weight: 700; color: #f0f6fc; margin: 0; line-height: 1.2; }
          header p { font-size: 14px; color: #8b949e; margin: 6px 0 0; line-height: 1.5; }
          .step-card { background: #161b22; border: 1px solid #21262d; border-radius: 12px; padding: 24px; margin-bottom: 16px; }
          .step-header { display: flex; align-items: center; gap: 14px; margin-bottom: 18px; }
          .step-number { width: 32px; height: 32px; border-radius: 50%; background: #0d2218; border: 2px solid #238636; color: #3fb950; font-size: 14px; font-weight: 700; display: flex; align-items: center; justify-content: center; flex-shrink: 0; }
          .step-title { font-size: 16px; font-weight: 700; color: #f0f6fc; margin: 0; }
          ol { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 10px; }
          li { font-size: 14px; color: #8b949e; line-height: 1.6; padding-left: 20px; position: relative; }
          li::before { content: "·"; position: absolute; left: 6px; color: #3fb950; font-weight: 700; }
          li strong { color: #e6edf3; font-weight: 600; }
          code { background: #21262d; border: 1px solid #30363d; padding: 2px 7px; border-radius: 5px; font-family: 'SF Mono', 'Fira Code', monospace; font-size: 12px; color: #e6edf3; }
          a { color: #58a6ff; text-decoration: none; }
          a:hover { text-decoration: underline; }
          footer { margin-top: 32px; text-align: center; }
          footer p { font-size: 12px; color: #484f58; margin: 0; }
        </style>
      </head>
      <body>
        <main>
          <a href="/" class="back-btn">&#8592; Back to Dashboard</a>
          <header>
            <h1>Setup Guide</h1>
            <p>Get your AFK bot farm running</p>
          </header>
          <div class="step-card">
            <div class="step-header"><div class="step-number">1</div><h2 class="step-title">Configure Server</h2></div>
            <ol>
              <li>Go to <strong>Aternos</strong> and open your server.</li>
              <li>Install <strong>Paper/Bukkit</strong> as your server software.</li>
              <li>Enable <strong>Cracked</strong> mode (offline-mode).</li>
              <li>Install plugins: <code>ViaVersion</code>, <code>ViaBackwards</code>, <code>ViaRewind</code></li>
            </ol>
          </div>
          <div class="step-card">
            <div class="step-header"><div class="step-number">2</div><h2 class="step-title">Configure Accounts</h2></div>
            <ol>
              <li>Edit <code>settings.json</code> with your server host (IP or domain).</li>
              <li>Accounts are defined in the <code>accounts</code> array (30 YOYOY1-YOYOY30).</li>
              <li>All use the same password <code>chalol78</code> for auto-auth.</li>
            </ol>
          </div>
          <div class="step-card">
            <div class="step-header"><div class="step-number">3</div><h2 class="step-title">Deploy</h2></div>
            <ol>
              <li>Upload to <strong>GitHub</strong> or your hosting platform.</li>
              <li>Run <code>npm start</code> — all bots connect with staggered delays.</li>
              <li>Monitor via dashboard at <code>/</code> or <code>/health</code>.</li>
            </ol>
          </div>
          <footer><p>AFK Bot Dashboard &middot; ${config.name}</p></footer>
        </main>
      </body>
    </html>
  `);
});

// ============================================================
// SERVER START
// ============================================================
const server = app.listen(PORT, "0.0.0.0", () => {
  addLog(`[Server] HTTP server started on port ${server.address().port}`);
});
server.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    const fallbackPort = PORT + 1;
    addLog(`[Server] Port ${PORT} in use - trying port ${fallbackPort}`);
    server.listen(fallbackPort, "0.0.0.0");
  } else {
    addLog(`[Server] HTTP server error: ${err.message}`);
  }
});

// ============================================================
// UTILS
// ============================================================
function formatUptime(seconds) {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  return `${h}h ${m}m ${s} s`;
}

// ============================================================
// SELF-PING - Prevent Render from sleeping
// ============================================================
const SELF_PING_INTERVAL = 10 * 60 * 1000;

function startSelfPing() {
  const renderUrl = process.env.RENDER_EXTERNAL_URL;
  if (!renderUrl) {
    addLog("[KeepAlive] No RENDER_EXTERNAL_URL set - self-ping disabled (running locally)");
    return;
  }
  setInterval(() => {
    const protocol = renderUrl.startsWith("https") ? https : http;
    protocol
      .get(`${renderUrl}/ping`, (res) => {
        // Silent success
      })
      .on("error", (err) => {
        addLog(`[KeepAlive] Self-ping failed: ${err.message}`);
      });
  }, SELF_PING_INTERVAL);
  addLog("[KeepAlive] Self-ping system started (every 10 min)");
}

startSelfPing();

// ============================================================
// MEMORY MONITORING
// ============================================================
setInterval(
  () => {
    const mem = process.memoryUsage();
    const heapMB = (mem.heapUsed / 1024 / 1024).toFixed(2);
    addLog(`[Memory] Heap: ${heapMB} MB`);
  },
  5 * 60 * 1000,
);

// ============================================================
// START ALL BOTS WITH STAGGERED DELAYS
// ============================================================
initBotInstances();

addLog("=".repeat(50));
addLog("  Minecraft AFK Bot Farm v3.0 - Multi-Instance Edition");
addLog("=".repeat(50));
const host = config.server.host || config.server.ip;
const port = config.server.port || 25565;
addLog(`Server: ${host}:${port}`);
addLog(`Accounts: ${bots.length}`);
addLog(`Auto-Reconnect: ${config.utils["auto-reconnect"] ? "Enabled" : "Disabled"}`);
addLog("=".repeat(50));

// Stagger bot starts to avoid connection throttling
bots.forEach((inst, index) => {
  const delay = index * 10000 + Math.floor(Math.random() * 5000); // 10-15s between each
  setTimeout(() => {
    if (inst.running) {
      createBotInstance(inst);
    }
  }, delay);
});