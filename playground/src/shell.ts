type Page = "chat" | "diff";

export function mountShell(page: Page): void {
  const header = document.createElement("header");
  header.className = "navbar app-navbar";
  header.innerHTML = `
    <div class="container-fluid app-container">
      <a class="navbar-brand" href="/">ctx-cache-compressor</a>
      <nav class="nav" aria-label="Playground">
        <a class="nav-link${page === "chat" ? " active" : ""}" href="/" data-i18n="chatPage" ${page === "chat" ? 'aria-current="page"' : ""}>对话压缩</a>
        <a class="nav-link${page === "diff" ? " active" : ""}" href="/diff" data-i18n="diffPage" ${page === "diff" ? 'aria-current="page"' : ""}>上下文差分</a>
      </nav>
      <div class="navbar-tools">
        <span id="serviceStatus" class="service-status"><span class="status-dot" aria-hidden="true"></span><span id="health" data-i18n="checking">连接中</span></span>
        <button id="themeButton" class="btn btn-sm btn-outline-light" type="button" aria-label="切换配色">深色</button>
      </div>
    </div>`;
  document.body.prepend(header);
  setTheme(localStorage.getItem("playground-theme") === "dark" ? "dark" : "light");
  document.getElementById("themeButton")!.addEventListener("click", () => {
    const theme = document.documentElement.dataset.bsTheme === "dark" ? "light" : "dark";
    localStorage.setItem("playground-theme", theme);
    setTheme(theme);
  });
}

function setTheme(theme: "light" | "dark"): void {
  document.documentElement.dataset.bsTheme = theme;
  document.documentElement.dataset.theme = theme;
  updateThemeLabel();
}

export function updateThemeLabel(): void {
  const button = document.getElementById("themeButton")!;
  const dark = document.documentElement.dataset.bsTheme === "dark";
  const english = document.documentElement.lang === "en";
  button.textContent = english ? (dark ? "Light" : "Dark") : (dark ? "浅色" : "深色");
  button.setAttribute("aria-label", english ? "Switch color theme" : "切换配色");
}
