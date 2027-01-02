export function setupCheckout(panel, shownPrice) {
  const get = (name) => panel.querySelector("[data-" + name + "]");
  const text = (key) => panel.querySelector('[data-key="' + key + '"]').textContent;
  const show = (key) => { get("message").textContent = text(key); };
  const lang = document.documentElement.lang;
  const emailForm = get("email");
  const codeForm = get("code");
  const payment = get("payment");
  const resume = get("resume");
  const account = get("account").querySelector("span");
  const purchase = get("purchase");
  const lookup = get("lookup");
  const content = get("panel");
  const entry = new URLSearchParams(location.search).get("nowpay");
  const returnedFromAlipay = entry === "return";
  const openedByPlugin = entry === "buy";
  let active;
  let resumedOrder;
  let offerKnown = false;
  let challenge;
  let busy = false;
  let timer;
  let expiry;
  let remaining;

  function hideLink() {
    payment.hidden = true;
    payment.querySelector("img").removeAttribute("src");
    payment.querySelector("a").removeAttribute("href");
  }

  function offerResume() {
    hideLink();
    resume.hidden = false;
    show("unpaid");
  }

  function clearPayment(nextPendingId) {
    clearTimeout(expiry);
    hideLink();
    if (resumedOrder !== nextPendingId) resumedOrder = undefined;
    resume.hidden = true;
    resume.onclick = null;
    get("buy").hidden = true;
    get("guide").hidden = true;
  }

  function reset() {
    clearTimeout(timer);
    clearPayment();
    account.textContent = "";
    get("order").textContent = "";
    get("account").hidden = get("check").hidden = codeForm.hidden = true;
    challenge = undefined;
    codeForm.reset();
    emailForm.hidden = false;
    show(active === purchase ? "login" : "lookup");
  }

  function select(action) {
    active = action;
    content.hidden = !action;
    purchase.setAttribute("aria-expanded", String(action === purchase));
    lookup.setAttribute("aria-expanded", String(action === lookup));
  }

  function toggle(action) {
    clearTimeout(timer);
    clearPayment();
    if (active === action) return select(null);
    select(action);
    if (codeForm.hidden) run("status");
  }

  function showOffer(price) {
    offerKnown = true;
    purchase.hidden = !price || "¥" + price !== shownPrice;
    if (purchase.hidden && active === purchase) {
      select(lookup);
      if (!emailForm.hidden) show("lookup");
      if (!payment.hidden) offerResume();
    }
  }

  function poll() {
    if (!active || remaining-- <= 0) return;
    timer = setTimeout(() => {
      if (!document.hidden) run("status", {}, true);
    }, 6000);
  }

  function displayPending({ id, price, link }) {
    get("order").textContent += " · ¥" + price;
    const { qr, url, expiresIn } = link ?? {};
    if (!id || !qr || !url || !(expiresIn > 0)) {
      resumedOrder = undefined;
      return show("expired");
    }
    resume.onclick = () => {
      resumedOrder = id;
      run("status");
    };
    if (active === purchase || resumedOrder === id) {
      payment.querySelector("img").src = qr;
      payment.querySelector("a").href = url;
      payment.hidden = false;
    } else {
      offerResume();
    }
    expiry = setTimeout(() => {
      clearPayment();
      show("expired");
    }, expiresIn);
  }

  function display(view) {
    clearPayment(view.state === "pending" ? view.id : undefined);
    if (view.state === "login") return reset();
    emailForm.hidden = codeForm.hidden = true;
    account.textContent = view.email;
    get("account").hidden = get("check").hidden = false;
    get("order").textContent = view.id ? text("order") + " " + view.id : "";
    if (view.state === "closed") showOffer(null);
    show(view.state);
    get("guide").hidden = view.state !== "sent";
    if (view.state === "available" || view.state === "retry") {
      showOffer(view.price);
      if (purchase.hidden) return show("closed");
      if (active !== purchase) return show(view.state === "available" ? "noOrder" : "unfinished");
      get("quote").textContent = shownPrice;
      get("buy").hidden = false;
    }
    if (view.state === "pending") displayPending(view);
    if (["pending", "confirming", "ready", "assigned"].includes(view.state)) poll();
  }

  async function post(path, data) {
    const response = await fetch("/nowpay/" + path, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...data, lang }), signal: AbortSignal.timeout(35000),
      redirect: "error", cache: "no-store",
    });
    if (!response.ok) throw response.status;
    return response.json();
  }

  async function run(path, data = {}, automatic = false) {
    if (busy) return;
    busy = true;
    clearTimeout(timer);
    if (!automatic) {
      remaining = 30;
      show("loading");
    }
    const controls = content.querySelectorAll("button, input");
    controls.forEach((control) => { control.disabled = true; });
    try {
      const result = await post(path, data);
      if (path === "logout") {
        emailForm.reset();
        reset();
      } else if (path === "code") {
        challenge = result.challenge;
        emailForm.hidden = true;
        codeForm.hidden = false;
        show("code");
      } else if (path === "verify") {
        codeForm.reset();
        codeForm.hidden = true;
        account.textContent = result.email;
        get("account").hidden = get("check").hidden = false;
        display(await post("status", {}));
      } else {
        display(result);
      }
    } catch (error) {
      if (error === 401 || error === 409) reset();
      else if (automatic) poll();
      else {
        clearPayment();
        if (path === "status") get("check").hidden = false;
        show(error === 429 ? "limit" : error === 400 ? "invalid" : "error");
      }
    } finally {
      controls.forEach((control) => { control.disabled = false; });
      if (path === "code" || path === "verify") {
        const field = codeForm.hidden ? emailForm.elements.email : codeForm.elements.code;
        field.focus();
        field.select();
      }
      busy = false;
    }
  }

  emailForm.onsubmit = (event) => {
    event.preventDefault();
    run("code", { email: emailForm.elements.email.value });
  };
  codeForm.onsubmit = (event) => {
    event.preventDefault();
    run("verify", { challenge, code: codeForm.elements.code.value });
  };
  get("reset").onclick = reset;
  get("check").onclick = () => run("status");
  get("buy").onclick = () => run("buy", { email: account.textContent, price: Number(shownPrice.slice(1)) });
  get("logout").onclick = () => run("logout");
  purchase.onclick = () => toggle(purchase);
  lookup.onclick = () => toggle(lookup);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden || !active || get("account").hidden) return;
    remaining = 30;
    run("status", {}, true);
  });
  panel.hidden = false;
  post("product", {}).then(({ price }) => {
    if (!offerKnown) showOffer(price);
  }).catch(() => {
    if (!offerKnown) showOffer(null);
  });
  if (returnedFromAlipay || openedByPlugin) {
    toggle(openedByPlugin ? purchase : lookup);
    panel.scrollIntoView({ block: "center" });
  }
}
