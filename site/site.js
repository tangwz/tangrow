import { siteConfig } from "./config.js";

function applyCommerceConfig() {
  const price = siteConfig.price.trim();
  const earlyBirdPrice = (siteConfig.earlyBirdPrice ?? "").trim();
  // An early-bird price only makes sense next to the regular price it discounts.
  const earlyBird = Boolean(price && earlyBirdPrice);
  const shownPrice = earlyBird ? earlyBirdPrice : price;
  if (shownPrice) {
    for (const label of document.querySelectorAll("[data-price]")) {
      label.textContent = shownPrice;
    }
  }
  for (const listPrice of document.querySelectorAll("[data-list-price]")) {
    listPrice.textContent = earlyBird ? price : "";
    listPrice.hidden = !earlyBird;
  }
  for (const label of document.querySelectorAll("[data-early]")) {
    label.hidden = !earlyBird;
  }

  const availableLinks = new Set();
  const checkout = document.querySelector("#nowpay");
  if (siteConfig.nowpay && checkout) {
    availableLinks.add("nowpay");
    import("./nowpay.js").then(({ setupCheckout }) => setupCheckout(checkout, shownPrice));
  }
  for (const link of document.querySelectorAll("[data-link]")) {
    const key = link.dataset.link;
    const value = siteConfig.links[key].trim();
    if (!value) continue;

    let url;
    try {
      // Relative addresses are files served next to config.js.
      url = new URL(value, import.meta.url);
    } catch {
      continue;
    }
    if (url.protocol !== "https:" && url.origin !== location.origin) continue;
    link.href = url.href;
    link.removeAttribute("aria-disabled");
    link.hidden = false;
    availableLinks.add(key);
  }
  for (const status of document.querySelectorAll("[data-link-status]")) {
    status.hidden = status.dataset.linkStatus.split(" ").some((key) => availableLinks.has(key));
  }
}

function setupHeader() {
  const header = document.querySelector(".top");
  const update = () => header.toggleAttribute("data-scrolled", window.scrollY > 8);
  window.addEventListener("scroll", update, { passive: true });
  update();
}

function setupLoop() {
  const loop = document.querySelector(".loop");
  const footer = loop.querySelector(".loop-foot");
  const playback = loop.querySelector(".loop-toggle");
  const tabs = Array.from(loop.querySelectorAll('[role="tab"]'));
  const panels = tabs.map((tab) => document.getElementById(tab.getAttribute("aria-controls")));
  const dwell = Number(loop.dataset.dwell) || 6000;
  const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
  let position = 0;
  let rotationRequested = !motion.matches;
  let pointerInside = false;
  let visible = false;
  let timer;

  loop.style.setProperty("--dwell", `${dwell}ms`);

  function showStep(index) {
    position = (index + tabs.length) % tabs.length;
    tabs.forEach((tab, tabIndex) => {
      const active = tabIndex === position;
      tab.setAttribute("aria-selected", String(active));
      tab.tabIndex = active ? 0 : -1;
      panels[tabIndex].hidden = !active;
    });
  }

  function restartProgress() {
    // Restart the CSS progress bar on the active tab.
    const bar = tabs[position].querySelector(".prog");
    bar.style.animation = "none";
    void bar.offsetWidth;
    bar.style.animation = "";
  }

  function updatePlayback() {
    window.clearTimeout(timer);
    footer.hidden = motion.matches;
    playback.toggleAttribute("data-playing", rotationRequested);
    playback.setAttribute("aria-label", rotationRequested ? playback.dataset.pauseLabel : playback.dataset.playLabel);
    const running = rotationRequested && !motion.matches && !pointerInside && !document.hidden && visible;
    loop.toggleAttribute("data-playing", rotationRequested && !motion.matches);
    loop.toggleAttribute("data-paused", !running);
    if (running) {
      timer = window.setTimeout(() => {
        showStep(position + 1);
        restartProgress();
        updatePlayback();
      }, dwell);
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
        ArrowUp: index - 1,
        ArrowRight: index + 1,
        ArrowDown: index + 1,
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

  loop.addEventListener("focusin", (event) => {
    // A pointer click on the playback button is handled by its click listener.
    if (event.target !== playback || playback.matches(":focus-visible")) stopRotation();
  });
  for (const type of ["pointerenter", "pointerleave"]) {
    loop.addEventListener(type, (event) => {
      if (event.pointerType !== "mouse") return;
      pointerInside = type === "pointerenter";
      // Resuming restarts the dwell, so restart the bar with it.
      if (!pointerInside) restartProgress();
      updatePlayback();
    });
  }
  playback.addEventListener("click", () => {
    rotationRequested = !rotationRequested;
    restartProgress();
    updatePlayback();
  });
  motion.addEventListener("change", () => {
    if (motion.matches) {
      const restoreFocus = loop.contains(document.activeElement);
      stopRotation();
      showStep(0);
      if (restoreFocus) tabs[0].focus();
    } else {
      updatePlayback();
    }
  });
  document.addEventListener("visibilitychange", updatePlayback);

  new IntersectionObserver(([entry]) => {
    const wasVisible = visible;
    visible = entry.isIntersecting;
    if (visible && !wasVisible) restartProgress();
    updatePlayback();
  }, { threshold: 0.35 }).observe(loop);

  loop.setAttribute("data-ready", "");
  showStep(0);
  updatePlayback();
}

function setupGrowth() {
  const tree = document.querySelector(".grow-svg");
  const observer = new IntersectionObserver(([entry]) => {
    if (!entry.isIntersecting) return;
    tree.classList.add("in");
    observer.disconnect();
  }, { threshold: 0.3 });
  observer.observe(tree);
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
setupHeader();
window.addEventListener("load", () => setTimeout(() => document.documentElement.toggleAttribute("data-loaded", true)));
// /start/ shares this file for the header but has none of the homepage demos.
if (document.querySelector(".loop")) {
  setupLoop();
  setupGrowth();
  setupDrawers();
}

for (const link of document.querySelectorAll('a[href="#privacy"]')) {
  link.addEventListener("click", () => {
    document.getElementById("privacy").open = true;
  });
}
