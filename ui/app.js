/* WorkBuddyProxy 设置页逻辑 */
const $ = (id) => document.getElementById(id);
const fields = ["port", "apiKey", "mainModel", "smallModel", "defaultEffort", "accountId"];

function toast(msg) {
  const t = $("toast");
  t.textContent = msg;
  t.classList.add("show");
  setTimeout(() => t.classList.remove("show"), 2200);
}

function fillForm(cfg, autoLaunchActive) {
  $("port").value = cfg.port;
  $("apiKey").value = cfg.apiKey || "";
  $("mainModel").value = cfg.mainModel;
  $("smallModel").value = cfg.smallModel;
  $("defaultEffort").value = cfg.defaultEffort || "low";
  $("accountId").value = cfg.accountId || "";
  $("autoLaunch").checked = autoLaunchActive ?? !!cfg.autoLaunch;
}

function readForm() {
  return {
    port: Number($("port").value) || 8787,
    apiKey: $("apiKey").value.trim(),
    mainModel: $("mainModel").value.trim() || "deepseek-v4-pro",
    smallModel: $("smallModel").value.trim() || "deepseek-v4-flash",
    defaultEffort: $("defaultEffort").value,
    accountId: $("accountId").value.trim(),
    autoLaunch: $("autoLaunch").checked,
  };
}

function renderState(state) {
  const dot = $("dot");
  dot.className = "dot " + (state.running ? "on" : "off");
  $("statusText").textContent = state.running
    ? `运行中 · http://127.0.0.1:${state.port}`
    : "已停止";
  const url = `http://127.0.0.1:${state.running ? state.port : state.config.port}`;
  $("baseUrlCode").textContent = url;
  $("baseUrlHint").textContent = url;
  $("btnStart").disabled = state.running;
  $("btnStop").disabled = !state.running;
}

function appendLog(line) {
  const box = $("logbox");
  box.textContent += (box.textContent ? "\n" : "") + line;
  box.scrollTop = box.scrollHeight;
}

async function refreshModels(force = false) {
  const btn = $("btnRefreshModels");
  const hint = $("modelsHint");
  btn.disabled = true;
  hint.textContent = "正在从当前账号获取模型列表…";
  try {
    const models = await window.wb.listModels(force);
    const dl = $("modelList");
    dl.innerHTML = "";
    hint.textContent = "";
    hint.appendChild(document.createTextNode(models.length ? "实时模型： " : "未获取到模型，请确认 WorkBuddy 桌面端已登录"));
    models.forEach((m, i) => {
      const opt = document.createElement("option");
      opt.value = m.id;
      dl.appendChild(opt);
      if (i) hint.appendChild(document.createTextNode(" · "));
      const code = document.createElement("code");
      code.textContent = m.id;
      code.title = m.name || m.id;
      hint.appendChild(code);
    });
  } catch (error) {
    hint.textContent = "模型列表获取失败：" + String(error?.message || error);
  } finally {
    btn.disabled = false;
  }
}

async function init() {
  const state = await window.wb.getState();
  fillForm(state.config, state.autoLaunchActive);
  renderState(state);
  for (const line of state.logs || []) appendLog(line);
  refreshModels();

  window.wb.onLog(appendLog);
  window.wb.onState((s) => {
    $("autoLaunch").checked = s.autoLaunchActive ?? $("autoLaunch").checked;
    renderState(s);
  });

  $("btnSave").addEventListener("click", async () => {
    const cfg = readForm();
    const s = await window.wb.saveConfig(cfg);
    fillForm(s.config, s.autoLaunchActive);
    renderState(s);
    toast("已保存并应用");
  });

  $("btnStart").addEventListener("click", async () => {
    // 启动前先保存当前表单
    await window.wb.saveConfig(readForm());
    const r = await window.wb.startProxy();
    if (!r.ok) toast("启动失败：" + r.error);
    const s = await window.wb.getState();
    renderState(s);
  });

  $("btnStop").addEventListener("click", async () => {
    await window.wb.stopProxy();
    const s = await window.wb.getState();
    renderState(s);
  });

  $("btnOpenLogs").addEventListener("click", () => window.wb.openLogs());
  $("btnRefreshModels").addEventListener("click", () => refreshModels(true));
}

init();
