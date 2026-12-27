(() => {
  "use strict";

  const root = document.documentElement;
  const backdropCanvas = document.getElementById("backdrop-canvas");
  const feedEl = document.getElementById("chat-feed");
  const emptyEl = document.getElementById("chat-empty");
  const contextIconsEl = document.getElementById("context-icons");
  const emptyTitleEl = document.getElementById("empty-title");
  const composerEl = document.getElementById("composer");
  const inputEl = document.getElementById("chat-input");
  const attachmentsEl = document.getElementById("attachments");
  const fileInputEl = document.getElementById("chat-file-input");
  const attachBtn = document.getElementById("attach-btn");
  const visionBtn = document.getElementById("vision-btn");
  const sendBtn = document.getElementById("send-btn");
  const sandboxBtn = document.getElementById("sandbox-btn");
  const sandboxLabel = document.getElementById("sandbox-label");
  const newChatBtn = document.getElementById("new-chat-btn");
  const contextPickerEl = document.getElementById("context-picker");
  const cpSearchEl = document.getElementById("cp-search");
  const cpListEl = document.getElementById("cp-list");

  const composerSweep = document.getElementById("composer-sweep");
  const sweepBloomRect = document.getElementById("sweep-bloom-rect");
  const sweepRimRect = document.getElementById("sweep-rim-rect");
  const sweepRimL = document.getElementById("sweep-rim-l");
  const sweepRimR = document.getElementById("sweep-rim-r");
  const sweepBloomL = document.getElementById("sweep-bloom-l");
  const sweepBloomR = document.getElementById("sweep-bloom-r");

  const SVG_NS = "http://www.w3.org/2000/svg";
  const SWEEP_DURATION_MS = 560;

  let sweepEnabled = true;
  let sweepPlayed = false;
  let sweepRaf = 0;
  let sweepGeom = null;
  let visionEnabled = false;
  let attachedImages = []; // [{ id, name, mimeType, base64, objectUrl }]
  let attachedTabs = new Map(); // tabKey -> { key, title, url, host, icon }
  let autoAttachedSiblingKey = null;
  let dismissedSiblingKeys = new Set();
  let pickerShowAllTabs = false;
  let pickerShowAllDomains = false;
  let chatContext = {
    siblingTitle: "",
    siblingUrl: "",
    siblingTab: null,
    workspaceIcons: [],
    groups: [],
    tabs: [],
    domains: [],
  };
  let agyStatus = { sandboxDir: "", sandboxName: "zia-chat-sandbox", agyFound: true, connected: false };
  let messages = [];
  let reqSeq = 0;
  let activeTurn = null; // { requestId, promptText, tabKeys, images, bodyEl, noteEl, actionsEl, authRowEl, responseText, hasChunk }
  const turnsById = new Map();

  function svgIcon(paths, size = 14) {
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("width", String(size));
    svg.setAttribute("height", String(size));
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "1.8");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("aria-hidden", "true");
    for (const d of paths) {
      const p = document.createElementNS(SVG_NS, "path");
      p.setAttribute("d", d);
      svg.append(p);
    }
    return svg;
  }

  /* ---------- Composer border sweep (reused from newtab.js) ---------- */
  function sampleHalfPerimeter(w, h, r, side, t) {
    const halfW = w / 2;
    const flatH = Math.max(0, halfW - r);
    const flatV = Math.max(0, h - 2 * r);
    const arc = (Math.PI / 2) * r;
    const total = flatH + arc + flatV + arc + flatH;
    let d = Math.max(0, Math.min(1, t)) * total;
    const s = side < 0 ? -1 : 1;

    if (d <= flatH) {
      return { x: halfW + s * d, y: h, angle: side < 0 ? 180 : 0 };
    }
    d -= flatH;
    if (d <= arc) {
      const a = r > 0 ? d / r : 0;
      return {
        x: halfW + s * (flatH + r * Math.sin(a)),
        y: h - r + r * Math.cos(a),
        angle: side < 0 ? 180 + (a * 180) / Math.PI : (-a * 180) / Math.PI,
      };
    }
    d -= arc;
    if (d <= flatV) {
      return { x: side < 0 ? 0 : w, y: h - r - d, angle: -90 };
    }
    d -= flatV;
    if (d <= arc) {
      const a = r > 0 ? d / r : 0;
      return {
        x: halfW + s * (flatH + r * Math.cos(a)),
        y: r - r * Math.sin(a),
        angle: side < 0 ? 270 + (a * 180) / Math.PI : -90 - (a * 180) / Math.PI,
      };
    }
    d -= arc;
    return { x: halfW + s * Math.max(0, flatH - d), y: 0, angle: side < 0 ? 0 : 180 };
  }

  function setSpot(el, x, y, angleDeg) {
    if (el) {
      el.setAttribute("transform", `translate(${x.toFixed(2)} ${y.toFixed(2)}) rotate(${angleDeg.toFixed(2)})`);
    }
  }

  function stopComposerSweep() {
    if (sweepRaf) {
      cancelAnimationFrame(sweepRaf);
      sweepRaf = 0;
    }
    if (composerSweep) {
      composerSweep.classList.remove("sweeping");
      composerSweep.style.opacity = "0";
    }
  }

  function syncSweepGeom() {
    if (!composerEl || !composerSweep || !sweepBloomRect || !sweepRimRect) {
      return null;
    }
    const w = Math.round(composerEl.offsetWidth);
    const h = Math.round(composerEl.offsetHeight);
    if (w < 40 || h < 40) {
      return null;
    }
    if (sweepGeom && sweepGeom.w === w && sweepGeom.h === h) {
      return sweepGeom;
    }
    const r = Math.min(19.5, (h - 1) / 2, (w - 1) / 2);
    composerSweep.setAttribute("viewBox", `0 0 ${w} ${h}`);
    for (const maskId of ["chat-sweep-rim-mask", "chat-sweep-bloom-mask"]) {
      const mask = document.getElementById(maskId);
      if (mask) {
        mask.setAttribute("x", "-40");
        mask.setAttribute("y", "-40");
        mask.setAttribute("width", String(w + 80));
        mask.setAttribute("height", String(h + 80));
      }
    }
    for (const rect of [sweepBloomRect, sweepRimRect]) {
      rect.setAttribute("x", "0.5");
      rect.setAttribute("y", "0.5");
      rect.setAttribute("width", String(w - 1));
      rect.setAttribute("height", String(h - 1));
      rect.setAttribute("rx", String(r));
      rect.setAttribute("ry", String(r));
    }
    sweepGeom = { w, h, r };
    return sweepGeom;
  }

  function playComposerSweep() {
    if (
      sweepPlayed ||
      !sweepEnabled ||
      !composerSweep ||
      window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches
    ) {
      return;
    }
    const geom = syncSweepGeom();
    if (!geom) {
      return;
    }
    sweepPlayed = true;
    composerSweep.classList.add("sweeping");
    const t0 = performance.now();
    const step = (now) => {
      const raw = Math.min(1, (now - t0) / SWEEP_DURATION_MS);
      const eased = raw < 0.5 ? 2 * raw * raw : 1 - Math.pow(-2 * raw + 2, 2) / 2;
      const g = syncSweepGeom() || geom;
      const left = sampleHalfPerimeter(g.w, g.h, g.r, -1, eased);
      const right = sampleHalfPerimeter(g.w, g.h, g.r, 1, eased);
      setSpot(sweepRimL, left.x, left.y, left.angle);
      setSpot(sweepBloomL, left.x, left.y, left.angle);
      setSpot(sweepRimR, right.x, right.y, right.angle);
      setSpot(sweepBloomR, right.x, right.y, right.angle);
      let alpha = 1;
      if (raw < 0.14) alpha = raw / 0.14;
      else if (raw > 0.78) alpha = Math.max(0, (1 - raw) / 0.22);
      composerSweep.style.opacity = alpha.toFixed(3);
      if (raw < 1) {
        sweepRaf = requestAnimationFrame(step);
      } else {
        stopComposerSweep();
      }
    };
    sweepRaf = requestAnimationFrame(step);
  }

  /* ---------- Theme & workspace context ---------- */
  let lastThemeJson = "";
  let lastContextJson = "";
  let backdropState = {
    spaceA: "#24252c",
    bgBase: "#1f2026",
    spaceB: "#1a1b20",
    accentARgb: "143, 149, 163",
    accentBRgb: "143, 149, 163",
    opacity: 0.78,
  };

  function paintBackdrop() {
    if (!backdropCanvas) {
      return;
    }
    const ctx = backdropCanvas.getContext("2d");
    if (!ctx) {
      return;
    }
    const w = backdropCanvas.width;
    const h = backdropCanvas.height;
    ctx.clearRect(0, 0, w, h);
    ctx.save();
    ctx.globalAlpha = Math.max(0, Math.min(1, backdropState.opacity));

    const lin = ctx.createLinearGradient(0, 0, 0, h);
    lin.addColorStop(0, backdropState.spaceA);
    lin.addColorStop(0.56, backdropState.bgBase);
    lin.addColorStop(1, backdropState.spaceB);
    ctx.fillStyle = lin;
    ctx.fillRect(0, 0, w, h);

    const drawGlow = (cx, cy, rx, ry, rgb, alpha, stop) => {
      ctx.save();
      ctx.translate(cx * w, cy * h);
      ctx.scale(rx * w, ry * h);
      const grad = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
      grad.addColorStop(0, `rgba(${rgb}, ${alpha})`);
      grad.addColorStop(stop, `rgba(${rgb}, 0)`);
      grad.addColorStop(1, `rgba(${rgb}, 0)`);
      ctx.fillStyle = grad;
      ctx.fillRect(-1, -1, 2, 2);
      ctx.restore();
    };
    drawGlow(0.18, 0.48, 0.56, 0.48, backdropState.accentARgb, 0.055, 0.72);
    drawGlow(0.84, 0.72, 0.52, 0.46, backdropState.accentBRgb, 0.045, 0.74);
    ctx.restore();
  }

  function applyTheme(theme) {
    if (!theme || typeof theme !== "object") {
      return;
    }
    const nextJson = JSON.stringify(theme);
    if (nextJson === lastThemeJson) {
      return;
    }
    lastThemeJson = nextJson;
    root.dataset.theme = theme.light ? "light" : "dark";
    if (theme.accent) root.style.setProperty("--nt-accent", theme.accent);
    if (theme.accentRgb) root.style.setProperty("--nt-accent-rgb", theme.accentRgb);
    if (theme.accentARgb) {
      root.style.setProperty("--nt-accent-a-rgb", theme.accentARgb);
      backdropState.accentARgb = theme.accentARgb;
    } else if (theme.accentRgb) {
      backdropState.accentARgb = theme.accentRgb;
    }
    if (theme.accentBRgb) {
      root.style.setProperty("--nt-accent-b-rgb", theme.accentBRgb);
      backdropState.accentBRgb = theme.accentBRgb;
    } else if (theme.accentRgb) {
      backdropState.accentBRgb = theme.accentRgb;
    }
    if (theme.bgBase) {
      root.style.setProperty("--nt-bg-base", theme.bgBase);
      backdropState.bgBase = theme.bgBase;
    }
    if (theme.spaceA) {
      root.style.setProperty("--nt-space-a", theme.spaceA);
      backdropState.spaceA = theme.spaceA;
    }
    if (theme.spaceB) {
      root.style.setProperty("--nt-space-b", theme.spaceB);
      backdropState.spaceB = theme.spaceB;
    }
    if (theme.cardBg) root.style.setProperty("--nt-card-bg", theme.cardBg);
    if (theme.cardBgFocus) root.style.setProperty("--nt-card-bg-focus", theme.cardBgFocus);
    if (typeof theme.backdropOpacity === "number" && Number.isFinite(theme.backdropOpacity)) {
      root.style.setProperty("--nt-backdrop-opacity", String(theme.backdropOpacity));
      backdropState.opacity = theme.backdropOpacity;
    } else {
      backdropState.opacity = theme.light ? 0.84 : 0.78;
    }
    if (typeof theme.sweepEnabled === "boolean") {
      sweepEnabled = theme.sweepEnabled;
    }
    paintBackdrop();
  }

  function applyContext(ctx) {
    if (!ctx || typeof ctx !== "object") {
      return;
    }
    const next = {
      siblingTitle: typeof ctx.siblingTitle === "string" ? ctx.siblingTitle.trim() : "",
      siblingUrl: typeof ctx.siblingUrl === "string" ? ctx.siblingUrl : "",
      siblingTab: ctx.siblingTab && typeof ctx.siblingTab === "object" ? ctx.siblingTab : null,
      workspaceIcons: Array.isArray(ctx.workspaceIcons) ? ctx.workspaceIcons : [],
      groups: Array.isArray(ctx.groups) ? ctx.groups : [],
      tabs: Array.isArray(ctx.tabs) ? ctx.tabs : [],
      domains: Array.isArray(ctx.domains) ? ctx.domains : [],
    };
    const nextJson = JSON.stringify(next);
    if (nextJson === lastContextJson) {
      return;
    }
    lastContextJson = nextJson;
    chatContext = next;

    // Sync metadata for any already-attached tabs and drop closed tabs
    const liveByKey = new Map(next.tabs.map((t) => [t.key, t]));
    if (next.siblingTab?.key) {
      liveByKey.set(next.siblingTab.key, next.siblingTab);
    }
    for (const [k] of [...attachedTabs]) {
      const fresh = liveByKey.get(k);
      if (fresh) {
        attachedTabs.set(k, fresh);
      } else {
        attachedTabs.delete(k);
      }
    }

    // Auto-attach the adjacent sibling webpage when opening Chat next to a tab
    const sib = next.siblingTab;
    if (sib?.key && !dismissedSiblingKeys.has(sib.key)) {
      if (autoAttachedSiblingKey && autoAttachedSiblingKey !== sib.key && attachedTabs.has(autoAttachedSiblingKey)) {
        attachedTabs.delete(autoAttachedSiblingKey);
      }
      if (!attachedTabs.has(sib.key)) {
        attachedTabs.set(sib.key, sib);
      }
      autoAttachedSiblingKey = sib.key;
    }

    renderEmptyState();
    renderAttachments();
    if (contextPickerEl && !contextPickerEl.hidden) {
      renderContextPicker();
    }
  }

  function renderEmptyState() {
    if (!emptyTitleEl || !contextIconsEl) {
      return;
    }
    emptyTitleEl.replaceChildren();
    if (chatContext.siblingTitle) {
      emptyTitleEl.append(document.createTextNode("Ask a question about "));
      const span = document.createElement("span");
      span.className = "tab-name";
      span.textContent = chatContext.siblingTitle;
      emptyTitleEl.append(span);
    } else {
      emptyTitleEl.textContent = "Ask a question";
    }

    contextIconsEl.replaceChildren();
    for (const iconUrl of chatContext.workspaceIcons.slice(0, 6)) {
      if (!iconUrl) continue;
      const tile = document.createElement("span");
      tile.className = "context-icon-tile";
      const img = document.createElement("img");
      img.alt = "";
      img.decoding = "async";
      img.src = iconUrl;
      img.addEventListener("error", () => tile.remove(), { once: true });
      tile.append(img);
      contextIconsEl.append(tile);
    }
  }

  /* ---------- Attachments (Tabs & Images) ---------- */
  const globeSvg = (size = 14) =>
    svgIcon(["M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20z", "M2 12h20", "M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"], size);
  const folderSvg = (size = 14) =>
    svgIcon(["M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"], size);
  const imageSvg = (size = 14) =>
    svgIcon(["M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z", "m21 15-5-5L5 21"], size);
  const checkSvg = (size = 13) => svgIcon(["M20 6 9 17l-5-5"], size);
  const chevronRightSvg = (size = 13) => svgIcon(["m9 6 6 6-6 6"], size);

  function buildFaviconNode(iconUrl, fallbackFn = globeSvg) {
    if (!iconUrl) {
      return fallbackFn(14);
    }
    if (!/^(https?:|chrome:|resource:|data:|page-icon:|moz-icon:)/i.test(iconUrl)) {
      // Emoji or short glyph (e.g. Zen folder icon)
      const span = document.createElement("span");
      span.textContent = iconUrl;
      return span;
    }
    const img = document.createElement("img");
    img.alt = "";
    img.decoding = "async";
    img.src = iconUrl;
    img.addEventListener("error", () => img.replaceWith(fallbackFn(14)), { once: true });
    return img;
  }

  function renderAttachments() {
    attachmentsEl.replaceChildren();
    const hasAny = attachedTabs.size > 0 || attachedImages.length > 0;
    if (!hasAny) {
      attachmentsEl.hidden = true;
      updateSendState();
      return;
    }

    for (const [key, tab] of attachedTabs) {
      const chip = document.createElement("div");
      chip.className = "tab-chip";
      chip.title = `${tab.title}\n${tab.url}`;

      const iconWrap = document.createElement("span");
      iconWrap.className = "tab-chip-icon";
      iconWrap.append(buildFaviconNode(tab.icon, globeSvg));

      const meta = document.createElement("span");
      meta.className = "tab-chip-meta";
      const title = document.createElement("span");
      title.className = "tab-chip-title";
      title.textContent = tab.title || tab.host || "Tab";
      const host = document.createElement("span");
      host.className = "tab-chip-host";
      host.textContent = tab.host || tab.url || "";
      meta.append(title, host);

      const rm = document.createElement("button");
      rm.type = "button";
      rm.className = "tab-chip-remove";
      rm.textContent = "\u00d7";
      rm.setAttribute("aria-label", `Remove ${tab.title || "tab"}`);
      rm.addEventListener("click", () => {
        attachedTabs.delete(key);
        if (key === autoAttachedSiblingKey || key === chatContext.siblingTab?.key) {
          dismissedSiblingKeys.add(key);
        }
        renderAttachments();
        if (contextPickerEl && !contextPickerEl.hidden) {
          renderContextPicker();
        }
      });

      chip.append(iconWrap, meta, rm);
      attachmentsEl.append(chip);
    }

    for (const att of attachedImages) {
      const chip = document.createElement("div");
      chip.className = "attachment-chip";
      const img = document.createElement("img");
      img.className = "attachment-thumb";
      img.src = att.objectUrl;
      img.alt = "";
      const name = document.createElement("span");
      name.className = "attachment-name";
      name.textContent = att.name;
      const rm = document.createElement("button");
      rm.type = "button";
      rm.className = "attachment-remove";
      rm.textContent = "\u00d7";
      rm.setAttribute("aria-label", `Remove ${att.name}`);
      rm.addEventListener("click", () => {
        try {
          URL.revokeObjectURL(att.objectUrl);
        } catch {}
        attachedImages = attachedImages.filter((x) => x.id !== att.id);
        renderAttachments();
      });
      chip.append(img, name, rm);
      attachmentsEl.append(chip);
    }
    attachmentsEl.hidden = false;
    updateSendState();
  }

  function addImageFile(file) {
    if (!file || !file.type?.startsWith("image/") || file.size > 15 * 1024 * 1024) {
      return;
    }
    const objectUrl = URL.createObjectURL(file);
    const entry = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      name: file.name || "image.png",
      mimeType: file.type,
      base64: "",
      objectUrl,
    };
    attachedImages.push(entry);
    renderAttachments();

    const reader = new FileReader();
    reader.addEventListener("load", () => {
      const dataUrl = typeof reader.result === "string" ? reader.result : "";
      const comma = dataUrl.indexOf(",");
      if (comma >= 0) {
        entry.base64 = dataUrl.slice(comma + 1);
      }
    });
    reader.readAsDataURL(file);
  }

  /* ---------- Dia-style + Context Picker popover ---------- */
  function toggleTabKey(tab) {
    if (!tab?.key) {
      return;
    }
    if (attachedTabs.has(tab.key)) {
      attachedTabs.delete(tab.key);
      if (tab.key === chatContext.siblingTab?.key) {
        dismissedSiblingKeys.add(tab.key);
      }
    } else {
      dismissedSiblingKeys.delete(tab.key);
      attachedTabs.set(tab.key, tab);
    }
    renderAttachments();
    renderContextPicker();
  }

  function toggleTabSet(keys) {
    if (!Array.isArray(keys) || !keys.length) {
      return;
    }
    const byKey = new Map(chatContext.tabs.map((t) => [t.key, t]));
    const valid = keys.map((k) => byKey.get(k)).filter(Boolean);
    if (!valid.length) {
      return;
    }
    const allAttached = valid.every((t) => attachedTabs.has(t.key));
    if (allAttached) {
      for (const t of valid) {
        attachedTabs.delete(t.key);
        if (t.key === chatContext.siblingTab?.key) {
          dismissedSiblingKeys.add(t.key);
        }
      }
    } else {
      for (const t of valid) {
        dismissedSiblingKeys.delete(t.key);
        attachedTabs.set(t.key, t);
      }
    }
    renderAttachments();
    renderContextPicker();
  }

  function closeContextPicker() {
    if (!contextPickerEl || contextPickerEl.hidden) {
      return;
    }
    contextPickerEl.hidden = true;
    attachBtn?.setAttribute("aria-expanded", "false");
  }

  function openContextPicker() {
    if (!contextPickerEl) {
      return;
    }
    pickerShowAllTabs = false;
    pickerShowAllDomains = false;
    if (cpSearchEl) {
      cpSearchEl.value = "";
    }
    document.dispatchEvent(new CustomEvent("ZiaChat:GetSources"));
    contextPickerEl.hidden = false;
    attachBtn?.setAttribute("aria-expanded", "true");
    renderContextPicker();
    requestAnimationFrame(() => cpSearchEl?.focus());
  }

  function makePickerRow({ iconNode, label, countText = "", checked = false, onClick }) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "cp-row";
    row.setAttribute("role", "option");
    row.setAttribute("aria-selected", String(checked));

    const icon = document.createElement("span");
    icon.className = "cp-row-icon";
    icon.append(iconNode);

    const text = document.createElement("span");
    text.className = "cp-row-text";
    text.textContent = label;

    row.append(icon, text);
    if (countText) {
      const cnt = document.createElement("span");
      cnt.className = "cp-row-count";
      cnt.textContent = countText;
      row.append(cnt);
    }
    if (checked) {
      const chk = document.createElement("span");
      chk.className = "cp-row-check";
      chk.append(checkSvg(13));
      row.append(chk);
    }
    row.addEventListener("click", (event) => {
      event.stopPropagation();
      onClick();
    });
    return row;
  }

  function renderContextPicker() {
    if (!cpListEl) {
      return;
    }
    cpListEl.replaceChildren();
    const q = (cpSearchEl?.value || "").trim().toLowerCase();
    const matches = (str) => !q || String(str || "").toLowerCase().includes(q);

    // 1. Add image action row
    if (!q || "add image upload photo picture".includes(q)) {
      const imgRow = makePickerRow({
        iconNode: imageSvg(14),
        label: "Add image",
        onClick: () => {
          closeContextPicker();
          fileInputEl.click();
        },
      });
      imgRow.dataset.action = "add-image";
      cpListEl.append(imgRow);
    }

    // 2. GROUPS (Zen folders)
    const filteredGroups = (chatContext.groups || []).filter((g) => matches(g.name));
    if (filteredGroups.length) {
      const sep = document.createElement("div");
      sep.className = "cp-sep";
      const hdr = document.createElement("div");
      hdr.className = "cp-section-label";
      hdr.textContent = "Groups";
      cpListEl.append(sep, hdr);

      for (const grp of filteredGroups) {
        const allIn = grp.tabKeys.length > 0 && grp.tabKeys.every((k) => attachedTabs.has(k));
        cpListEl.append(
          makePickerRow({
            iconNode: buildFaviconNode(grp.icon, folderSvg),
            label: grp.name,
            countText: `(${grp.tabKeys.length})`,
            checked: allIn,
            onClick: () => toggleTabSet(grp.tabKeys),
          })
        );
      }
    }

    // 3. TABS
    const filteredTabs = (chatContext.tabs || []).filter((t) => matches(t.title) || matches(t.host) || matches(t.url));
    if (filteredTabs.length) {
      const sep = document.createElement("div");
      sep.className = "cp-sep";
      const hdr = document.createElement("div");
      hdr.className = "cp-section-label";
      hdr.textContent = "Tabs";
      cpListEl.append(sep, hdr);

      const tabLimit = q || pickerShowAllTabs ? filteredTabs.length : 5;
      for (const tab of filteredTabs.slice(0, tabLimit)) {
        cpListEl.append(
          makePickerRow({
            iconNode: buildFaviconNode(tab.icon, globeSvg),
            label: tab.title || tab.host || tab.url,
            checked: attachedTabs.has(tab.key),
            onClick: () => toggleTabKey(tab),
          })
        );
      }
      if (!q && !pickerShowAllTabs && filteredTabs.length > 5) {
        const more = document.createElement("button");
        more.type = "button";
        more.className = "cp-row cp-row-more";
        more.append(document.createTextNode("View more"), chevronRightSvg(13));
        more.addEventListener("click", (event) => {
          event.stopPropagation();
          pickerShowAllTabs = true;
          renderContextPicker();
        });
        cpListEl.append(more);
      }
    }

    // 4. All open tabs & per-domain groups
    const allTabs = chatContext.tabs || [];
    const filteredDomains = (chatContext.domains || []).filter((d) => matches(d.host));
    const showAllOpen = allTabs.length > 1 && (!q || "all open tabs".includes(q));
    if (showAllOpen || filteredDomains.length) {
      const sep = document.createElement("div");
      sep.className = "cp-sep";
      cpListEl.append(sep);

      if (showAllOpen) {
        const allKeys = allTabs.map((t) => t.key);
        const allIn = allKeys.every((k) => attachedTabs.has(k));
        cpListEl.append(
          makePickerRow({
            iconNode: globeSvg(14),
            label: "All open tabs",
            countText: `(${allTabs.length})`,
            checked: allIn,
            onClick: () => toggleTabSet(allKeys),
          })
        );
      }

      const domLimit = q || pickerShowAllDomains ? filteredDomains.length : 4;
      for (const dom of filteredDomains.slice(0, domLimit)) {
        const allIn = dom.tabKeys.every((k) => attachedTabs.has(k));
        cpListEl.append(
          makePickerRow({
            iconNode: buildFaviconNode(dom.icon, globeSvg),
            label: `All open ${dom.host} tabs`,
            countText: `(${dom.tabKeys.length})`,
            checked: allIn,
            onClick: () => toggleTabSet(dom.tabKeys),
          })
        );
      }
      if (!q && !pickerShowAllDomains && filteredDomains.length > 4) {
        const more = document.createElement("button");
        more.type = "button";
        more.className = "cp-row cp-row-more";
        more.append(document.createTextNode("View more"), chevronRightSvg(13));
        more.addEventListener("click", (event) => {
          event.stopPropagation();
          pickerShowAllDomains = true;
          renderContextPicker();
        });
        cpListEl.append(more);
      }
    }

    if (!cpListEl.childElementCount) {
      const empty = document.createElement("div");
      empty.className = "cp-empty";
      empty.textContent = "No matching tabs or folders";
      cpListEl.append(empty);
    }
  }

  /* ---------- Composer & messaging ---------- */
  function resizeInput() {
    inputEl.style.height = "auto";
    inputEl.style.height = `${Math.min(150, Math.max(30, inputEl.scrollHeight))}px`;
  }

  const sendArrowIcon = () => svgIcon(["M12 19V5", "m6 11 6-6 6 6"], 15);
  const stopSquareIcon = () => {
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("width", "12");
    svg.setAttribute("height", "12");
    svg.setAttribute("fill", "currentColor");
    svg.setAttribute("aria-hidden", "true");
    const rect = document.createElementNS(SVG_NS, "rect");
    rect.setAttribute("x", "5");
    rect.setAttribute("y", "5");
    rect.setAttribute("width", "14");
    rect.setAttribute("height", "14");
    rect.setAttribute("rx", "2.5");
    svg.append(rect);
    return svg;
  };

  function updateSendState() {
    const isStreaming = !!activeTurn;
    sendBtn.classList.toggle("is-streaming", isStreaming);
    if (isStreaming) {
      sendBtn.disabled = false;
      sendBtn.setAttribute("aria-label", "Stop generating");
      sendBtn.title = "Stop generating";
      sendBtn.replaceChildren(stopSquareIcon());
      return;
    }
    const canSend = !!inputEl.value.trim() || attachedImages.length > 0;
    sendBtn.disabled = !canSend;
    sendBtn.setAttribute("aria-label", "Send message");
    sendBtn.title = "Send message";
    sendBtn.replaceChildren(sendArrowIcon());
  }

  function applyStatus(status) {
    if (!status || typeof status !== "object") {
      return;
    }
    agyStatus = { ...agyStatus, ...status };
    if (sandboxLabel) {
      sandboxLabel.textContent = agyStatus.sandboxName || "Sandbox folder";
    }
    if (sandboxBtn) {
      const pathNote = agyStatus.sandboxDir ? `${agyStatus.sandboxDir}\n` : "";
      sandboxBtn.title = `${pathNote}Antigravity sandbox folder (no writes outside) — click to change`;
    }
  }

  function notifyTitle(titleText) {
    const clean = (titleText || "").trim().slice(0, 64) || "New Chat";
    document.title = clean;
    document.dispatchEvent(new CustomEvent("ZiaChat:Title", { detail: JSON.stringify({ title: clean }) }));
  }

  function scrollFeedToBottom(force = false) {
    if (!feedEl) {
      return;
    }
    const nearBottom = feedEl.scrollHeight - feedEl.scrollTop - feedEl.clientHeight < 96;
    if (force || nearBottom) {
      feedEl.scrollTop = feedEl.scrollHeight;
    }
  }

  function sendPromptToHost(turnState) {
    activeTurn = turnState;
    turnsById.set(turnState.requestId, turnState);
    turnState.responseText = "";
    turnState.hasChunk = false;
    turnState.bodyEl.textContent = "Thinking...";
    turnState.bodyEl.classList.add("is-pending");
    turnState.noteEl.textContent = "";
    turnState.noteEl.classList.remove("is-error");
    turnState.noteEl.hidden = true;
    turnState.authRowEl.replaceChildren();
    turnState.authRowEl.hidden = true;
    turnState.actionsEl.hidden = true;
    updateSendState();
    document.dispatchEvent(
      new CustomEvent("ZiaChat:Prompt", {
        detail: JSON.stringify({
          requestId: turnState.requestId,
          text: turnState.promptText,
          tabKeys: turnState.tabKeys || [],
          images: (turnState.images || [])
            .filter((im) => im.base64 && im.mimeType)
            .map((im) => ({ name: im.name, mimeType: im.mimeType, base64: im.base64 })),
        }),
      })
    );
  }

  function appendTurn(promptText, images, tabsForTurn, hadVision) {
    const isFirst = messages.length === 0;
    messages.push({ role: "user", text: promptText, images, tabs: tabsForTurn, hadVision });

    if (isFirst) {
      emptyEl.hidden = true;
      feedEl.hidden = false;
      inputEl.placeholder = "Ask anything...";
      notifyTitle(promptText || "Image chat");
    }

    const turn = document.createElement("div");
    turn.className = "msg-turn";

    // User bubble (right-aligned Dia accent pill)
    const userWrap = document.createElement("div");
    userWrap.className = "msg-user-wrap";
    if (tabsForTurn.length) {
      const ctxTags = document.createElement("div");
      ctxTags.className = "msg-context-tags";
      for (const tab of tabsForTurn.slice(0, 4)) {
        const tag = document.createElement("span");
        tag.className = "msg-context-tag";
        tag.textContent = tab.title || tab.host || "Tab";
        tag.title = tab.url || "";
        ctxTags.append(tag);
      }
      if (tabsForTurn.length > 4) {
        const extra = document.createElement("span");
        extra.className = "msg-context-tag";
        extra.textContent = `+${tabsForTurn.length - 4} more`;
        ctxTags.append(extra);
      }
      userWrap.append(ctxTags);
    }
    if (images.length) {
      const imgGrid = document.createElement("div");
      imgGrid.className = "msg-user-images";
      for (const att of images) {
        const im = document.createElement("img");
        im.src = att.objectUrl;
        im.alt = att.name;
        imgGrid.append(im);
      }
      userWrap.append(imgGrid);
    }
    if (promptText) {
      const bubble = document.createElement("div");
      bubble.className = "msg-user-bubble";
      bubble.textContent = promptText;
      userWrap.append(bubble);
    }
    turn.append(userWrap);

    // Assistant reply (live streaming from Antigravity ACP)
    const asst = document.createElement("div");
    asst.className = "msg-assistant";

    const body = document.createElement("div");
    body.className = "msg-assistant-body is-pending";
    body.textContent = "Thinking...";

    const note = document.createElement("div");
    note.className = "msg-assistant-note";
    note.hidden = true;

    const authRow = document.createElement("div");
    authRow.className = "msg-auth-row";
    authRow.hidden = true;

    const actions = document.createElement("div");
    actions.className = "msg-actions";
    actions.hidden = true;

    const requestId = `req-${Date.now().toString(36)}-${++reqSeq}`;
    const turnState = {
      requestId,
      promptText,
      tabKeys: tabsForTurn.map((t) => t.key),
      images,
      bodyEl: body,
      noteEl: note,
      authRowEl: authRow,
      actionsEl: actions,
      responseText: "",
      hasChunk: false,
    };

    const upBtn = document.createElement("button");
    upBtn.type = "button";
    upBtn.className = "msg-action-btn";
    upBtn.title = "Helpful";
    upBtn.setAttribute("aria-label", "Helpful");
    upBtn.setAttribute("aria-pressed", "false");
    upBtn.append(svgIcon(["M7 10v12", "M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.76a2 2 0 0 0 1.79-1.11L12 2a3.13 3.13 0 0 1 3 3.88Z"]));

    const downBtn = document.createElement("button");
    downBtn.type = "button";
    downBtn.className = "msg-action-btn";
    downBtn.title = "Not helpful";
    downBtn.setAttribute("aria-label", "Not helpful");
    downBtn.setAttribute("aria-pressed", "false");
    downBtn.append(svgIcon(["M17 14V2", "M9 18.12 10 14H4.17a2 2 0 0 1-1.92-2.56l2.33-8A2 2 0 0 1 6.5 2H20a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-2.76a2 2 0 0 0-1.79 1.11L12 22a3.13 3.13 0 0 1-3-3.88Z"]));

    upBtn.addEventListener("click", () => {
      const next = upBtn.getAttribute("aria-pressed") !== "true";
      upBtn.setAttribute("aria-pressed", String(next));
      if (next) downBtn.setAttribute("aria-pressed", "false");
    });
    downBtn.addEventListener("click", () => {
      const next = downBtn.getAttribute("aria-pressed") !== "true";
      downBtn.setAttribute("aria-pressed", String(next));
      if (next) upBtn.setAttribute("aria-pressed", "false");
    });

    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "msg-action-btn";
    copyBtn.title = "Copy";
    copyBtn.setAttribute("aria-label", "Copy response");
    const copySvg = () => svgIcon(["M8 8m0 2a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-8a2 2 0 0 1-2-2z", "M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"]);
    copyBtn.append(copySvg());
    copyBtn.addEventListener("click", () => {
      navigator.clipboard?.writeText(turnState.responseText || body.textContent || "").catch(() => {});
      copyBtn.replaceChildren(svgIcon(["M20 6 9 17l-5-5"]));
      setTimeout(() => copyBtn.replaceChildren(copySvg()), 1200);
    });

    actions.append(upBtn, downBtn, copyBtn);
    asst.append(body, note, authRow, actions);
    turn.append(asst);
    feedEl.append(turn);
    scrollFeedToBottom(true);

    sendPromptToHost(turnState);
  }

  function handleStreamEvent(data) {
    const turnState = turnsById.get(data?.requestId);
    if (!turnState) {
      return;
    }
    if (data.type === "chunk" && typeof data.text === "string") {
      if (!turnState.hasChunk) {
        turnState.hasChunk = true;
        turnState.bodyEl.classList.remove("is-pending");
        turnState.bodyEl.textContent = "";
      }
      turnState.responseText += data.text;
      turnState.bodyEl.textContent = turnState.responseText;
      scrollFeedToBottom(false);
    } else if (data.type === "thought") {
      if (!turnState.hasChunk) {
        turnState.bodyEl.textContent = "Thinking...";
      }
    } else if (data.type === "blocked") {
      turnState.noteEl.textContent = data.reason || "Blocked write outside sandbox folder.";
      turnState.noteEl.classList.remove("is-error");
      turnState.noteEl.hidden = false;
      scrollFeedToBottom(false);
    } else if (data.type === "done") {
      if (!turnState.hasChunk) {
        turnState.bodyEl.classList.remove("is-pending");
        turnState.bodyEl.textContent = data.stopReason === "cancelled" ? "Stopped." : "(No response)";
      }
      turnState.actionsEl.hidden = !turnState.responseText;
      if (activeTurn === turnState) {
        activeTurn = null;
        updateSendState();
      }
      turnsById.delete(turnState.requestId);
      scrollFeedToBottom(false);
    } else if (data.type === "auth_required") {
      turnState.bodyEl.classList.remove("is-pending");
      turnState.bodyEl.textContent = "Sign in to your Google Antigravity account to chat.";
      turnState.authRowEl.replaceChildren();
      const signInBtn = document.createElement("button");
      signInBtn.type = "button";
      signInBtn.className = "msg-auth-btn";
      signInBtn.textContent = "Sign in with Google";
      signInBtn.addEventListener("click", () => {
        signInBtn.disabled = true;
        signInBtn.textContent = "Waiting for sign-in...";
        document.dispatchEvent(
          new CustomEvent("ZiaChat:Auth", { detail: JSON.stringify({ requestId: turnState.requestId }) })
        );
      });
      turnState.authRowEl.append(signInBtn);
      turnState.authRowEl.hidden = false;
      if (activeTurn === turnState) {
        activeTurn = null;
        updateSendState();
      }
      scrollFeedToBottom(true);
    } else if (data.type === "error") {
      turnState.bodyEl.classList.remove("is-pending");
      if (!turnState.hasChunk) {
        turnState.bodyEl.textContent = "Could not get a reply from Antigravity.";
      }
      turnState.noteEl.textContent = data.message || "Unknown error.";
      turnState.noteEl.classList.add("is-error");
      turnState.noteEl.hidden = false;
      if (activeTurn === turnState) {
        activeTurn = null;
        updateSendState();
      }
      turnsById.delete(turnState.requestId);
      scrollFeedToBottom(true);
    }
  }

  function resetChat() {
    if (activeTurn) {
      document.dispatchEvent(new CustomEvent("ZiaChat:Cancel"));
      activeTurn = null;
    }
    turnsById.clear();
    messages = [];
    feedEl.replaceChildren();
    feedEl.hidden = true;
    emptyEl.hidden = false;
    inputEl.placeholder = "What do you want to know?";
    notifyTitle("New Chat");
    document.dispatchEvent(new CustomEvent("ZiaChat:NewSession"));
    updateSendState();
    inputEl.focus();
  }

  function submitPrompt(overrideText = null) {
    if (activeTurn && overrideText === null) {
      document.dispatchEvent(new CustomEvent("ZiaChat:Cancel"));
      return;
    }
    closeContextPicker();
    const text = (overrideText !== null ? overrideText : inputEl.value).trim();
    const imgs = overrideText !== null ? [] : attachedImages.slice();
    const tabsForTurn = [...attachedTabs.values()];
    if (!text && !imgs.length) {
      return;
    }
    if (overrideText === null) {
      inputEl.value = "";
      attachedImages = [];
      renderAttachments();
      resizeInput();
      updateSendState();
    }
    appendTurn(text, imgs, tabsForTurn, visionEnabled);
  }

  /* ---------- Event wiring ---------- */
  inputEl.addEventListener("input", () => {
    resizeInput();
    updateSendState();
  });

  inputEl.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      submitPrompt();
    }
  });

  inputEl.addEventListener("paste", (event) => {
    const items = event.clipboardData?.items;
    if (!items) return;
    for (const item of items) {
      if (item.type?.startsWith("image/")) {
        const file = item.getAsFile();
        if (file) {
          event.preventDefault();
          addImageFile(file);
        }
      }
    }
  });

  attachBtn.addEventListener("click", (event) => {
    event.stopPropagation();
    if (contextPickerEl && !contextPickerEl.hidden) {
      closeContextPicker();
    } else {
      openContextPicker();
    }
  });
  cpSearchEl?.addEventListener("input", () => renderContextPicker());
  cpSearchEl?.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeContextPicker();
      inputEl.focus();
    }
  });
  document.addEventListener("mousedown", (event) => {
    if (
      contextPickerEl &&
      !contextPickerEl.hidden &&
      !contextPickerEl.contains(event.target) &&
      !attachBtn.contains(event.target)
    ) {
      closeContextPicker();
    }
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && contextPickerEl && !contextPickerEl.hidden) {
      closeContextPicker();
      inputEl.focus();
    }
  });
  fileInputEl.addEventListener("change", () => {
    for (const file of fileInputEl.files || []) {
      addImageFile(file);
    }
    fileInputEl.value = "";
    inputEl.focus();
  });

  visionBtn.addEventListener("click", () => {
    visionEnabled = !visionEnabled;
    visionBtn.setAttribute("aria-pressed", String(visionEnabled));
  });

  sendBtn.addEventListener("click", () => submitPrompt());
  sandboxBtn?.addEventListener("click", () => {
    document.dispatchEvent(new CustomEvent("ZiaChat:PickSandbox"));
  });
  newChatBtn?.addEventListener("click", () => resetChat());

  composerEl.addEventListener("click", (event) => {
    if (event.target.closest("button, input, textarea, a")) {
      return;
    }
    inputEl.focus();
  });
  composerEl.addEventListener("dragover", (event) => {
    if (event.dataTransfer?.types?.includes("Files")) {
      event.preventDefault();
      composerEl.classList.add("file-drag-over");
    }
  });
  composerEl.addEventListener("dragleave", (event) => {
    if (!composerEl.contains(event.relatedTarget)) {
      composerEl.classList.remove("file-drag-over");
    }
  });
  composerEl.addEventListener("drop", (event) => {
    composerEl.classList.remove("file-drag-over");
    const files = event.dataTransfer?.files;
    if (files?.length) {
      event.preventDefault();
      for (const file of files) {
        addImageFile(file);
      }
    }
  });

  /* ---------- Chrome bridge events ---------- */
  document.addEventListener("ZiaChat:Theme", (event) => {
    try {
      applyTheme(JSON.parse(event.detail));
    } catch {}
  });

  document.addEventListener("ZiaChat:Context", (event) => {
    try {
      applyContext(JSON.parse(event.detail));
    } catch {}
  });

  document.addEventListener("ZiaChat:Status", (event) => {
    try {
      applyStatus(JSON.parse(event.detail));
    } catch {}
  });

  document.addEventListener("ZiaChat:Stream", (event) => {
    try {
      handleStreamEvent(JSON.parse(event.detail));
    } catch {}
  });

  document.addEventListener("ZiaChat:AuthResult", (event) => {
    try {
      const res = JSON.parse(event.detail);
      const turnState = res?.requestId ? turnsById.get(res.requestId) : null;
      if (!turnState) {
        return;
      }
      if (res.ok) {
        sendPromptToHost(turnState);
      } else {
        turnState.noteEl.textContent = res.message || "Sign-in did not complete.";
        turnState.noteEl.classList.add("is-error");
        turnState.noteEl.hidden = false;
        const btn = turnState.authRowEl.querySelector(".msg-auth-btn");
        if (btn) {
          btn.disabled = false;
          btn.textContent = "Sign in with Google";
        }
      }
    } catch {}
  });

  document.addEventListener("ZiaChat:Submit", (event) => {
    try {
      const payload = JSON.parse(event.detail);
      if (payload?.text) {
        submitPrompt(payload.text);
      }
    } catch {}
  });

  document.addEventListener("ZiaChat:Focus", () => {
    inputEl.focus();
    if (!sweepPlayed && document.visibilityState === "visible") {
      requestAnimationFrame(() => playComposerSweep());
    }
  });

  // Paint default cached backdrop immediately, then notify chrome host
  paintBackdrop();
  document.dispatchEvent(new CustomEvent("ZiaChat:Ready"));
  requestAnimationFrame(() => {
    inputEl.focus();
    playComposerSweep();
  });
})();
