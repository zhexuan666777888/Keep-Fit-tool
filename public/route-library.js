import { createRouteStore, previewRoute } from "./route-store.js";

const libraryMarkup = `
  <header class="library-header">
    <h2 id="libraryTitle" tabindex="-1" autofocus>路线库</h2>
    <button type="button" id="libraryClose" aria-label="关闭路线库">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6 18 18M18 6 6 18"/></svg>
    </button>
  </header>
  <div id="libraryScroll">
    <section class="library-current" aria-labelledby="libraryCurrentTitle">
      <div class="library-heading">
        <h3 id="libraryCurrentTitle">当前路线</h3>
        <button type="button" id="libraryPrevious" hidden>恢复上一份草稿</button>
      </div>
      <div class="library-draft">
        <div id="libraryPreview" aria-hidden="true"></div>
        <div>
          <div id="libraryCurrent"></div>
          <form id="libraryCreate">
            <input id="libraryName" type="text" aria-label="新路线名称" placeholder="输入新路线名称" autocomplete="off" required>
            <button id="librarySave" type="submit" class="library-primary" disabled>另存为新路线</button>
          </form>
        </div>
      </div>
    </section>
    <section aria-labelledby="librarySaved">
      <div class="library-filters">
        <h3 id="librarySaved">已保存 <span id="libraryCount"></span></h3>
        <input id="librarySearch" type="search" aria-label="搜索路线名称" placeholder="搜索路线名称" autocomplete="off">
        <button id="libraryFavorites" type="button" aria-pressed="false">只看收藏</button>
      </div>
      <ul id="libraryList" aria-labelledby="librarySaved"></ul>
    </section>
  </div>
  <p id="libraryStatus" role="status" aria-live="polite" aria-atomic="true"></p>`;

const dateFormat = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
});

