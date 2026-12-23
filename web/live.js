import { PreviewReceiver } from "/receiver.mjs";

import { bindInput } from "/input.js";
const el = (id) => document.getElementById(id);
let state, focus;
const cards = new Map();
const overview = el("overview");
const viewport = el("viewport");
const grid = el("grid");
const monitorView = el("focus");
let zoom = 1;
viewport.addEventListener(
  "wheel",
  (event) => {
    if (!event.ctrlKey || focus || !event.deltaY) return;
    event.preventDefault();
    const delta =
      event.deltaY *
      (event.deltaMode === 1
        ? 16
        : event.deltaMode === 2
          ? viewport.clientHeight
          : 1);
    const next = Math.min(
      4,
      Math.max(
        0.5,
        zoom * Math.exp(-Math.max(-120, Math.min(120, delta)) * 0.001),
      ),
    );
    if (next === zoom) return;
    const card = event.target.closest(".seat");
    const before = card?.getBoundingClientRect();
    zoom = next;
    grid.style.setProperty("--scale", zoom);
    if (before) {
      // Keep the card at the same vertical position under the pointer after reflow.
      const position = (event.clientY - before.top) / before.height;
      const after = card.getBoundingClientRect();
      viewport.scrollTop += after.top + position * after.height - event.clientY;
    }
  },
  { passive: false },
);
document.addEventListener("keydown", (event) => {
  if (!focus && event.ctrlKey && event.key === "0") {
    event.preventDefault();
    zoom = 1;
    grid.style.removeProperty("--scale");
    viewport.scrollTop = 0;
  }
});
const socket = (control = false) =>
  new WebSocket(
    "/stream",
    control ? "classctl.input.v1" : "classctl.preview.v1",
  );
function clearGrid() {
  for (const card of cards.values()) card.stop();
  cards.clear();
  grid.replaceChildren();
}
function closeConnection(connection) {
  clearTimeout(connection.deadline);
  connection.waiting.remove();
  connection.status.remove();
  connection.cleanup?.();
  connection.ws.close();
  connection.peer.close();
  connection.video.remove();
}
function closeFocus() {
  if (!focus) return;
  const current = focus;
  focus = null;
  setDrawer(false);
  const fullscreenExit =
    document.fullscreenElement === monitorView
      ? document.exitFullscreen().catch(() => {})
      : Promise.resolve();
  if (current.connection) closeConnection(current.connection);
  monitorView.hidden = true;
  overview.inert = false;
  return { ...current, fullscreenExit };
}
function back() {
  const view = closeFocus();
  if (!view) return;
  if (state) renderGrid();
  viewport.scrollTop = view.scrollTop;
  view.fullscreenExit.then(() => {
    if (!focus && view.trigger.isConnected) view.trigger.focus({ preventScroll: true });
  });
}
el("back").onclick = back;
function setDrawer(open) {
  el("tools").classList.toggle("open", open);
  el("handle").setAttribute("aria-expanded", String(open));
  el("handle").textContent = open ? "‹" : "›";
  el("drawer").inert = !open;
}
el("tools").onpointerenter = (e) => {
  if (e.pointerType === "mouse") setDrawer(true);
};
el("tools").onpointerleave = (e) => {
  if (
    e.pointerType === "mouse" &&
    !el("drawer").querySelector(":focus-visible")
  )
    setDrawer(false);
};
el("handle").onclick = (e) =>
  setDrawer(
    e.pointerType === "mouse" || !el("tools").classList.contains("open"),
  );
