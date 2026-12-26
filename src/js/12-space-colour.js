  function updateSpaceColored(skipPip = false) {
    let colored = false;
    if (root.getAttribute("zen-default-theme") !== "true") {
      const value =
        root.style.getPropertyValue("--zen-primary-color").trim() ||
        getComputedStyle(root).getPropertyValue("--zen-primary-color").trim();
      const m = value.match(/\d+(\.\d+)?/g);
      if (m && m.length >= 3) {
        const [r, g, b] = m.slice(0, 3).map(Number);
        const max = Math.max(r, g, b);
        const min = Math.min(r, g, b);
        const saturation = max === 0 ? 0 : (max - min) / max;
        colored = saturation > 0.18 && max > 40;
      }
    }
    setFlag("zia-space-colored", colored);
    if (!skipPip) {
      tintPipWindows();
    }
  }

  // Tucked picture-in-picture strips take on the space's colour, when it has
  // one of its own, and follow it as you switch spaces.
  function tintPipWindows() {
    const tint = root.getAttribute("zia-space-colored") === "true"
      ? (root.style.getPropertyValue("--zen-primary-color").trim() || getComputedStyle(root).getPropertyValue("--zen-primary-color").trim())
      : "";
    for (const win of Services.wm.getEnumerator("Toolkit:PictureInPicture")) {
      const style = win.document?.documentElement?.style;
      if (tint) {
        style?.setProperty("--zia-space-tint", tint);
      } else {
        style?.removeProperty("--zia-space-tint");
      }
    }
  }

  function watchSpaceColor() {
    let frame = null;
    let settleTimer = 0;
    let lastKey = null;
    const deferPip = () => {
      clearTimeout(settleTimer);
      settleTimer = setTimeout(() => {
        settleTimer = 0;
        if (window.gZenWorkspaces?._animatingChange || window.gZenWorkspaces?.isChangingWorkspace) {
          deferPip();
          return;
        }
        tintPipWindows();
      }, 120);
    };
    const run = () => {
      frame = null;
      const switching = !!(window.gZenWorkspaces?._animatingChange || window.gZenWorkspaces?.isChangingWorkspace);
      updateSpaceColored(switching);
      if (switching) {
        deferPip();
      } else {
        clearTimeout(settleTimer);
        settleTimer = 0;
      }
    };
    const schedule = () => {
      const key = `${root.getAttribute("zen-default-theme")}|${root.style.getPropertyValue("--zen-primary-color")}|${Services.prefs.getStringPref("zen.workspaces.active", "")}`;
      if (key === lastKey) {
        return;
      }
      lastKey = key;
      if (!frame) {
        frame = requestAnimationFrame(run);
      }
    };
    new MutationObserver(schedule).observe(root, { attributes: true, attributeFilter: ["zen-default-theme", "style"] });
    window.addEventListener("ZenWorkspacesUIUpdate", schedule);
    watchPrefs("zen.workspaces.active", schedule);
    schedule();
  }

