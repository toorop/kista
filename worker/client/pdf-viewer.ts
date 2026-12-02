import {
  GlobalWorkerOptions,
  getDocument,
  type PDFDocumentProxy,
  type PDFPageProxy,
  type RenderTask,
} from "pdfjs-dist/legacy/build/pdf.min.mjs";

const MAX_CANVAS_PIXELS = 12_000_000; // Stay safely under mobile Safari/Chrome canvas limits
const MAX_CACHED_PAGES = 16;

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function getWorkerUrl(): string {
  const v = document.documentElement.getAttribute("data-v") || "";
  const base = document.documentElement.getAttribute("data-asset-base") || "/assets";
  return `${base}/pdf.worker.mjs${v ? `?v=${encodeURIComponent(v)}` : ""}`;
}

interface PageSlot {
  pageNum: number;
  wrapper: HTMLDivElement;
  canvasWrap: HTMLDivElement;
  canvas: HTMLCanvasElement;
  ratio: number; // height / width
  renderedScale: number;
  renderTask: RenderTask | null;
  lastUsed: number;
}

export async function renderPdfViewer(
  container: HTMLElement,
  rawUrl: string,
  fileName: string
): Promise<void> {
  GlobalWorkerOptions.workerSrc = getWorkerUrl();

  container.innerHTML = `
    <div class="pdf-reader-shell">
      <div class="pdf-loading-card">
        <div class="loading-state" style="padding:18px 0 8px">Loading PDF…</div>
        <div class="pdf-progress-track"><div class="pdf-progress-fill" id="pdf-progress-fill"></div></div>
        <span class="dir-meta" id="pdf-progress-label">${escapeHtml(fileName)}</span>
      </div>
    </div>
  `;

  let destroyed = false;
  let pdf: PDFDocumentProxy | null = null;
  let currentPassword: string | undefined;

  const openDocument = async (password?: string): Promise<PDFDocumentProxy | null> => {
    const loadingTask = getDocument({
      url: rawUrl,
      password,
      withCredentials: true,
      useSystemFonts: true,
      useWasm: false,
      isEvalSupported: false,
      rangeChunkSize: 131072,
    });

    loadingTask.onProgress = (p: { loaded: number; total: number }) => {
      if (destroyed) return;
      const fill = container.querySelector<HTMLElement>("#pdf-progress-fill");
      const label = container.querySelector<HTMLElement>("#pdf-progress-label");
      if (p.total > 0) {
        const pct = Math.min(100, Math.round((p.loaded / p.total) * 100));
        if (fill) fill.style.width = `${pct}%`;
        if (label) label.textContent = `${pct}% loaded`;
      }
    };

    try {
      const doc = await loadingTask.promise;
      if (destroyed) {
        doc.destroy().catch(() => {});
        return null;
      }
      return doc;
    } catch (err) {
      if (destroyed) return null;
      const e = err as { name?: string; message?: string };
      if (e?.name === "PasswordException") {
        renderPasswordPrompt(password !== undefined);
        return null;
      }
      container.innerHTML = `
        <div class="binary-card">
          <strong>Could not render PDF</strong>
          <span class="dir-meta">${escapeHtml(e?.message || String(err))}</span>
          <div style="display:flex;gap:8px;flex-wrap:wrap;justify-content:center">
            <a class="btn" href="${escapeHtml(rawUrl)}" target="_blank" rel="noopener">Open in browser</a>
            <a class="btn btn-primary" href="${escapeHtml(rawUrl)}?download=1">Download PDF</a>
          </div>
        </div>
      `;
      return null;
    }
  };

  const renderPasswordPrompt = (wrongPassword: boolean) => {
    container.innerHTML = `
      <div class="binary-card">
        <strong>Password-protected PDF</strong>
        <span class="dir-meta">${
          wrongPassword ? "Incorrect password. Please try again." : "Enter password to view this PDF."
        }</span>
        <form id="pdf-pw-form" style="display:flex;gap:8px;flex-wrap:wrap;justify-content:center;margin-top:6px">
          <input type="password" id="pdf-pw-input" class="filter-select" placeholder="PDF password…" autocomplete="off" style="min-width:200px" />
          <button type="submit" class="btn btn-primary">Unlock</button>
        </form>
      </div>
    `;
    const form = container.querySelector<HTMLFormElement>("#pdf-pw-form");
    const input = container.querySelector<HTMLInputElement>("#pdf-pw-input");
    input?.focus();
    form?.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      currentPassword = input?.value || "";
      const doc = await openDocument(currentPassword);
      if (doc) mountReader(doc);
    });
  };

  // Watch for container unmount even during initial load
  let cleanupFns: Array<() => void> = [];
  const unmountObserver = new MutationObserver(() => {
    if (!document.body.contains(container)) {
      destroyed = true;
      for (const fn of cleanupFns) {
        try {
          fn();
        } catch {}
      }
      cleanupFns = [];
      if (pdf) {
        pdf.destroy().catch(() => {});
        pdf = null;
      }
      unmountObserver.disconnect();
    }
  });
  unmountObserver.observe(document.body, { childList: true, subtree: true });

  const mountReader = async (doc: PDFDocumentProxy) => {
    pdf = doc;
    const totalPages = doc.numPages;

    // Inspect page 1 dimensions for accurate placeholder aspect ratios
    let defaultWidth = 612;
    let defaultRatio = 792 / 612;
    try {
      const p1 = await doc.getPage(1);
      const vp1 = p1.getViewport({ scale: 1 });
      if (vp1.width > 0 && vp1.height > 0) {
        defaultWidth = vp1.width;
        defaultRatio = vp1.height / vp1.width;
      }
    } catch {}

    if (destroyed) return;

    let currentPage = 1;
    let zoomMode: "fit" | "manual" = "fit";
    let zoomFactor = 1.0; // relative to fit width when manual, or 1.0 when fit
    let useCounter = 0;

    container.innerHTML = `
      <div class="pdf-reader-shell">
        <div class="pdf-toolbar">
          <div class="pdf-toolbar-group">
            <button type="button" class="btn" id="pdf-prev-page" title="Previous page" disabled>‹</button>
            <label class="pdf-page-jump">
              <input type="number" id="pdf-page-input" min="1" max="${totalPages}" value="1" aria-label="Current page" />
              <span>/ ${totalPages}</span>
            </label>
            <button type="button" class="btn" id="pdf-next-page" title="Next page" ${totalPages <= 1 ? "disabled" : ""}>›</button>
          </div>
          <div class="pdf-toolbar-group">
            <button type="button" class="btn" id="pdf-zoom-out" title="Zoom out">−</button>
            <button type="button" class="btn" id="pdf-zoom-fit" title="Fit to width">Fit</button>
            <button type="button" class="btn" id="pdf-zoom-in" title="Zoom in">+</button>
          </div>
        </div>
        <div class="pdf-pages-stage" id="pdf-pages-stage"></div>
      </div>
    `;

    const stage = container.querySelector<HTMLDivElement>("#pdf-pages-stage")!;
    const prevBtn = container.querySelector<HTMLButtonElement>("#pdf-prev-page")!;
    const nextBtn = container.querySelector<HTMLButtonElement>("#pdf-next-page")!;
    const pageInput = container.querySelector<HTMLInputElement>("#pdf-page-input")!;
    const zoomOutBtn = container.querySelector<HTMLButtonElement>("#pdf-zoom-out")!;
    const zoomFitBtn = container.querySelector<HTMLButtonElement>("#pdf-zoom-fit")!;
    const zoomInBtn = container.querySelector<HTMLButtonElement>("#pdf-zoom-in")!;

    const slots: PageSlot[] = [];
    const visiblePages = new Set<number>();

    const getFitWidth = (): number => {
      const avail = stage.clientWidth - (window.innerWidth <= 640 ? 16 : 36);
      return Math.max(240, Math.min(avail, 980));
    };

    const getTargetDisplayWidth = (): number => {
      const fit = getFitWidth();
      return Math.round(fit * (zoomMode === "fit" ? 1 : zoomFactor));
    };

    const updateZoomUi = () => {
      if (zoomMode === "fit") {
        zoomFitBtn.textContent = "Fit";
        zoomFitBtn.classList.add("btn-active");
      } else {
        zoomFitBtn.textContent = `${Math.round(zoomFactor * 100)}%`;
        zoomFitBtn.classList.remove("btn-active");
      }
    };

    const updatePageUi = (pageNum: number) => {
      currentPage = Math.max(1, Math.min(totalPages, pageNum));
      if (document.activeElement !== pageInput) {
        pageInput.value = String(currentPage);
      }
      prevBtn.disabled = currentPage <= 1;
      nextBtn.disabled = currentPage >= totalPages;
    };

    const applySlotSizes = () => {
      const targetW = getTargetDisplayWidth();
      for (const s of slots) {
        const targetH = Math.round(targetW * s.ratio);
        s.canvasWrap.style.width = `${targetW}px`;
        s.canvasWrap.style.height = `${targetH}px`;
      }
    };

    // Create lightweight placeholders for all pages
    const frag = document.createDocumentFragment();
    for (let i = 1; i <= totalPages; i++) {
      const wrapper = document.createElement("div");
      wrapper.className = "pdf-page-slot";
      wrapper.dataset.page = String(i);

      const canvasWrap = document.createElement("div");
      canvasWrap.className = "pdf-canvas-wrap";

      const canvas = document.createElement("canvas");
      canvas.className = "pdf-page-canvas";
      canvasWrap.appendChild(canvas);

      const numBadge = document.createElement("span");
      numBadge.className = "pdf-page-num";
      numBadge.textContent = `${i} / ${totalPages}`;

      wrapper.appendChild(canvasWrap);
      wrapper.appendChild(numBadge);
      frag.appendChild(wrapper);

      slots.push({
        pageNum: i,
        wrapper,
        canvasWrap,
        canvas,
        ratio: defaultRatio,
        renderedScale: 0,
        renderTask: null,
        lastUsed: 0,
      });
    }
    stage.appendChild(frag);
    applySlotSizes();
    updateZoomUi();

    const pruneFarPages = () => {
      if (totalPages <= MAX_CACHED_PAGES) return;
      const rendered = slots.filter(
        (s) => s.renderedScale > 0 && !visiblePages.has(s.pageNum) && Math.abs(s.pageNum - currentPage) > 4
      );
      const totalRendered = slots.filter((s) => s.renderedScale > 0).length;
      if (totalRendered <= MAX_CACHED_PAGES) return;
      rendered.sort((a, b) => a.lastUsed - b.lastUsed);
      const toEvict = totalRendered - MAX_CACHED_PAGES;
      for (let i = 0; i < Math.min(toEvict, rendered.length); i++) {
        const s = rendered[i]!;
        if (s.renderTask) {
          try {
            s.renderTask.cancel();
          } catch {}
          s.renderTask = null;
        }
        s.canvas.width = 0;
        s.canvas.height = 0;
        s.renderedScale = 0;
        s.canvasWrap.classList.remove("rendered");
      }
    };

    const renderPageSlot = async (slot: PageSlot) => {
      if (destroyed || !pdf) return;
      const targetW = getTargetDisplayWidth();
      const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
      const desiredKey = Math.round(targetW * dpr);
      if (slot.renderedScale === desiredKey) {
        slot.lastUsed = ++useCounter;
        return;
      }

      if (slot.renderTask) {
        try {
          slot.renderTask.cancel();
        } catch {}
        slot.renderTask = null;
      }

      let page: PDFPageProxy;
      try {
        page = await pdf.getPage(slot.pageNum);
      } catch {
        return;
      }
      if (destroyed) return;

      const baseVp = page.getViewport({ scale: 1 });
      if (baseVp.width > 0 && baseVp.height > 0) {
        const actualRatio = baseVp.height / baseVp.width;
        if (Math.abs(actualRatio - slot.ratio) > 0.005) {
          slot.ratio = actualRatio;
          slot.canvasWrap.style.width = `${targetW}px`;
          slot.canvasWrap.style.height = `${Math.round(targetW * actualRatio)}px`;
        }
      }

      const cssScale = targetW / (baseVp.width || defaultWidth);
      let renderDpr = dpr;
      const estW = Math.floor(baseVp.width * cssScale * renderDpr);
      const estH = Math.floor(baseVp.height * cssScale * renderDpr);
      if (estW * estH > MAX_CANVAS_PIXELS) {
        renderDpr = Math.max(1, renderDpr * Math.sqrt(MAX_CANVAS_PIXELS / (estW * estH)));
      }

      const renderViewport = page.getViewport({ scale: cssScale * renderDpr });
      slot.canvas.width = Math.max(1, Math.floor(renderViewport.width));
      slot.canvas.height = Math.max(1, Math.floor(renderViewport.height));
      slot.canvas.style.width = `${targetW}px`;
      slot.canvas.style.height = `${Math.round(targetW * slot.ratio)}px`;

      const task = page.render({
        canvas: slot.canvas,
        viewport: renderViewport,
      });
      slot.renderTask = task;

      try {
        await task.promise;
        if (destroyed) return;
        slot.renderedScale = desiredKey;
        slot.lastUsed = ++useCounter;
        slot.canvasWrap.classList.add("rendered");
        pruneFarPages();
      } catch (err) {
        const name = (err as { name?: string })?.name;
        if (name !== "RenderingCancelledException") {
          // Keep slot recoverable on next scroll/zoom
          slot.renderedScale = 0;
        }
      } finally {
        if (slot.renderTask === task) slot.renderTask = null;
      }
    };

    const rerenderVisible = () => {
      applySlotSizes();
      for (const s of slots) {
        s.renderedScale = 0;
      }
      const targets = new Set<number>(visiblePages);
      targets.add(currentPage);
      if (currentPage > 1) targets.add(currentPage - 1);
      if (currentPage < totalPages) targets.add(currentPage + 1);
      for (const pNum of targets) {
        const s = slots[pNum - 1];
        if (s) void renderPageSlot(s);
      }
    };

    // Observe pages entering viewport (+ generous margin) for smooth lazy rendering
    const renderObserver = new IntersectionObserver(
      (entries) => {
        if (destroyed) return;
        for (const entry of entries) {
          const pNum = Number((entry.target as HTMLElement).dataset.page || "0");
          if (!pNum) continue;
          if (entry.isIntersecting) {
            visiblePages.add(pNum);
            const slot = slots[pNum - 1];
            if (slot) void renderPageSlot(slot);
          } else {
            visiblePages.delete(pNum);
          }
        }
      },
      { rootMargin: "500px 0px" }
    );

    // Track most prominent page on screen for current-page indicator
    const pageRatios = new Map<number, number>();
    const currentObserver = new IntersectionObserver(
      (entries) => {
        if (destroyed) return;
        for (const entry of entries) {
          const pNum = Number((entry.target as HTMLElement).dataset.page || "0");
          if (!pNum) continue;
          if (entry.isIntersecting) pageRatios.set(pNum, entry.intersectionRatio);
          else pageRatios.delete(pNum);
        }
        let bestPage = currentPage;
        let bestRatio = -1;
        for (const [pNum, ratio] of pageRatios.entries()) {
          if (ratio > bestRatio || (ratio === bestRatio && pNum < bestPage)) {
            bestRatio = ratio;
            bestPage = pNum;
          }
        }
        if (bestRatio >= 0) updatePageUi(bestPage);
      },
      { threshold: [0.1, 0.25, 0.5, 0.75] }
    );

    for (const s of slots) {
      renderObserver.observe(s.wrapper);
      currentObserver.observe(s.wrapper);
    }

    const scrollToPage = (pageNum: number) => {
      const clamped = Math.max(1, Math.min(totalPages, pageNum));
      updatePageUi(clamped);
      const slot = slots[clamped - 1];
      if (slot) {
        slot.wrapper.scrollIntoView({ behavior: "smooth", block: "start" });
        void renderPageSlot(slot);
      }
    };

    prevBtn.addEventListener("click", () => scrollToPage(currentPage - 1));
    nextBtn.addEventListener("click", () => scrollToPage(currentPage + 1));
    pageInput.addEventListener("change", () => {
      const val = Number(pageInput.value);
      if (Number.isFinite(val)) scrollToPage(val);
      else pageInput.value = String(currentPage);
    });
    pageInput.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") {
        const val = Number(pageInput.value);
        if (Number.isFinite(val)) scrollToPage(val);
        pageInput.blur();
      }
    });

    const setZoom = (mode: "fit" | "manual", factor: number) => {
      zoomMode = mode;
      zoomFactor = Math.max(0.5, Math.min(2.5, Math.round(factor * 100) / 100));
      updateZoomUi();
      rerenderVisible();
    };

    zoomOutBtn.addEventListener("click", () => {
      const base = zoomMode === "fit" ? 1.0 : zoomFactor;
      setZoom("manual", base - 0.2);
    });
    zoomInBtn.addEventListener("click", () => {
      const base = zoomMode === "fit" ? 1.0 : zoomFactor;
      setZoom("manual", base + 0.2);
    });
    zoomFitBtn.addEventListener("click", () => setZoom("fit", 1.0));

    // Re-fit smoothly on orientation change / sidebar resize
    let lastStageWidth = stage.clientWidth;
    let resizeTimer: number | null = null;
    const resizeObserver = new ResizeObserver(() => {
      if (destroyed) return;
      const w = stage.clientWidth;
      if (Math.abs(w - lastStageWidth) < 12) return;
      lastStageWidth = w;
      if (resizeTimer) window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => {
        if (!destroyed) rerenderVisible();
      }, 160);
    });
    resizeObserver.observe(stage);

    cleanupFns.push(() => {
      if (resizeTimer) window.clearTimeout(resizeTimer);
      renderObserver.disconnect();
      currentObserver.disconnect();
      resizeObserver.disconnect();
      for (const s of slots) {
        if (s.renderTask) {
          try {
            s.renderTask.cancel();
          } catch {}
        }
      }
    });

    // Immediately kick off rendering page 1 (& 2) for snappy first paint
    if (slots[0]) void renderPageSlot(slots[0]);
    if (slots[1]) void renderPageSlot(slots[1]);
  };

  const doc = await openDocument();
  if (doc) await mountReader(doc);
}

// Expose global entrypoint for lazy script loader
(window as unknown as { KistaPdf?: { render: typeof renderPdfViewer } }).KistaPdf = {
  render: renderPdfViewer,
};