function element(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(action, label, handleClick) {
  const control = element("button", "", label);
  control.type = "button";
  control.dataset.action = action;
  control.addEventListener("click", handleClick);
  return control;
}

function graphic(className, viewBox, pathData) {
  const namespace = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(namespace, "svg");
  const path = document.createElementNS(namespace, "path");
  svg.setAttribute("class", className);
  svg.setAttribute("viewBox", viewBox);
  svg.setAttribute("aria-hidden", "true");
  path.setAttribute("d", pathData);
  svg.append(path);
  return svg;
}

function thumbnail(preview) {
  return graphic("library-thumbnail", "0 0 96 64", preview.path);
}

function facts(preview) {
  return `${preview.segmentCount} 段 · ${preview.pointCount} 点 · ${preview.lapCount} 圈`;
}

function description(title, preview, version) {
  const detail = element("div", "library-description");
  detail.append(
    element("h4", "", title),
    element("div", "", facts(preview)),
    element("div", "", `${version} · ${dateFormat.format(preview.savedAt)}`),
  );
  return detail;
}

function renameForm(route, cancel, submit) {
  const form = element("form", "library-inline");
  form.id = "libraryRenameForm";
  const input = element("input", "");
  input.id = "libraryRename";
  input.setAttribute("aria-label", "路线名称");
  input.value = route.name;
  input.required = true;
  const confirm = element("button", "library-primary", "保存名称");
  confirm.type = "submit";
  form.append(input, cancel, confirm);
  form.addEventListener("submit", event => {
    event.preventDefault();
    submit(input.value);
  });
  return { form, input };
}

export function createRouteLibrary({ getSnapshot, loadSnapshot, getPrevious, notify }) {
  const dialog = document.getElementById("routeLibrary");
  const opener = document.getElementById("openLibrary");
  const store = createRouteStore(document.defaultView);
  dialog.innerHTML = libraryMarkup;
  const nameInput = document.getElementById("libraryName");
  const save = document.getElementById("librarySave");
  const previous = document.getElementById("libraryPrevious");
  const search = document.getElementById("librarySearch");
  const favorites = document.getElementById("libraryFavorites");
  const list = document.getElementById("libraryList");
  const status = document.getElementById("libraryStatus");
  let routes = [];
  let hasPoints = false;
  let ready = false;
  let busy = false;
  let session = 0;
  let collapse;

  function report(message, isError = false) {
    status.dataset.state = isError ? "error" : "success";
    status.textContent = message;
    notify(message, isError);
  }

  function updateControls() {
    nameInput.disabled = !hasPoints || !ready;
    save.disabled = nameInput.disabled || !nameInput.value.trim() || busy;
    previous.disabled = ready && busy;
    search.disabled = favorites.disabled = !ready;
    list.setAttribute("aria-busy", String(busy));
  }

  async function perform(operation, success) {
    if (busy) return;
    const started = session;
    busy = true;
    updateControls();
    try {
      const result = await operation();
      if (dialog.open && started === session) success(result);
    } catch (error) {
      if (dialog.open && started === session) {
        if (!ready) list.replaceChildren(element("li", "library-empty", "无法读取本机路线。"));
        report(error?.message || "路线操作失败，请重试。", true);
      }
    } finally {
      if (started === session) {
        busy = false;
        updateControls();
      }
    }
  }

  function load(snapshot, message) {
    loadSnapshot(snapshot);
    dialog.close();
    notify(message);
  }

  function loadVersion(route, version) {
    return perform(() => store.read(route.id, version), snapshot => {
      load(snapshot, `已载入「${route.name}」第 ${version} 版`);
    });
  }

  function resetFilters() {
    search.value = "";
    favorites.setAttribute("aria-pressed", "false");
  }

  function saved(route, message, reveal = false) {
    if (reveal) resetFilters();
    routes = [route, ...routes.filter(item => item.id !== route.id)];
    render(route.id);
    report(message);
  }

  function history(route, panel) {
    const heading = element("h4", "library-history-title", "历史版本");
    heading.tabIndex = -1;
    panel.replaceChildren(heading);
    for (let number = route.versions.length; number > 0; number--) {
      const preview = route.versions[number - 1];
      const latest = number === route.versions.length;
      const row = element("div", "library-version");
      row.dataset.version = String(number);
      row.append(thumbnail(preview), description(`第 ${number} 版`, preview, latest ? "最新" : "历史"));
      if (!latest) {
        const actions = element("div", "library-inline");
        actions.append(
          button("load-version", "载入此版", () => loadVersion(route, number)),
          button("restore-version", "恢复为最新版", () => {
            perform(() => store.restoreVersion(route.id, number), result => {
              saved(result, `已将第 ${number} 版恢复为第 ${result.versions.length} 版，原有版本已保留。`);
            });
          }),
        );
        row.append(actions);
      }
      panel.append(row);
    }
    heading.focus();
  }

  function management(route, panel, close) {
    const cancel = button("cancel", "取消", close);
    const addVersion = button("save-version", "当前路线存为新版", () => {
      perform(() => store.saveVersion(route.id, getSnapshot()), result => {
        saved(result, `已保存为「${result.name}」第 ${result.versions.length} 版`);
      });
    });
    addVersion.disabled = !hasPoints;
    const tools = element("div", "library-inline");
    tools.append(
      addVersion,
      button("history", "历史版本", () => history(route, panel)),
      button("rename", "重命名", () => {
        const { form, input } = renameForm(route, cancel, name => {
          perform(() => store.rename(route.id, name), result => saved(result, "已重命名", true));
        });
        panel.replaceChildren(form);
        input.focus();
        input.select();
      }),
      button("copy", "复制", () => {
        perform(() => store.copy(route.id), result => saved(result, `已复制为「${result.name}」`, true));
      }),
      button("delete", "删除", () => {
        const prompt = element("div", "library-inline");
        const confirm = button("confirm-delete", "确认删除", () => {
          perform(() => store.remove(route.id, route), () => {
            routes = routes.filter(item => item.id !== route.id);
            render();
            document.getElementById("libraryTitle").focus();
            report(`已删除「${route.name}」`);
          });
        });
        prompt.append(
          element("span", "", `删除「${route.name}」及全部 ${route.versions.length} 个版本？此操作无法撤销。`),
          confirm, cancel,
        );
        panel.replaceChildren(prompt);
        cancel.focus();
      }),
    );
    panel.replaceChildren(tools);
  }

  function routeRow(route) {
    const item = element("li", "library-item");
    item.dataset.routeId = route.id;
    const row = element("div", "library-row");
    row.setAttribute("role", "group");
    row.setAttribute("aria-label", route.name);
    const panel = element("div", "library-panel");
    panel.hidden = true;
    const latest = route.versions.at(-1);
    const favorite = button("favorite", "", () => {
      perform(() => store.toggleFavorite(route.id), result => {
        routes = routes.map(item => item.id === route.id ? result : item);
        render(route.id, true);
        report(result.favorite ? "已收藏路线" : "已取消收藏");
      });
    });
    favorite.title = route.favorite ? "取消收藏" : "收藏";
    favorite.setAttribute("aria-label", `收藏「${route.name}」`);
    favorite.setAttribute("aria-pressed", String(route.favorite));
    favorite.append(graphic("library-star", "0 0 24 24", "M12 3 15 9 21.6 10 16.8 14.6 18 21 12 18 6 21 7.2 14.6 2.4 10 9 9Z"));
    const more = button("more", "更多", () => {
      if (!panel.hidden) return collapse();
      collapse?.(false);
      more.setAttribute("aria-expanded", "true");
      more.textContent = "收起";
      panel.hidden = false;
      collapse = (refocus = true) => {
        panel.hidden = true;
        panel.replaceChildren();
        more.textContent = "更多";
        more.setAttribute("aria-expanded", "false");
        collapse = null;
        if (refocus) more.focus();
      };
      management(route, panel, collapse);
      more.focus({ preventScroll: true });
      panel.scrollIntoView({ block: "nearest" });
    });
    more.setAttribute("aria-expanded", "false");
    const actions = element("div", "library-inline");
    actions.append(button("load", "载入", () => loadVersion(route, route.versions.length)), more);
    row.append(thumbnail(latest), description(route.name, latest, `第 ${route.versions.length} 版`), favorite, actions);
    item.append(row, panel);
    return { item, more, favorite };
  }

  function render(focusId, focusFavorite = false) {
    collapse = null;
    const keyword = search.value.trim().toLowerCase();
    const onlyFavorites = favorites.getAttribute("aria-pressed") === "true";
    const visible = routes.filter(route => (!onlyFavorites || route.favorite) && route.name.toLowerCase().includes(keyword));
    document.getElementById("libraryCount").textContent = String(visible.length);
    let target;
    const rows = visible.map(route => {
      const { item, more, favorite } = routeRow(route);
      if (route.id === focusId) target = focusFavorite ? favorite : more;
      return item;
    });
    if (!rows.length) {
      const message = keyword ? "没有匹配的路线" : onlyFavorites ? "暂无收藏的路线" : "还没有保存的路线";
      rows.push(element("li", "library-empty", message));
    }
    list.replaceChildren(...rows);
    if (focusId) (target ?? favorites).focus();
  }

  function open() {
    if (dialog.open) return;
    session++;
    busy = ready = hasPoints = false;
    collapse = null;
    status.textContent = nameInput.value = "";
    resetFilters();
    previous.hidden = true;
    const current = document.getElementById("libraryCurrent");
    const preview = document.getElementById("libraryPreview");
    current.textContent = "当前路线没有轨迹点";
    preview.replaceChildren();
    document.getElementById("libraryCount").textContent = "";
    list.replaceChildren(element("li", "library-empty", "正在读取路线…"));
    dialog.showModal();
    document.getElementById("libraryScroll").scrollTop = 0;
    try {
      const snapshot = getSnapshot();
      if (snapshot?.segments?.some(segment => segment.length)) {
        const summary = previewRoute(snapshot);
        current.textContent = facts(summary);
        preview.append(thumbnail(summary));
        hasPoints = true;
      }
    } catch (error) {
      report(error?.message || "无法读取当前路线。", true);
    }
    try {
      previous.hidden = !getPrevious();
    } catch {
      report("无法读取上一份草稿。", true);
    }
    return perform(() => store.list(), entries => {
      routes = entries;
      ready = true;
      render();
    });
  }

  opener.addEventListener("click", open);
  document.getElementById("libraryClose").addEventListener("click", () => dialog.close());
  dialog.addEventListener("cancel", event => {
    if (!collapse) return;
    event.preventDefault();
    collapse();
  });
  nameInput.addEventListener("input", updateControls);
  document.getElementById("libraryCreate").addEventListener("submit", event => {
    event.preventDefault();
    if (save.disabled) return;
    perform(() => store.create(nameInput.value, getSnapshot()), route => {
      nameInput.value = "";
      saved(route, `已保存「${route.name}」`, true);
    });
  });
  previous.addEventListener("click", () => {
    try {
      const snapshot = getPrevious();
      if (!snapshot) throw new Error("上一份草稿已不可用。");
      load(structuredClone(snapshot), "已恢复上一份草稿");
    } catch (error) {
      report(error?.message || "无法恢复上一份草稿。", true);
    }
  });
  search.addEventListener("input", () => render());
  favorites.addEventListener("click", () => {
    favorites.setAttribute("aria-pressed", String(favorites.getAttribute("aria-pressed") !== "true"));
    render();
  });
}
