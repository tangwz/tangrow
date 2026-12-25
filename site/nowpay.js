export function setupCheckout(panel, shownPrice) {
  const get = (name) => panel.querySelector("[data-" + name + "]");
  const text = (key) => panel.querySelector('[data-key="' + key + '"]').textContent;
  const show = (key) => { get("message").textContent = text(key); };
  const lang = document.documentElement.lang;
  const emailForm = get("email");
  const codeForm = get("code");
  const payment = get("payment");
  const account = get("account").querySelector("span");
  const summary = panel.querySelector("summary");
  const entry = new URLSearchParams(location.search).get("nowpay");
  const returnedFromAlipay = entry === "return";
  const openedByPlugin = entry === "buy";
  let challenge;
  let busy = false;
  let timer;
  let expiry;
  let remaining;

  function clearPayment() {
    clearTimeout(expiry);
    payment.hidden = true;
    payment.querySelector("img").removeAttribute("src");
    payment.querySelector("a").removeAttribute("href");
    get("buy").hidden = true;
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
    show("login");
  }

  function showOffer(price) {
    summary.textContent = price && "¥" + price === shownPrice
      ? summary.dataset.saleLabel : summary.dataset.lookupLabel;
  }

  function poll() {
    if (!panel.open || remaining-- <= 0) return;
    timer = setTimeout(() => {
      if (!document.hidden) run("status", {}, true);
    }, 6000);
  }

  function display(view) {
    clearPayment();
    if (view.state === "login") return reset();
    emailForm.hidden = codeForm.hidden = true;
    account.textContent = view.email;
    get("account").hidden = get("check").hidden = false;
    get("order").textContent = view.id ? text("order") + " " + view.id : "";
    showOffer(view.price);
    show(view.state);
    if (view.state === "available" || view.state === "retry") {
      if (!view.price || "¥" + view.price !== shownPrice) return show("closed");
      get("quote").textContent = shownPrice;
      get("buy").hidden = false;
    }
    if (view.state === "pending") {
      get("order").textContent += " · ¥" + view.price;
      const { qr, url, expiresIn } = view.link;
      payment.querySelector("img").src = qr;
      payment.querySelector("a").href = url;
      payment.hidden = false;
      expiry = setTimeout(() => {
        clearPayment();
        show("expired");
      }, expiresIn);
    }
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
    const controls = panel.querySelectorAll("button, input");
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
  panel.ontoggle = () => {
    if (panel.open && codeForm.hidden) run("status");
    else clearTimeout(timer);
  };
  document.addEventListener("visibilitychange", () => {
    if (document.hidden || !panel.open || get("account").hidden) return;
    remaining = 30;
    run("status", {}, true);
  });
  panel.hidden = false;
  if (!returnedFromAlipay) {
    post("product", {}).then(({ price }) => {
      if (get("account").hidden) showOffer(price);
    }).catch(() => showOffer(null));
  }
  if (returnedFromAlipay || openedByPlugin) {
    panel.open = true;
    panel.scrollIntoView({ block: "center" });
  }
}