el("tools").onfocusout = (e) => {
  if (!el("tools").contains(e.relatedTarget) && !el("tools").matches(":hover"))
    setDrawer(false);
};
document.addEventListener("fullscreenchange", () => {
  if (!focus) return;
  if (document.fullscreenElement === monitorView) focus.fullscreen = true;
  else if (focus.fullscreen) back();
});
document.addEventListener(
  "keydown",
  (e) => {
    if (focus && e.key === "Escape") {
      e.preventDefault();
      e.stopImmediatePropagation();
      back();
    }
  },
  true,
);
function signature(seat) {
  const node = state.nodes[seat.nodeId];
  return JSON.stringify([
    seat,
    node?.session,
    node?.availability,
    state.controlNodes?.includes(seat.nodeId),
    state.wheelNodes?.includes(seat.nodeId),
  ]);
}
function openView(seat, target, trigger, requestedMode = "control") {
  const mode = state.controlNodes?.includes(seat.nodeId) ? requestedMode : "view";
  const view = {
    seat, trigger, mode, signature: signature(seat),
    scrollTop: viewport.scrollTop,
  };
  closePowerMenu();
  showChoices(false);
  if (!sidebarPinned) showSidebar(false);
  focus = view;
  overview.inert = true;
  monitorView.hidden = false;
  // The browser requires user activation here, before any network await.
  monitorView
    .requestFullscreen?.()
    .then(() => {
      view.fullscreen = true;
    })
    .catch(() => {});
  el("notice").textContent = "";
  connectMonitor(view, target);
  el("handle").focus({ preventScroll: true });
}
// Snapshot before close destroys the ICE state. Never log raw SDP or addresses.
async function videoReport(peer, request, reason) {
  const count = (description) => description?.sdp.match(/^a=candidate:/gm)?.length ?? 0;
  const report = {
    node: request.nodeId, monitor: request.target.monitorId ?? "desktop", mode: request.mode, reason,
    offer: !!peer.localDescription, answer: !!peer.remoteDescription,
    local: count(peer.localDescription), remote: count(peer.remoteDescription),
    ice: peer.iceConnectionState, connection: peer.connectionState,
  };
  try {
    const stats = [...(await peer.getStats()).values()];
    const video = stats.find(s => s.type === "inbound-rtp" && s.kind === "video");
    report.packets = video?.packetsReceived ?? 0;
    report.frames = video?.framesDecoded ?? 0;
    report.dtls = stats.find(s => s.type === "transport")?.dtlsState;
  } catch {
    // A browser can discard its counters during shutdown.
  }
  console.warn("classctl WebRTC", JSON.stringify(report));
  const stage = !report.offer ? "Нет предложения браузера"
    : !report.answer ? "Нет ответа агента"
    : !report.local ? "Нет кандидатов браузера"
    : !report.remote ? "Нет кандидатов агента"
    : "ICE " + report.ice;
  return `${stage} · ICE-кандидаты ${report.local}/${report.remote} · RTP ${report.packets ?? "?"} · кадров ${report.frames ?? "?"}`;
}
function connectMonitor(view, target) {
  const { seat, mode } = view;
  const binding = state.nodes[seat.nodeId];
  const control = mode === "control";
  const ws = socket(control);
  const peer = new RTCPeerConnection({ iceServers: state.iceServers });
  const video = document.createElement("video");
  const waiting = document.createElement("canvas");
  const status = document.createElement("span");
  status.className = "video-status";
  status.setAttribute("role", "status");
  status.textContent = "Подключение к видео…";
  const active = { ws, peer, video, target, waiting, status };
  const isCurrent = () => focus === view && view.connection === active;
  view.connection = active;
  el("swap").hidden = target.scope === "desktop" || binding.session.monitors.length < 2;
  el("swap").removeAttribute("aria-disabled");
  el("target").textContent = seat.nodeId + " · " + (target.monitorId ?? "Все мониторы");
  el("mode").textContent = "Подключение…";
  const request = {
    version: 1,
    kind: "access",
    nodeId: binding.nodeId,
    sessionId: binding.session.sessionId,
    layoutRevision: binding.session.layoutRevision,
    mode,
    target,
  };
  video.autoplay = true;
  video.muted = true;
  video.playsInline = true;
  video.onplaying = () => {
    if (!isCurrent() || active.playing || active.fallback) return;
    active.playing = true;
    clearTimeout(active.deadline);
    waiting.remove();
    status.remove();

    if (control) {
      active.cleanup = bindInput(
        video, ws, state.wheelNodes?.includes(seat.nodeId),
      );
      el("mode").textContent = "Управление включено";
    } else el("mode").textContent = "Режим просмотра";
  };
  monitorView.append(video, waiting, status);
  const previews = cards.get(seat.seatId).previews;
  const outputs = binding.session.monitors.filter(m =>
    target.scope === "desktop" || m.monitorId === target.monitorId);
  const left = Math.min(...outputs.map(m => m.x));
  const top = Math.min(...outputs.map(m => m.y));
  const width = Math.max(...outputs.map(m => m.x + m.width)) - left;
  const height = Math.max(...outputs.map(m => m.y + m.height)) - top;
  const ready = () => outputs.every(m => previews.get(m.monitorId)());
  active.refresh = () => {
    if (!ready()) {
      waiting.width = 1;
      if (active.fallback) back();
      return;
    }
    if (outputs.length === 1) {
      const image = previews.get(target.monitorId)();
      waiting.width = image.width;
      waiting.height = image.height;
      waiting.getContext("2d").drawImage(image, 0, 0);
      return;
    }
    const scale = Math.min(1, 1920 / width, 1080 / height);
    waiting.width = Math.ceil(width * scale);
    waiting.height = Math.ceil(height * scale);
    const context = waiting.getContext("2d");
    context.scale(scale, scale);
    for (const m of outputs)
      context.drawImage(previews.get(m.monitorId)(), m.x - left, m.y - top, m.width, m.height);
  };
  active.refresh();
  const stop = (event) => {
    if (!isCurrent() || active.fallback) return;
    if (!active.playing) videoReport(peer, request, event?.type ?? event?.name ?? "closed");
    back();
    el("notice").textContent = "Соединение с монитором завершено";
  };
  const fallback = (reason) => {
    if (!isCurrent() || active.fallback) return;
    if (active.playing || !ready()) {
      stop({ type: reason });
      el("notice").textContent = "Нет видео WebRTC. Подробности в консоли браузера.";
      return;
    }
    // Release the exclusive channel. Only the grid subscription remains.
    const report = videoReport(peer, request, reason);
    active.fallback = true;
    clearTimeout(active.deadline);
    view.mode = "view";
    ws.onclose = ws.onerror = null;
    ws.close();
    peer.close();
    status.textContent = control
      ? "Нет видео WebRTC · Только превью, управление отключено"
      : "Нет видео WebRTC · Превью до 2 кадров/с";
    el("mode").textContent = status.textContent;
    report.then(summary => {
      if (isCurrent()) status.textContent += "\n" + summary;
    });
  };
  active.deadline = setTimeout(() => fallback("timeout"), control ? 4000 : 10000);
  peer.onconnectionstatechange = () => {
    if (peer.connectionState === "failed") fallback("failed");
  };
  ws.onclose = stop;
  ws.onerror = stop;
  peer.ontrack = (e) => {
    video.srcObject = new MediaStream([e.track]);
  };
  peer.addTransceiver("video", { direction: "recvonly" });
  ws.onmessage = async (e) => {
    try {
      await peer.setRemoteDescription(JSON.parse(e.data));
    } catch (error) {
      stop(error);
    }
  };
  ws.onopen = async () => {
    try {
      await peer.setLocalDescription(await peer.createOffer());
      if (peer.iceGatheringState !== "complete")
        await new Promise((resolve) => {
          peer.onicegatheringstatechange = () => {
            if (peer.iceGatheringState === "complete") resolve();
          };
        });
      if (isCurrent() && !active.fallback)
        ws.send(JSON.stringify({ request, offer: peer.localDescription }));
    } catch (error) {
      stop(error);
    }
  };
}
async function switchMonitor(step) {
  const view = focus;
  const current = view?.connection;
  if (!current || current.target.scope === "desktop") return;
  const monitors = state.nodes[view.seat.nodeId].session.monitors;
  if (monitors.length < 2) return;
  const index = monitors.findIndex((monitor) => monitor.monitorId === current.target.monitorId);
  const next = monitors[(index + step + monitors.length) % monitors.length];
  view.connection = null;
  el("swap").setAttribute("aria-disabled", "true");
  el("mode").textContent = "Подключение…";
  // The coordinator acknowledges closure after releasing exclusive control.
  const closed = new Promise((resolve) => {
    if (current.ws.readyState === WebSocket.CLOSED) resolve();
    else current.ws.addEventListener("close", resolve, { once: true });
  });
  closeConnection(current);
  await closed;
  if (focus === view) connectMonitor(view, { scope: "monitor", monitorId: next.monitorId });
}
el("swap").onclick = () => switchMonitor(1);
monitorView.addEventListener("contextmenu", (event) => {
  if (focus?.mode !== "view" || event.button !== 2) return;
  event.preventDefault();
  back();
});
monitorView.addEventListener(
  "wheel",
  (event) => {
    if (focus?.mode !== "view" || !event.deltaY) return;
    event.preventDefault();
    switchMonitor(Math.sign(event.deltaY));
  },
  { passive: false },
);
function preview(seat, binding, m, name, identity, outputs, previews, onDisconnect) {
  const request = {
    version: 1,
    kind: "preview.subscribe",
    subscriptionId: crypto.randomUUID(),
    nodeId: binding.nodeId,
    sessionId: binding.session.sessionId,
    layoutRevision: binding.session.layoutRevision,
    monitorId: m.monitorId,
  };
  const panel = document.createElement("button"),
    canvas = document.createElement("canvas");
  canvas.width = 1;
  canvas.height = 1;
  previews.set(m.monitorId, () => !previewIssue && canvas.width > 1 ? canvas : null);
  function refreshFocus() {
    const active = focus?.connection;
    if (focus?.seat === seat && active && !active.playing &&
        (active.target.scope === "desktop" || active.target.monitorId === m.monitorId))
      active.refresh();
  }
  let previewIssue;
  function setPreviewIssue(text = "") {
    if (text === previewIssue) return;
    previewIssue = text;
    refreshFocus();
    const suffix = text ? " · " + text : "";
    panel.setAttribute("aria-description", identity + suffix);
    panel.title = identity + " · " + name + suffix;
  }
  setPreviewIssue("ожидание");
  panel.append(canvas);
  panel.className = "monitor";
  panel.type = "button";
  panel.setAttribute("aria-label", seat.nodeId + " · " + name);
  const monitor = { scope: "monitor", monitorId: m.monitorId };
  panel.onclick = (event) => {
    const all = event.shiftKey && binding.session.monitors.length > 1;
    openView(seat, all ? { scope: "desktop" } : monitor, panel);
  };
  panel.addEventListener("mousedown", (event) => {
    if (event.button === 1) event.preventDefault();
  });
  panel.addEventListener("auxclick", (event) => {
    if (event.button !== 1) return;
    event.preventDefault();
    openView(seat, monitor, panel, "view");
  });
  outputs.append(panel);
  let verified = 0,
    cancelled = false;
  const ws = socket();
  ws.binaryType = "arraybuffer";
  const receiver = new PreviewReceiver({
    paint: (image) => {
      canvas.width = image.width;
      canvas.height = image.height;
      canvas.getContext("2d").drawImage(image, 0, 0);
      verified = performance.now();
      if (previewIssue) setPreviewIssue();
      else refreshFocus();
    },
    clear: () => {
      canvas.width = 1;
      canvas.height = 1;
      verified = 0;
    },
    ack: (ack) => ws.send(JSON.stringify(ack)),
  });
  receiver.subscribe(request, binding);
  ws.onopen = () => ws.send(JSON.stringify({ request }));
  ws.onmessage = async ({ data }) => {
    try {
      if (typeof data === "string") {
        const msg = JSON.parse(data);
        if (receiver.accept(msg) && msg.kind === "preview.verified") {
          verified = performance.now();
          setPreviewIssue();
        }
      } else {
        const n = new DataView(data).getUint32(0);
        if (!n || n > 4096 || data.byteLength <= 4 + n) throw Error();
        const h = JSON.parse(new TextDecoder().decode(data.slice(4, 4 + n)));
        await receiver.frame(h, data.slice(4 + n), (bytes) =>
          createImageBitmap(new Blob([bytes], { type: "image/jpeg" })),
        );
      }
    } catch {
      ws.close();
    }
  };
  const timer = setInterval(() => {
    if (verified && performance.now() - verified > 2000) setPreviewIssue("кадр устарел");
  }, 500);
  ws.onclose = () => {
    receiver.reset();
    clearInterval(timer);
    setPreviewIssue("нет связи");
    if (!cancelled) onDisconnect();
  };
  return () => {
    cancelled = true;
    receiver.reset();
    clearInterval(timer);
    ws.close();
  };
}
let hidden = new Set(), choiceSignature, storageKey;
const choiceUsers = new Map();
const sidebar = el("sidebar");
const sidebarHandle = el("sidebar-handle");
const sidebarPanel = el("sidebar-panel");
const sidebarPin = el("sidebar-pin");
const railComputers = el("rail-computers");
const sidebarPinKey = "classctl.sidebarPinned";
let sidebarPinned = false;

