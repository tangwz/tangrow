import { siteConfig } from "./config.js";

function applyCommerceConfig() {
  const price = siteConfig.price.trim();
  if (price) {
    for (const label of document.querySelectorAll("[data-price]")) {
      label.textContent = price;
    }
  }

  const availableLinks = new Set();
  for (const link of document.querySelectorAll("[data-link]")) {
    const key = link.dataset.link;
    const value = siteConfig.links[key].trim();
    if (!value) continue;

    let url;
    try {
      url = new URL(value);
    } catch {
      continue;
    }
    if (url.protocol !== "https:") continue;
    link.href = url.href;
    link.removeAttribute("aria-disabled");
    availableLinks.add(key);
  }
  for (const status of document.querySelectorAll("[data-link-status]")) {
    status.hidden = status.dataset.linkStatus.split(" ").every((key) => availableLinks.has(key));
  }
}

function setupDemo() {
  const demo = document.querySelector(".mini");
  const controls = demo.querySelector(".mini-controls");
  const playback = demo.querySelector(".mini-toggle");
  const tabs = Array.from(demo.querySelectorAll('[role="tab"]'));
  const panels = tabs.map((tab) => document.getElementById(tab.getAttribute("aria-controls")));
  const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
  let position = 0;
  let rotationRequested = !motion.matches;
  let pointerInside = false;
  let timer;

  function showStep(index) {
    position = (index + tabs.length) % tabs.length;
    tabs.forEach((tab, tabIndex) => {
      const active = tabIndex === position;
      tab.setAttribute("aria-selected", String(active));
      tab.tabIndex = active ? 0 : -1;
      panels[tabIndex].hidden = !active;
    });
  }

  function updatePlayback() {
    window.clearTimeout(timer);
    playback.hidden = motion.matches;
    playback.toggleAttribute("data-playing", rotationRequested);
    playback.setAttribute("aria-label", rotationRequested ? playback.dataset.pauseLabel : playback.dataset.playLabel);
    if (rotationRequested && !motion.matches && !pointerInside && !document.hidden) {
      timer = window.setTimeout(() => {
        showStep(position + 1);
        updatePlayback();
      }, 5000);
    }
  }

  function stopRotation() {
    rotationRequested = false;
    updatePlayback();
  }

  for (const [index, tab] of tabs.entries()) {
    tab.addEventListener("click", () => {
      stopRotation();
      showStep(index);
    });
    tab.addEventListener("keydown", (event) => {
      const target = {
        ArrowLeft: index - 1,
        ArrowRight: index + 1,
        Home: 0,
        End: tabs.length - 1,
      }[event.key];
      if (target === undefined) return;
      event.preventDefault();
      stopRotation();
      showStep(target);
      tabs[position].focus();
    });
  }

  demo.addEventListener("focusin", (event) => {
    // A pointer click on the playback button is handled by its click listener.
    if (event.target !== playback || playback.matches(":focus-visible")) stopRotation();
  });
  for (const type of ["pointerenter", "pointerleave"]) {
    demo.addEventListener(type, (event) => {
      if (event.pointerType !== "mouse") return;
      pointerInside = type === "pointerenter";
      updatePlayback();
    });
  }
  playback.addEventListener("click", () => {
    rotationRequested = !rotationRequested;
    updatePlayback();
  });
  motion.addEventListener("change", () => {
    if (motion.matches) {
      const restoreFocus = demo.contains(document.activeElement);
      stopRotation();
      showStep(0);
      if (restoreFocus) tabs[0].focus();
    } else {
      updatePlayback();
    }
  });
  document.addEventListener("visibilitychange", updatePlayback);

  controls.hidden = false;
  updatePlayback();
}

function setupDrawers() {
  const drawers = [...document.querySelectorAll("[data-drawer]")];
  const folders = document.querySelectorAll("[data-folder]");
  let selectedDrawer;

  function highlight(drawer) {
    for (const folder of folders) {
      folder.classList.toggle("on", folder.dataset.folder === drawer?.dataset.drawer);
    }
  }

  for (const drawer of drawers) {
    drawer.disabled = false;
    drawer.addEventListener("pointerenter", () => highlight(drawer));
    drawer.addEventListener("pointerleave", () => highlight(drawers.find((item) => item === document.activeElement) ?? selectedDrawer));
    drawer.addEventListener("focus", () => highlight(drawer));
    drawer.addEventListener("blur", () => highlight(selectedDrawer));
    drawer.addEventListener("click", () => {
      selectedDrawer = drawer;
      for (const button of drawers) {
        button.setAttribute("aria-pressed", String(button === selectedDrawer));
      }
      highlight(selectedDrawer);
    });
  }
}

applyCommerceConfig();
setupDemo();
setupDrawers();

document.querySelector('a[href="#privacy"]').addEventListener("click", () => {
  document.getElementById("privacy").open = true;
});
