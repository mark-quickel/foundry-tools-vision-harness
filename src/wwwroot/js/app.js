/** Azure Vision OCR Service – Test Harness · app.js */
(() => {
  'use strict';

  // ── DOM refs ───────────────────────────────────────────────────────────────
  const dropZone       = document.getElementById('dropZone');
  const fileInput      = document.getElementById('fileInput');
  const browseBtn      = document.getElementById('browseBtn');
  const fileQueue      = document.getElementById('fileQueue');
  const submitBtn      = document.getElementById('submitBtn');
  const clearBtn       = document.getElementById('clearBtn');
  const progressSection = document.getElementById('progressSection');
  const progressList   = document.getElementById('progressList');
  const resultsList    = document.getElementById('resultsList');
  const resultsEmpty   = document.getElementById('resultsEmpty');
  const resultCount    = document.getElementById('resultCount');

  // ── State ──────────────────────────────────────────────────────────────────
  /** @type {File[]} */
  let queuedFiles = [];
  let processing  = false;

  // ── File helpers ───────────────────────────────────────────────────────────
  const ACCEPTED_TYPES = new Set([
    'image/jpeg', 'image/png', 'image/bmp',
    'image/gif', 'image/tiff', 'image/webp', 'application/pdf',
  ]);

  function formatBytes(n) {
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / 1024 / 1024).toFixed(1)} MB`;
  }

  function fileIcon(type) {
    return type === 'application/pdf'
      ? `<svg class="queue-item-icon" width="16" height="16" viewBox="0 0 24 24"><path d="M20 2H8c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2zm-8.5 7.5c0 .83-.67 1.5-1.5 1.5H9v2H7.5V7H10c.83 0 1.5.67 1.5 1.5v1zm5 2c0 .83-.67 1.5-1.5 1.5h-2.5V7H15c.83 0 1.5.67 1.5 1.5v3zm4-3H19v1h1.5V11H19v2h-1.5V7h3v1.5zM9 9.5h1v-1H9v1zM4 6H2v14c0 1.1.9 2 2 2h14v-2H4V6zm10 5.5h1v-3h-1v3z" fill="currentColor"/></svg>`
      : `<svg class="queue-item-icon" width="16" height="16" viewBox="0 0 24 24"><path d="M21 19V5c0-1.1-.9-2-2-2H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2zM8.5 13.5l2.5 3.01L14.5 12l4.5 6H5l3.5-4.5z" fill="currentColor"/></svg>`;
  }

  // ── Queue management ───────────────────────────────────────────────────────
  function addFiles(newFiles) {
    const toAdd = Array.from(newFiles).filter(f => {
      if (!ACCEPTED_TYPES.has(f.type)) {
        showToast(`"${f.name}" is not a supported file type.`, 'error');
        return false;
      }
      if (queuedFiles.some(q => q.name === f.name && q.size === f.size)) return false;
      return true;
    });

    queuedFiles.push(...toAdd);
    renderQueue();
  }

  function removeFile(index) {
    queuedFiles.splice(index, 1);
    renderQueue();
  }

  function renderQueue() {
    fileQueue.innerHTML = '';

    queuedFiles.forEach((file, i) => {
      const li = document.createElement('li');
      li.className = 'queue-item';
      li.innerHTML = `
        ${fileIcon(file.type)}
        <span class="queue-item-name" title="${escHtml(file.name)}">${escHtml(file.name)}</span>
        <span class="queue-item-size">${formatBytes(file.size)}</span>
        <button class="queue-item-remove" title="Remove" data-index="${i}" aria-label="Remove ${escHtml(file.name)}">×</button>
      `;
      fileQueue.appendChild(li);
    });

    const hasFiles = queuedFiles.length > 0;
    submitBtn.disabled = !hasFiles || processing;
    clearBtn.disabled  = !hasFiles || processing;
  }

  fileQueue.addEventListener('click', e => {
    const btn = e.target.closest('.queue-item-remove');
    if (btn) removeFile(Number(btn.dataset.index));
  });

  // ── Drag & drop ────────────────────────────────────────────────────────────
  ['dragenter', 'dragover'].forEach(evt =>
    dropZone.addEventListener(evt, e => {
      e.preventDefault();
      dropZone.classList.add('drag-over');
    })
  );

  ['dragleave', 'drop'].forEach(evt =>
    dropZone.addEventListener(evt, e => {
      e.preventDefault();
      dropZone.classList.remove('drag-over');
    })
  );

  dropZone.addEventListener('drop', e => {
    if (processing) return;
    const dt = e.dataTransfer;
    if (dt?.files?.length) addFiles(dt.files);
  });

  dropZone.addEventListener('click', () => { if (!processing) fileInput.click(); });

  dropZone.addEventListener('keydown', e => {
    if ((e.key === 'Enter' || e.key === ' ') && !processing) {
      e.preventDefault();
      fileInput.click();
    }
  });

  browseBtn.addEventListener('click', e => {
    e.stopPropagation();
    if (!processing) fileInput.click();
  });

  fileInput.addEventListener('change', () => {
    if (fileInput.files?.length) addFiles(fileInput.files);
    fileInput.value = '';
  });

  // ── Clear ──────────────────────────────────────────────────────────────────
  clearBtn.addEventListener('click', () => {
    if (processing) return;
    queuedFiles = [];
    renderQueue();
    progressSection.hidden = true;
    progressList.innerHTML = '';
    resultsList.innerHTML  = '';
    resultsEmpty.style.display = '';
    resultCount.hidden = true;
  });

  // ── Progress cards ─────────────────────────────────────────────────────────
  /**
   * @type {Map<string, {li: HTMLElement, fill: HTMLElement, pct: HTMLElement,
   *                     elapsed: HTMLElement, status: HTMLElement, timerId: number|null}>}
   */
  const progressCards = new Map();
  let completedCount = 0;

  function createProgressCard(filename) {
    const li = document.createElement('li');
    li.className = 'progress-card';
    li.innerHTML = `
      <div class="progress-card-header">
        <span class="progress-card-name" title="${escHtml(filename)}">${escHtml(filename)}</span>
        <span class="progress-card-elapsed">0.0s</span>
        <span class="progress-card-pct">0%</span>
      </div>
      <div class="progress-track"><div class="progress-fill" style="width:0%"></div></div>
      <div class="progress-card-status">Waiting…</div>
    `;
    progressList.appendChild(li);

    const card = {
      li,
      fill:    li.querySelector('.progress-fill'),
      pct:     li.querySelector('.progress-card-pct'),
      elapsed: li.querySelector('.progress-card-elapsed'),
      status:  li.querySelector('.progress-card-status'),
      timerId: null,
      startTs: null,
    };
    progressCards.set(filename, card);
    return card;
  }

  function updateProgress(filename, progress, elapsed, statusText) {
    const card = progressCards.get(filename);
    if (!card) return;

    if (card.startTs === null && progress > 5) card.startTs = Date.now() - elapsed * 1000;

    card.fill.style.width  = `${progress}%`;
    card.pct.textContent   = `${progress}%`;
    card.elapsed.textContent = `${elapsed.toFixed(1)}s`;
    if (statusText) card.status.textContent = statusText;

    // Kick off a smooth client-side elapsed timer while in-progress
    if (progress < 100 && card.startTs !== null && !card.timerId) {
      card.timerId = setInterval(() => {
        const s = ((Date.now() - card.startTs) / 1000).toFixed(1);
        card.elapsed.textContent = `${s}s`;
      }, 100);
    }
  }

  function finalizeCard(filename, success, elapsed) {
    const card = progressCards.get(filename);
    if (!card) return;
    if (card.timerId) { clearInterval(card.timerId); card.timerId = null; }
    card.li.classList.add(success ? 'done' : 'error');
    card.fill.style.width  = success ? '100%' : card.fill.style.width;
    card.pct.textContent   = success ? '100%' : card.pct.textContent;
    card.elapsed.textContent = `${elapsed.toFixed(1)}s`;
    card.status.textContent  = success ? 'Complete' : 'Failed';
  }

  // ── Result cards ───────────────────────────────────────────────────────────
  function appendResultCard(filename, text, elapsed, isError = false) {
    resultsEmpty.style.display = 'none';
    completedCount++;
    resultCount.textContent = `${completedCount} result${completedCount !== 1 ? 's' : ''}`;
    resultCount.hidden = false;

    const card = document.createElement('article');
    card.className = `result-card${isError ? ' error-card' : ''}`;

    const iconPath = isError
      ? 'M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm1 15h-2v-2h2v2zm0-4h-2V7h2v6z'
      : 'M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41L9 16.17z';

    card.innerHTML = `
      <header class="result-card-header">
        <svg class="result-card-icon" width="18" height="18" viewBox="0 0 24 24">
          <path d="${iconPath}" fill="currentColor"/>
        </svg>
        <span class="result-card-filename" title="${escHtml(filename)}">${escHtml(filename)}</span>
        <span class="result-card-meta">${elapsed.toFixed(1)}s</span>
      </header>
      <div class="result-card-body">
        <pre class="result-text">${escHtml(text)}</pre>
        ${isError ? '' : '<button class="result-copy-btn" type="button">Copy text</button>'}
      </div>
    `;

    if (!isError) {
      const copyBtn = card.querySelector('.result-copy-btn');
      copyBtn.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(text);
          copyBtn.textContent = 'Copied!';
          copyBtn.classList.add('copied');
          setTimeout(() => {
            copyBtn.textContent = 'Copy text';
            copyBtn.classList.remove('copied');
          }, 2000);
        } catch {
          copyBtn.textContent = 'Copy failed';
        }
      });
    }

    resultsList.appendChild(card);
    card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  // ── Submit ─────────────────────────────────────────────────────────────────
  submitBtn.addEventListener('click', async () => {
    if (processing || queuedFiles.length === 0) return;

    processing = true;
    submitBtn.disabled = true;
    clearBtn.disabled  = true;
    completedCount = 0;

    // Reset results pane
    resultsList.innerHTML = '';
    resultsEmpty.style.display = '';
    resultCount.hidden = true;

    // Build progress cards
    progressList.innerHTML = '';
    progressCards.clear();
    progressSection.hidden = false;

    queuedFiles.forEach(f => createProgressCard(f.name));

    // Build form data
    const fd = new FormData();
    queuedFiles.forEach(f => fd.append('files', f, f.name));

    try {
      const resp = await fetch('/api/analyze', { method: 'POST', body: fd });

      if (!resp.ok || !resp.body) {
        showToast(`Server error: ${resp.status} ${resp.statusText}`, 'error');
        resetProcessingState();
        return;
      }

      const reader  = resp.body.getReader();
      const decoder = new TextDecoder();
      let   buffer  = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });

        // SSE lines are separated by double newline
        const parts = buffer.split('\n\n');
        buffer = parts.pop() ?? '';

        for (const part of parts) {
          const line = part.trim();
          if (!line.startsWith('data:')) continue;

          let evt;
          try { evt = JSON.parse(line.slice(5).trim()); }
          catch { continue; }

          handleEvent(evt);
        }
      }
    } catch (err) {
      showToast(`Connection error: ${err.message}`, 'error');
    }

    resetProcessingState();
  });

  function handleEvent(evt) {
    switch (evt.type) {
      case 'progress':
        updateProgress(evt.file, evt.progress, evt.elapsed,
          evt.progress < 100 ? 'Analyzing…' : 'Complete');
        break;

      case 'result':
        finalizeCard(evt.file, true, evt.elapsed);
        appendResultCard(evt.file, evt.text, evt.elapsed, false);
        break;

      case 'error':
        finalizeCard(evt.file, false, evt.elapsed);
        appendResultCard(evt.file, evt.error, evt.elapsed, true);
        break;

      case 'complete':
        // All files done — nothing extra needed
        break;
    }
  }

  function resetProcessingState() {
    processing = false;
    submitBtn.disabled = queuedFiles.length === 0;
    clearBtn.disabled  = queuedFiles.length === 0;
    // Stop any lingering timers
    progressCards.forEach(card => {
      if (card.timerId) { clearInterval(card.timerId); card.timerId = null; }
    });
  }

  // ── Toast notifications ────────────────────────────────────────────────────
  function showToast(msg, type = 'info') {
    const t = document.createElement('div');
    t.style.cssText = `
      position:fixed; bottom:20px; left:50%; transform:translateX(-50%);
      background:${type === 'error' ? '#a4262c' : '#0078D4'};
      color:#fff; padding:10px 20px; border-radius:6px;
      font-size:13px; box-shadow:0 4px 12px rgba(0,0,0,.2);
      z-index:9999; transition:opacity .3s;
    `;
    t.textContent = msg;
    document.body.appendChild(t);
    setTimeout(() => { t.style.opacity = '0'; setTimeout(() => t.remove(), 350); }, 3500);
  }

  // ── Utility ────────────────────────────────────────────────────────────────
  function escHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

})();