function showSidebar(open) {
  sidebar.classList.toggle("open", open);
  sidebarPanel.inert = !open;
  sidebarHandle.setAttribute("aria-expanded", String(open));
  sidebarHandle.textContent = open ? "‹" : "›";
}
function pinSidebar(pinned) {
  sidebarPinned = pinned;
  sidebar.classList.toggle("pinned", pinned);
  el("overview").toggleAttribute("data-sidebar-pinned", pinned);
  sidebarPin.setAttribute("aria-pressed", String(pinned));
  sidebarHandle.hidden = pinned;
  showSidebar(true);
}
try {
  if (localStorage.getItem(sidebarPinKey) === "true") pinSidebar(true);
} catch {}
sidebarPin.onclick = () => {
  pinSidebar(!sidebarPinned);
  try { localStorage.setItem(sidebarPinKey, String(sidebarPinned)); } catch {}
};
sidebarHandle.onclick = () => showSidebar(sidebarPanel.inert);
sidebar.onpointerenter = (event) => {
  if (event.pointerType === "mouse" && !sidebarPinned) showSidebar(true);
};
sidebar.onpointerleave = (event) => {
  if (
    event.pointerType === "mouse" &&
    !sidebarPinned &&
    !sidebarPanel.querySelector(":focus-visible")
  ) showSidebar(false);
};
sidebar.onfocusout = (event) => {
  if (!sidebarPinned && !sidebar.matches(":hover") && !sidebar.contains(event.relatedTarget))
    showSidebar(false);
};
document.addEventListener("pointerdown", (event) => {
  if (!sidebarPinned && !sidebar.contains(event.target)) showSidebar(false);
});

