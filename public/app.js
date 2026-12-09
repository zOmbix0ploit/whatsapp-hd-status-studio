(() => {
  const state = {
    authRequired: false,
    authenticated: false,
    whatsapp: null,
    jobs: [],
    selectedFile: null,
    activeJobId: null,
    previewUrl: null,
    ws: null,
    sse: null,
  };

  const els = {
    authModal: document.getElementById('authModal'),
    authForm: document.getElementById('authForm'),
    authPassword: document.getElementById('authPassword'),
    authError: document.getElementById('authError'),
    signOutBtn: document.getElementById('signOutBtn'),

    connectionBadge: document.getElementById('connectionBadge'),
    connectionBadgeLabel: document.getElementById('connectionBadgeLabel'),
    connectedAccountText: document.getElementById('connectedAccountText'),
    relinkBtn: document.getElementById('relinkBtn'),

    linkingPanel: document.getElementById('linkingPanel'),
    qrTabContent: document.getElementById('qrTabContent'),
    pairingTabContent: document.getElementById('pairingTabContent'),
    qrImage: document.getElementById('qrImage'),
    qrPlaceholder: document.getElementById('qrPlaceholder'),
    pairingForm: document.getElementById('pairingForm'),
    pairingPhoneInput: document.getElementById('pairingPhoneInput'),
    pairingBtn: document.getElementById('pairingBtn'),
    pairingError: document.getElementById('pairingError'),
    pairingCodeBox: document.getElementById('pairingCodeBox'),
    pairingCodeValue: document.getElementById('pairingCodeValue'),
    copyPairingBtn: document.getElementById('copyPairingBtn'),

    studioForm: document.getElementById('studioForm'),
    dropZone: document.getElementById('dropZone'),
    mediaFileInput: document.getElementById('mediaFileInput'),
    dropPrompt: document.getElementById('dropPrompt'),
    previewContainer: document.getElementById('previewContainer'),
    videoPreview: document.getElementById('videoPreview'),
    imagePreview: document.getElementById('imagePreview'),
    previewFileName: document.getElementById('previewFileName'),
    previewMetaChips: document.getElementById('previewMetaChips'),
    clearMediaBtn: document.getElementById('clearMediaBtn'),
    captionInput: document.getElementById('captionInput'),
    targetNumberField: document.getElementById('targetNumberField'),
    targetNumberInput: document.getElementById('targetNumberInput'),
    studioError: document.getElementById('studioError'),
    processBtn: document.getElementById('processBtn'),

    activeProgressCard: document.getElementById('activeProgressCard'),
    activeStageText: document.getElementById('activeStageText'),
    activePercentText: document.getElementById('activePercentText'),
    activeProgressFill: document.getElementById('activeProgressFill'),
    activeDownloadsRow: document.getElementById('activeDownloadsRow'),

    jobsCountPill: document.getElementById('jobsCountPill'),
    jobsList: document.getElementById('jobsList'),
  };

  function renderIcons() {
    if (window.lucide && typeof window.lucide.createIcons === 'function') {
      window.lucide.createIcons();
    }
  }

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB'];
    const idx = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
    const val = bytes / 1024 ** idx;
    return `${val.toFixed(idx === 0 ? 0 : 2)} ${units[idx]}`;
  }

  function formatDuration(sec) {
    if (!Number.isFinite(sec) || sec <= 0) return null;
    const mins = Math.floor(sec / 60);
    const rem = Math.round(sec % 60);
    return mins > 0 ? `${mins}m ${rem}s` : `${rem}s`;
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  async function apiFetch(url, options = {}) {
    const res = await fetch(url, {
      credentials: 'same-origin',
      ...options,
      headers: {
        ...(options.body instanceof FormData ? {} : { 'Content-Type': 'application/json' }),
        ...(options.headers || {}),
      },
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && url !== '/api/auth/login') {
      showAuthModal();
      throw new Error(data.error || 'Authentication required');
    }
    if (!res.ok) {
      throw new Error(data.error || `Request failed (${res.status})`);
    }
    return data;
  }

  function showAuthModal() {
    els.authModal.classList.remove('hidden');
    els.authPassword.focus();
  }

  function hideAuthModal() {
    els.authModal.classList.add('hidden');
    els.authError.classList.add('hidden');
    els.authPassword.value = '';
  }

  function renderWhatsAppState(wa) {
    if (!wa) return;
    state.whatsapp = wa;

    const badge = els.connectionBadge;
    badge.classList.remove('status-connected', 'status-waiting', 'status-reconnecting');

    if (wa.status === 'connected') {
      badge.classList.add('status-connected');
      els.connectionBadgeLabel.textContent = 'Connected';
      const phoneLabel = wa.user?.phone ? `+${wa.user.phone}` : 'Linked';
      const nameLabel = wa.user?.name ? `${wa.user.name} (${phoneLabel})` : phoneLabel;
      els.connectedAccountText.textContent = `Linked as ${nameLabel} — HD uploads auto-deliver here`;
      els.targetNumberInput.placeholder = `Connected: ${phoneLabel} (auto-delivers here)`;
      els.linkingPanel.classList.add('hidden');
      els.relinkBtn.disabled = false;
    } else if (wa.status === 'reconnecting' || wa.status === 'connecting') {
      badge.classList.add('status-reconnecting');
      els.connectionBadgeLabel.textContent = 'Reconnecting';
      els.connectedAccountText.textContent = wa.lastError || 'Connecting to WhatsApp servers...';
      els.linkingPanel.classList.remove('hidden');
    } else {
      badge.classList.add('status-waiting');
      els.connectionBadgeLabel.textContent = 'Waiting for Link';
      els.connectedAccountText.textContent = 'Scan QR code or request an 8-digit pairing code';
      els.linkingPanel.classList.remove('hidden');
    }

    if (wa.qrDataUrl) {
      els.qrImage.src = wa.qrDataUrl;
      els.qrImage.classList.remove('hidden');
      els.qrPlaceholder.classList.add('hidden');
    } else {
      els.qrImage.classList.add('hidden');
      els.qrPlaceholder.classList.remove('hidden');
    }

    if (wa.pairingCode) {
      els.pairingCodeValue.textContent = wa.pairingCode;
      els.pairingCodeBox.classList.remove('hidden');
    } else if (wa.status === 'connected') {
      els.pairingCodeBox.classList.add('hidden');
    }
  }

  function renderActiveJob(job) {
    if (!job || job.id !== state.activeJobId) return;

    els.activeProgressCard.classList.remove('hidden');
    els.activeStageText.textContent = job.status === 'failed'
      ? `Error: ${job.error || 'Processing failed'}`
      : job.stage || 'Processing...';
    els.activePercentText.textContent = `${job.progress || 0}%`;
    els.activeProgressFill.style.width = `${Math.min(100, Math.max(0, job.progress || 0))}%`;

    if (job.status === 'completed' && Array.isArray(job.outputs) && job.outputs.length > 0) {
      const links = job.outputs
        .filter((o) => o.downloadAvailable)
        .map(
          (o) =>
            `<a class="btn btn-ghost btn-sm" href="/api/jobs/${encodeURIComponent(job.id)}/download/${o.index}" download>` +
            `<i data-lucide="download"></i>` +
            `<span>Part ${o.index}/${job.outputs.length} (${formatBytes(o.size)})</span>` +
            `</a>`
        )
        .join('');
      els.activeDownloadsRow.innerHTML = links;
      els.activeDownloadsRow.classList.toggle('hidden', !links);
      renderIcons();
    } else {
      els.activeDownloadsRow.classList.add('hidden');
      els.activeDownloadsRow.innerHTML = '';
    }
  }

  function renderJobsList() {
    els.jobsCountPill.textContent = String(state.jobs.length);

    if (state.jobs.length === 0) {
      els.jobsList.innerHTML = `
        <div class="empty-state">
          <i data-lucide="film"></i>
          <p>No media jobs yet.</p>
          <span class="muted text-xs">Upload a file or send one to the bot on WhatsApp.</span>
        </div>`;
      renderIcons();
      return;
    }

    els.jobsList.innerHTML = state.jobs
      .map((job) => {
        const statusClass =
          job.status === 'completed'
            ? 'job-completed'
            : job.status === 'failed'
              ? 'job-failed'
              : job.status === 'processing'
                ? 'job-processing'
                : 'job-queued';

        const sizeInfo = job.optimizedSize
          ? `${formatBytes(job.originalSize)} &rarr; ${formatBytes(job.optimizedSize)}`
          : formatBytes(job.originalSize);

        const partsLabel = job.partCount > 0 ? `${job.partCount} part${job.partCount > 1 ? 's' : ''}` : job.preset;
        const sourceLabel = job.source === 'whatsapp' ? 'Bot' : 'Web';

        const downloadBtns =
          job.status === 'completed' && Array.isArray(job.outputs)
            ? job.outputs
                .filter((o) => o.downloadAvailable)
                .map(
                  (o) =>
                    `<a class="btn btn-ghost btn-sm" href="/api/jobs/${encodeURIComponent(job.id)}/download/${o.index}" download>` +
                    `<i data-lucide="download"></i><span>${job.outputs.length > 1 ? `Part ${o.index}` : 'Download'}</span>` +
                    `</a>`
                )
                .join('')
            : '';

        const miniBar =
          job.status === 'processing'
            ? `<div class="job-mini-bar"><div style="width:${job.progress || 0}%"></div></div>`
            : '';

        const errLine = job.status === 'failed' && job.error
          ? `<p class="error-text">${escapeHtml(job.error)}</p>`
          : '';

        return `
          <article class="job-item">
            <div class="job-top">
              <span class="job-name">${escapeHtml(job.fileName)}</span>
              <span class="job-badge ${statusClass}">${escapeHtml(job.status)}</span>
            </div>
            <div class="job-metrics">
              <span>${sourceLabel}</span>
              <span>&bull;</span>
              <span>${sizeInfo}</span>
              <span>&bull;</span>
              <span>${escapeHtml(partsLabel)}</span>
            </div>
            <div class="muted text-xs">${escapeHtml(job.stage || '')}</div>
            ${miniBar}
            ${errLine}
            ${downloadBtns ? `<div class="downloads-row">${downloadBtns}</div>` : ''}
          </article>`;
      })
      .join('');

    renderIcons();
  }

  function upsertJob(job) {
    const idx = state.jobs.findIndex((j) => j.id === job.id);
    if (idx === -1) {
      state.jobs.unshift(job);
    } else {
      state.jobs[idx] = job;
    }
    renderJobsList();
    renderActiveJob(job);
  }

  function handleRealtimeMessage(msg) {
    if (!msg || !msg.type) return;
    if (msg.type === 'init') {
      renderWhatsAppState(msg.data.whatsapp);
      state.jobs = Array.isArray(msg.data.jobs) ? msg.data.jobs : [];
      renderJobsList();
    } else if (msg.type === 'whatsapp:state') {
      renderWhatsAppState(msg.data);
    } else if (msg.type === 'job:update') {
      upsertJob(msg.data);
    }
  }

  function connectRealtime() {
    if (state.ws) {
      state.ws.close();
      state.ws = null;
    }
    if (state.sse) {
      state.sse.close();
      state.sse = null;
    }

    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${proto}//${window.location.host}/ws`;
    let wsOpened = false;

    try {
      const ws = new WebSocket(wsUrl);
      state.ws = ws;

      ws.addEventListener('open', () => {
        wsOpened = true;
      });

      ws.addEventListener('message', (event) => {
        try {
          handleRealtimeMessage(JSON.parse(event.data));
        } catch {
          // Ignore malformed frame
        }
      });

      ws.addEventListener('close', () => {
        if (state.ws !== ws) return;
        state.ws = null;
        if (!wsOpened) {
          connectSseFallback();
        } else {
          setTimeout(connectRealtime, 3000);
        }
      });
    } catch {
      connectSseFallback();
    }
  }

  function connectSseFallback() {
    if (state.sse) return;
    const sse = new EventSource('/api/events', { withCredentials: true });
    state.sse = sse;
    sse.onmessage = (event) => {
      try {
        handleRealtimeMessage(JSON.parse(event.data));
      } catch {
        // Ignore
      }
    };
    sse.onerror = () => {
      sse.close();
      state.sse = null;
      setTimeout(connectRealtime, 4000);
    };
  }

  function clearSelectedMedia() {
    if (state.previewUrl) {
      URL.revokeObjectURL(state.previewUrl);
      state.previewUrl = null;
    }
    state.selectedFile = null;
    els.mediaFileInput.value = '';
    els.videoPreview.src = '';
    els.imagePreview.src = '';
    els.videoPreview.classList.add('hidden');
    els.imagePreview.classList.add('hidden');
    els.previewContainer.classList.add('hidden');
    els.dropPrompt.classList.remove('hidden');
    els.previewMetaChips.innerHTML = '';
    els.processBtn.disabled = true;
    els.studioError.classList.add('hidden');
  }

  function handleSelectedFile(file) {
    if (!file) return;
    if (file.size > 300 * 1024 * 1024) {
      els.studioError.textContent = 'File exceeds 300 MB maximum limit.';
      els.studioError.classList.remove('hidden');
      return;
    }

    clearSelectedMedia();
    state.selectedFile = file;
    state.previewUrl = URL.createObjectURL(file);

    els.dropPrompt.classList.add('hidden');
    els.previewContainer.classList.remove('hidden');
    els.previewFileName.textContent = file.name;
    els.processBtn.disabled = false;

    const chips = [formatBytes(file.size)];
    const updateChips = () => {
      els.previewMetaChips.innerHTML = chips
        .map((c) => `<span class="meta-chip">${escapeHtml(c)}</span>`)
        .join('');
    };
    updateChips();

    const isVideo = file.type.startsWith('video/') || /\.(mp4|mov|mkv|webm)$/i.test(file.name);
    if (isVideo) {
      els.videoPreview.src = state.previewUrl;
      els.videoPreview.classList.remove('hidden');
      els.videoPreview.onloadedmetadata = () => {
        if (els.videoPreview.videoWidth && els.videoPreview.videoHeight) {
          chips.push(`${els.videoPreview.videoWidth}x${els.videoPreview.videoHeight}`);
        }
        const dur = formatDuration(els.videoPreview.duration);
        if (dur) chips.push(dur);
        updateChips();
      };
    } else {
      els.imagePreview.src = state.previewUrl;
      els.imagePreview.classList.remove('hidden');
      els.imagePreview.onload = () => {
        if (els.imagePreview.naturalWidth && els.imagePreview.naturalHeight) {
          chips.push(`${els.imagePreview.naturalWidth}x${els.imagePreview.naturalHeight}`);
          updateChips();
        }
      };
    }
  }

  function uploadWithProgress(formData) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', '/api/jobs/upload');
      xhr.withCredentials = true;

      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable) {
          const pct = Math.round((ev.loaded / ev.total) * 100);
          els.activeProgressCard.classList.remove('hidden');
          els.activeDownloadsRow.classList.add('hidden');
          els.activeStageText.textContent = `Uploading to studio... (${pct}%)`;
          els.activePercentText.textContent = `${pct}%`;
          els.activeProgressFill.style.width = `${pct}%`;
        }
      };

      xhr.onload = () => {
        let data = {};
        try {
          data = JSON.parse(xhr.responseText || '{}');
        } catch {
          // Ignore
        }
        if (xhr.status === 401) {
          showAuthModal();
          return reject(new Error('Authentication required'));
        }
        if (xhr.status >= 200 && xhr.status < 300) {
          return resolve(data);
        }
        return reject(new Error(data.error || `Upload failed (${xhr.status})`));
      };

      xhr.onerror = () => reject(new Error('Network error while uploading file'));
      xhr.send(formData);
    });
  }

  function setupListeners() {
    // Auth modal submit
    els.authForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      els.authError.classList.add('hidden');
      try {
        await apiFetch('/api/auth/login', {
          method: 'POST',
          body: JSON.stringify({ password: els.authPassword.value }),
        });
        state.authenticated = true;
        hideAuthModal();
        await bootstrapDashboard();
      } catch (err) {
        els.authError.textContent = err.message;
        els.authError.classList.remove('hidden');
      }
    });

    els.signOutBtn.addEventListener('click', async () => {
      await apiFetch('/api/auth/logout', { method: 'POST' }).catch(() => {});
      state.authenticated = false;
      state.ws?.close();
      state.sse?.close();
      showAuthModal();
    });

    // Linking tabs
    document.querySelectorAll('[data-link-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = btn.getAttribute('data-link-tab');
        document.querySelectorAll('[data-link-tab]').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        els.qrTabContent.classList.toggle('hidden', target !== 'qr');
        els.pairingTabContent.classList.toggle('hidden', target !== 'pairing');
      });
    });

    // Pairing code request
    els.pairingForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      els.pairingError.classList.add('hidden');
      els.pairingBtn.disabled = true;
      try {
        const { code } = await apiFetch('/api/whatsapp/pairing-code', {
          method: 'POST',
          body: JSON.stringify({ phoneNumber: els.pairingPhoneInput.value }),
        });
        els.pairingCodeValue.textContent = code;
        els.pairingCodeBox.classList.remove('hidden');
      } catch (err) {
        els.pairingError.textContent = err.message;
        els.pairingError.classList.remove('hidden');
      } finally {
        els.pairingBtn.disabled = false;
      }
    });

    els.copyPairingBtn.addEventListener('click', async () => {
      const raw = els.pairingCodeValue.textContent.replace(/-/g, '').trim();
      await navigator.clipboard.writeText(raw).catch(() => {});
      els.copyPairingBtn.querySelector('span').textContent = 'Copied';
      setTimeout(() => {
        els.copyPairingBtn.querySelector('span').textContent = 'Copy';
      }, 1600);
    });

    // Relink / Logout WhatsApp
    els.relinkBtn.addEventListener('click', async () => {
      if (!window.confirm('Disconnect current WhatsApp session and generate a new QR/Pairing link?')) {
        return;
      }
      els.relinkBtn.disabled = true;
      try {
        await apiFetch('/api/whatsapp/logout', { method: 'POST' });
      } catch (err) {
        alert(err.message);
      } finally {
        els.relinkBtn.disabled = false;
      }
    });

    // Dropzone & file input
    els.dropZone.addEventListener('click', (e) => {
      if (e.target.closest('#clearMediaBtn') || e.target.closest('video')) return;
      els.mediaFileInput.click();
    });

    els.dropZone.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        els.mediaFileInput.click();
      }
    });

    els.dropZone.addEventListener('dragover', (e) => {
      e.preventDefault();
      els.dropZone.classList.add('drag-over');
    });

    els.dropZone.addEventListener('dragleave', () => {
      els.dropZone.classList.remove('drag-over');
    });

    els.dropZone.addEventListener('drop', (e) => {
      e.preventDefault();
      els.dropZone.classList.remove('drag-over');
      const file = e.dataTransfer?.files?.[0];
      if (file) handleSelectedFile(file);
    });

    els.mediaFileInput.addEventListener('change', () => {
      const file = els.mediaFileInput.files?.[0];
      if (file) handleSelectedFile(file);
    });

    els.clearMediaBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      clearSelectedMedia();
    });

    // Toggle target number input visibility based on delivery mode
    document.querySelectorAll('input[name="deliveryMode"]').forEach((radio) => {
      radio.addEventListener('change', () => {
        els.targetNumberField.classList.toggle('hidden', radio.value !== 'chat');
      });
    });

    // Submit optimization job
    els.studioForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!state.selectedFile) return;

      els.studioError.classList.add('hidden');
      els.processBtn.disabled = true;

      const formData = new FormData();
      formData.append('media', state.selectedFile);
      formData.append('preset', document.querySelector('input[name="preset"]:checked').value);
      formData.append('deliveryMode', document.querySelector('input[name="deliveryMode"]:checked').value);
      formData.append('caption', els.captionInput.value.trim());
      formData.append('targetNumber', els.targetNumberInput.value.trim());

      try {
        const res = await uploadWithProgress(formData);
        if (res.job) {
          state.activeJobId = res.job.id;
          upsertJob(res.job);
        }
      } catch (err) {
        els.studioError.textContent = err.message;
        els.studioError.classList.remove('hidden');
        els.activeProgressCard.classList.add('hidden');
      } finally {
        els.processBtn.disabled = !state.selectedFile;
      }
    });
  }

  async function bootstrapDashboard() {
    const data = await apiFetch('/api/status');
    renderWhatsAppState(data.whatsapp);
    state.jobs = Array.isArray(data.jobs) ? data.jobs : [];
    renderJobsList();
    connectRealtime();
  }

  async function init() {
    renderIcons();
    setupListeners();

    try {
      const auth = await apiFetch('/api/auth/status');
      state.authRequired = auth.authRequired;
      state.authenticated = auth.authenticated;
      els.signOutBtn.classList.toggle('hidden', !auth.authRequired);

      if (auth.authRequired && !auth.authenticated) {
        showAuthModal();
      } else {
        await bootstrapDashboard();
      }
    } catch (err) {
      els.connectedAccountText.textContent = err.message;
    }
  }

  init();
})();