const powerPanel = el("power");
const railPower = el("rail-power");
const powerMenu = el("power-menu");
const powerStatus = el("power-status");
const powerButtons = overview.querySelectorAll("#power button, #rail-power button");
const menuButtons = [...powerMenu.querySelectorAll("button")];
const selectedNodes = new Set();
const powerMessages = {
  "handed-off": "Команда передана системе",
  offline: "Компьютер вне сети",
  unsupported: "Действие недоступно на этом компьютере",
  "session-active": "Есть графическая сессия",
  busy: "Предыдущая команда ещё действует",
  expired: "Срок команды истёк",
  "invalid-clock": "Проверьте время на компьютере",
  "system-error": "Система отклонила команду",
  unconfirmed: "Выполнение команды не подтверждено",
};
let powerPending = false, powerStatusTimer, menuTargets = [], menuTrigger;

function powerTargets(button) {
  const nodes = state?.powerNodes ?? [];
  if (!button.hasAttribute("data-require-no-session")) return nodes;
  return nodes.filter((id) => {
    const node = state.nodes[id];
    return node?.availability === "online" && node.session === null;
  });
}

function renderPower() {
  const nodes = state?.powerNodes;
  const available = Array.isArray(nodes);
  powerPanel.hidden = !available;
  railPower.hidden = !available;
  if (!available) {
    selectedNodes.clear();
    closePowerMenu();
  }
  for (const button of powerButtons) button.disabled = powerPending || !powerTargets(button).length;
  const menuDisabled = powerPending || !menuTargets.some((id) => nodes?.includes(id));
  for (const button of menuButtons) button.disabled = menuDisabled;
}

function formatPowerResult(outcomes) {
  if (outcomes.length === 1) {
    const { nodeId, reason } = outcomes[0];
    return `${nodeId} · ${powerMessages[reason] || "Действие отклонено"}`;
  }
  const failures = new Map();
  let succeeded = 0;
  for (const { state, reason } of outcomes) {
    if (state === "succeeded") succeeded++;
    else failures.set(reason, (failures.get(reason) || 0) + 1);
  }
  return [
    `Команда передана системе: ${succeeded} из ${outcomes.length}`,
    ...Array.from(failures, ([reason, count]) => `${powerMessages[reason] || "Действие отклонено"}: ${count}`),
  ].join(" · ");
}

async function sendPower(button, nodeIds, scope) {
  if (powerPending || !nodeIds.some((id) => state?.powerNodes?.includes(id))) return;
  const label = button.getAttribute("aria-label") ?? button.textContent.trim();
  if (!window.confirm(`${label} ${scope}? Несохранённые данные могут быть потеряны.`)) return;
  const command = { actionId: button.dataset.action, nodeIds };
  if (button.hasAttribute("data-require-no-session")) command.requireNoSession = true;
  clearTimeout(powerStatusTimer);
  powerPending = true;
  powerStatus.textContent = "Отправка команды…";
  renderPower();
  try {
    const response = await fetch("/power", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(command),
    });
    if (response.status === 403) {
      powerStatus.textContent = "Недостаточно прав";
      return;
    }
    if (!response.ok) throw Error();
    const { outcomes } = await response.json();
    powerStatus.textContent = formatPowerResult(outcomes);
  } catch {
    powerStatus.textContent = "Выполнение команды не подтверждено";
  } finally {
    powerPending = false;
    powerStatusTimer = setTimeout(() => {
      powerStatus.textContent = "";
    }, 5000);
    renderPower();
  }
}

for (const button of powerButtons) button.onclick = () => {
  const nodeIds = powerTargets(button);
  const count = `(${nodeIds.length} доступно)`;
  const scope = button.hasAttribute("data-require-no-session") ? count : `компьютеры аудитории ${count}`;
  sendPower(button, nodeIds, scope);
};

function reflectSelection(card) {
  const id = card.dataset.nodeId;
  const selected = selectedNodes.has(id);
  card.toggleAttribute("data-selected", selected);
  card.setAttribute("aria-label", selected ? `${id}, выбран` : id);
}

function toggleSelection(card) {
  const id = card.dataset.nodeId;
  if (selectedNodes.has(id)) selectedNodes.delete(id);
  else selectedNodes.add(id);
  reflectSelection(card);
}

function openPowerMenu(card, x, y) {
  const id = card.dataset.nodeId;
  menuTargets = selectedNodes.has(id) ? [...selectedNodes] : [id];
  menuTrigger = card.contains(document.activeElement) ? document.activeElement : card;
  el("power-menu-label").textContent = menuTargets.length === 1 ? id : `Выбрано ${menuTargets.length} ПК`;
  powerMenu.hidden = false;
  renderPower();
  powerMenu.style.left = `${Math.max(0, Math.min(x, innerWidth - powerMenu.offsetWidth))}px`;
  powerMenu.style.top = `${Math.max(0, Math.min(y, innerHeight - powerMenu.offsetHeight))}px`;
  (menuButtons[0].disabled ? powerMenu : menuButtons[0]).focus({ preventScroll: true });
}

function closePowerMenu(restoreFocus = false) {
  if (powerMenu.hidden) return;
  powerMenu.hidden = true;
  if (restoreFocus) menuTrigger?.focus({ preventScroll: true });
  menuTargets = [];
  menuTrigger = null;
}

for (const button of menuButtons) button.onclick = () => {
  const targets = menuTargets;
  closePowerMenu(true);
  sendPower(button, targets, targets.join(", "));
};

grid.addEventListener("click", (event) => {
  const card = event.target.closest(".seat[data-node-id]");
  if (!card || !event.ctrlKey || powerPanel.hidden) return;
  event.preventDefault();
  event.stopPropagation();
  toggleSelection(card);
  card.focus({ preventScroll: true });
}, true);
grid.addEventListener("contextmenu", (event) => {
  const card = event.target.closest(".seat[data-node-id]");
  if (!card || powerPanel.hidden) return;
  event.preventDefault();
  openPowerMenu(card, event.clientX, event.clientY);
});
grid.addEventListener("keydown", (event) => {
  const card = event.target.closest(".seat[data-node-id]");
  if (!card || powerPanel.hidden) return;
  if (event.ctrlKey && event.code === "Space") {
    event.preventDefault();
    if (!event.repeat) toggleSelection(card);
  } else if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
    event.preventDefault();
    const { left, top } = card.getBoundingClientRect();
    openPowerMenu(card, left, top);
  }
});
powerMenu.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    event.stopPropagation();
    closePowerMenu(true);
  } else if (["ArrowDown", "ArrowUp"].includes(event.key) && !menuButtons[0].disabled) {
    event.preventDefault();
    menuButtons[document.activeElement === menuButtons[0] ? 1 : 0].focus();
  }
});
document.addEventListener("pointerdown", (event) => {
  if (!powerMenu.contains(event.target)) closePowerMenu();
});
document.addEventListener("focusin", (event) => {
  if (!powerMenu.contains(event.target)) closePowerMenu();
});
viewport.addEventListener("scroll", () => closePowerMenu());
window.addEventListener("resize", () => closePowerMenu());

function showChoices(open) {
  el("choices-panel").hidden = !open;
  el("tab").setAttribute("aria-expanded", String(open));
  railComputers.setAttribute("aria-expanded", String(open));
}
el("tab").onclick = () => showChoices(el("choices-panel").hidden);
railComputers.onclick = () => {
  showSidebar(true);
  showChoices(true);
  el("tab").focus({ preventScroll: true });
};
const sessionFilter = el("active-sessions-only");
const sessionFilterKey = "classctl.activeSessionsOnly.";
sessionFilter.onchange = () => {
  try {
    localStorage.setItem(sessionFilterKey + state.room.roomId, String(sessionFilter.checked));
  } catch {}
  renderGrid();
};
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || focus || sidebarPanel.inert) return;
  if (!el("choices-panel").hidden) {
    showChoices(false);
    el("tab").focus();
  } else if (!sidebarPinned) {
    if (sidebarPanel.contains(document.activeElement)) sidebarHandle.focus();
    showSidebar(false);
  }
});

function renderGrid() {
  const { roomId } = state.room;
  const key = "classctl.hiddenNodes." + roomId;
  if (key !== storageKey) {
    storageKey = key;
    selectedNodes.clear();
    hidden = new Set();
    sessionFilter.checked = true;
    try {
      sessionFilter.checked = localStorage.getItem(sessionFilterKey + roomId) !== "false";
      const saved = JSON.parse(localStorage.getItem(key));
      if (Array.isArray(saved)) hidden = new Set(saved);
    } catch {}
  }
  const ordered = [...state.room.seats].sort(
    (a, b) => a.row - b.row || a.column - b.column,
  );
  const computers = ordered.filter((seat) => seat.nodeId);
  const matching = sessionFilter.checked
    ? computers.filter(({ nodeId }) => {
        const node = state.nodes[nodeId];
        return node?.availability === "online" && node.session;
      })
    : ordered;
  const seats = matching.filter((seat) => !hidden.has(seat.nodeId));
  const visible = seats.filter((seat) => seat.nodeId);
  const visibleIds = new Set(visible.map((seat) => seat.nodeId));
  for (const id of selectedNodes) if (!visibleIds.has(id)) selectedNodes.delete(id);
  if (menuTargets.some((id) => !visibleIds.has(id))) closePowerMenu();
  updateChoices(computers, visible);
  el("tab").hidden = !computers.length;
  railComputers.hidden = !computers.length;
  if (!computers.length) showChoices(false);
  const notice = el("notice");
  const hiddenMessage = "Все компьютеры скрыты. Выберите нужные в панели «Компьютеры».";
  const noSessions = "Нет компьютеров с графической сессией.";
  if (computers.length && !visible.length) {
    const message = sessionFilter.checked && !matching.length ? noSessions : hiddenMessage;
    if (notice.textContent !== message) notice.textContent = message;
  } else if ([hiddenMessage, noSessions].includes(notice.textContent)) {
    notice.textContent = "";
  }
  grid.style.setProperty("--columns", Math.max(1, Math.ceil(Math.sqrt(seats.length))));
  grid.toggleAttribute("data-one-seat", seats.length === 1);
  const ids = new Set(seats.map((s) => s.seatId));
  for (const [id, entry] of cards)
    if (!ids.has(id)) {
      entry.stop();
      cards.delete(id);
    }
  let previous = null;
  for (const seat of seats) {
    const displayName = state.labels?.[seat.nodeId]?.displayName;
    const sig = JSON.stringify([signature(seat), displayName]);
    let entry = cards.get(seat.seatId);
    if (entry?.signature !== sig) {
      entry?.stop();
      entry = createCard(seat, state.nodes[seat.nodeId], displayName, sig);
      cards.set(seat.seatId, entry);
    }
    if (seat.nodeId) {
      if (powerPanel.hidden) entry.card.removeAttribute("tabindex");
      else entry.card.tabIndex = 0;
      reflectSelection(entry.card);
    }
    const next = previous ? previous.nextElementSibling : grid.firstElementChild;
    if (entry.card !== next) grid.insertBefore(entry.card, next);
    previous = entry.card;
  }
}
function createCard(seat, binding, displayName, sig) {
  const card = document.createElement("article"),
    outputs = document.createElement("div");
  const identity = [seat.nodeId, displayName]
    .filter(Boolean)
    .join(" · ");
  card.className = "seat";
  if (seat.nodeId) {
    card.dataset.nodeId = seat.nodeId;
    const caption = document.createElement("h2");
    const computer = document.createElement("span");
    caption.className = "caption";
    caption.title = identity;
    computer.className = "caption-node";
    computer.textContent = seat.nodeId;
    caption.append(computer);
    if (displayName) {
      const student = document.createElement("span");
      student.textContent = " · " + displayName;
      caption.append(student);
    }
    card.append(caption);
  }
  outputs.className = "outputs";
  card.append(outputs);
  const stops = [];
  const entry = {
    card,
    signature: sig,
    previews: new Map(),
    stop() {
      stops.forEach((fn) => fn());
      card.remove();
    },
  };
  const monitors = binding?.session?.monitors ?? [];
  card.style.setProperty("--outputs", monitors.length || 1);
  for (const [index, monitor] of monitors.entries()) {
    stops.push(
      preview(seat, binding, monitor, "Экран " + (index + 1), identity, outputs, entry.previews, () => {
        entry.signature = null;
      }),
    );
  }
  if (!monitors.length) {
    const p = document.createElement("p");
    p.className = "empty";
    p.textContent = !seat.nodeId
      ? "Место свободно"
      : binding?.availability === "online"
        ? "Нет графической сессии"
        : "ПК вне сети";
    outputs.append(p);
  }
  return entry;
}
function updateChoices(seats, visible) {
  const next = JSON.stringify([storageKey, seats]);
  if (next !== choiceSignature) {
    el("choices").replaceChildren();
    choiceUsers.clear();
    for (const seat of seats) {
      const label = document.createElement("label");
      const check = document.createElement("input");
      check.type = "checkbox";
      check.checked = !hidden.has(seat.nodeId);
      check.onchange = () => {
        if (check.checked) hidden.delete(seat.nodeId);
        else hidden.add(seat.nodeId);
        try { localStorage.setItem(storageKey, JSON.stringify([...hidden])); } catch {}
        renderGrid();
      };
      const computer = document.createElement("span");
      computer.className = "choice-node";
      computer.textContent = seat.nodeId;
      computer.title = seat.nodeId;
      const user = document.createElement("span");
      user.className = "choice-user";
      label.append(check, computer, user);
      el("choices").append(label);
      choiceUsers.set(seat.nodeId, user);
    }
    choiceSignature = next;
  }
  for (const [nodeId, user] of choiceUsers) {
    const name = state.labels?.[nodeId]?.displayName ?? "";
    if (user.textContent === name) continue;
    user.textContent = name;
    user.title = name;
  }
  el("count").textContent = "Показано " + visible.length + " из " + seats.length;
}
function showRoomName(name) {
  el("room-name").textContent = name;
  const railName = el("rail-room-name");
  railName.textContent = name;
  railName.title = name;
}
async function poll() {
  try {
    const response = await fetch("/state", { cache: "no-store" });
    if (!response.ok) throw Error();
    const initial = !state;
    state = await response.json();
    renderPower();
    document.title = state.room.roomId + " · classctl";
    showRoomName(state.room.roomId);
    if (initial) el("notice").textContent = "";
    if (focus) {
      const seat = state.room.seats.find((s) => s.seatId === focus.seat.seatId);
      if (!seat || signature(seat) !== focus.signature) back();
    } else renderGrid();
  } catch {
    state = null;
    renderPower();
    showChoices(false);
    el("tab").hidden = true;
    railComputers.hidden = true;
    closeFocus();
    clearGrid();
    showRoomName("");
    el("notice").textContent = "Аудитория недоступна";
  }
  setTimeout(poll, 600);
}
poll();
