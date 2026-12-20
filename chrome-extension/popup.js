// proxy-chain/chrome-extension/popup.js

document.addEventListener('DOMContentLoaded', () => {
  // Main view elements
  const mainView = document.getElementById('main-view');
  const pasteProxyUrlInput = document.getElementById('paste-proxy-url');
  const editingProxyIndexInput = document.getElementById('editing-proxy-index'); // Hidden input
  const proxyNameInput = document.getElementById('proxy-name');
  const proxyTypeSelect = document.getElementById('proxy-type');
  const proxyHostInput = document.getElementById('proxy-host');
  const proxyPortInput = document.getElementById('proxy-port');
  const proxyUsernameInput = document.getElementById('proxy-username');
  const proxyPasswordInput = document.getElementById('proxy-password');

  // Action buttons
  const connectBtn = document.getElementById('connect-btn');
  const saveAsNewBtn = document.getElementById('save-as-new-btn');
  const deleteSelectedBtn = document.getElementById('delete-selected-btn');
  const connectCurrentSiteBtn = document.getElementById('connect-current-site-btn');
  const currentSiteDomainSpan = document.getElementById('current-site-domain');

  // Proxy list
  const proxyListEl = document.getElementById('proxy-list');

  // Status display
  const nodeAppStatusSpan = document.getElementById('node-app-status');
  const chromeProxyStatusSpan = document.getElementById('chrome-proxy-status');
  const currentUpstreamSpan = document.getElementById('current-upstream'); // Displays Node's reported upstream

  // Settings view elements
  const settingsView = document.getElementById('settings-view');
  const settingsBtn = document.getElementById('settings-btn');
  const backToMainIconBtn = document.getElementById('back-to-main-icon-btn'); // New back icon button
  const bypassListTextarea = document.getElementById('bypass-list-textarea'); // New textarea
  const clearBypassListBtn = document.getElementById('clear-bypass-list-btn');

  // --- Sync Settings Management ---
  const syncToggle = document.getElementById('sync-toggle');
  const syncStatusText = document.getElementById('sync-status-text');
  const syncStorageUsage = document.getElementById('sync-storage-usage');
  
  let displayedNodeUpstreamUrl = null; // Stores the upstream URL as reported by Node.js app's /status
  let configuredProxyUrlInPopup = null; // Stores the URL the popup believes it has configured
  let isInitialLoad = true; // Flag to help with initial sync
  let selectedProxyIndex = -1; // Currently selected index in the proxy list
  let currentProxies = []; // Cached list of proxies currently rendered
  let lastSavedProxiesSnapshot = null; // Used to avoid clobbering UI on own storage writes
  let proxyWriteQueue = Promise.resolve(); // Serializes storage writes to prevent race conditions
  let dragState = null; // Active pointer drag state
  let autoScrollFrameId = null; // Active auto-scroll animation frame ID
  let currentSiteDomain = null; // Current active tab HTTP(S) domain for site-specific mode
  let lastSavedBypassListSnapshot = null; // Avoid redundant background re-apply calls

  function enqueueProxyOp(fn) {
    const run = proxyWriteQueue.then(fn, fn);
    proxyWriteQueue = run.catch(() => {});
    return run;
  }

  function showUIMessage(message, type = 'info') {
    // alert(message); // Alerts removed as per user request
    console.log(`UI Message (${type}): ${message}`);
  }

  // Function to get the active storage based on sync setting
  async function getActiveStorage() {
    const syncEnabled = await getSyncSettings();
    return syncEnabled ? chrome.storage.sync : chrome.storage.local;
  }

  async function getSavedProxies() {
    const storage = await getActiveStorage();
    return new Promise((resolve) => {
      storage.get({ savedProxies: [] }, (result) => {
        resolve(Array.isArray(result.savedProxies) ? result.savedProxies : []);
      });
    });
  }

  function getSyncItemByteSize(key, value) {
    return new TextEncoder().encode(key + JSON.stringify(value)).length;
  }

  function isValidPort(port) {
    return Number.isInteger(port) && port >= 1 && port <= 65535;
  }

  function safeDecodeURIComponent(value) {
    if (!value) return '';
    try {
      return decodeURIComponent(value);
    } catch (_) {
      return value;
    }
  }

  async function saveProxies(proxies) {
    const storage = await getActiveStorage();
    
    return new Promise((resolve, reject) => {
      try {
        const isSyncStorage = (storage === chrome.storage.sync);
        const perItemQuota = (chrome.storage.sync && chrome.storage.sync.QUOTA_BYTES_PER_ITEM) || 8192;
        const itemByteSize = getSyncItemByteSize('savedProxies', proxies);

        if (isSyncStorage && itemByteSize > perItemQuota) {
          const msg = `Proxy list exceeds Chrome Sync per-item limit (${itemByteSize}/${perItemQuota} bytes). Disable Browser Sync in Settings to store more proxies.`;
          console.warn(msg);
          showUIMessage(msg, 'warning');
          reject(new Error(msg));
          return;
        }
        
        lastSavedProxiesSnapshot = JSON.stringify(proxies);
        storage.set({ savedProxies: proxies }, () => {
          if (chrome.runtime.lastError) {
            console.error("Error saving to storage:", chrome.runtime.lastError);
            reject(chrome.runtime.lastError);
          } else {
            resolve();
          }
        });
      } catch (err) {
        console.error("Error preparing data for storage:", err);
        reject(err);
      }
    });
  }

  function buildProxyUrl(proxy) {
    if (!proxy) {
      console.error('NULL proxy object for URL building');
      return null;
    }
    
    // Special case for empty proxies that don't have a host yet
    if (!proxy.host || proxy.host.trim() === '') {
      // Return null for empty proxies, but don't log an error as this is expected for new entries
      return null;
    }
    
    if (!proxy.type || proxy.port === undefined || proxy.port === null) {
      console.error('Invalid proxy object for URL building:', proxy);
      return null;
    }
    
    // Validate port strictly within 1..65535
    const portStr = String(proxy.port).trim();
    const port = /^\d+$/.test(portStr) ? Number(portStr) : NaN;
    if (!isValidPort(port)) {
      console.error('Invalid port in proxy config:', proxy.port);
      return null;
    }
    
    let authString = '';
    if (proxy.username) { // Only add if username exists
      authString = `${encodeURIComponent(proxy.username)}`;
      if (proxy.password) {
        authString += `:${encodeURIComponent(proxy.password)}`;
      }
      authString += '@';
    }
    return `${proxy.type.toLowerCase()}://${authString}${proxy.host.trim()}:${port}`;
  }

  function parseProxyUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return null;
    const url = rawUrl.trim();
    if (!url) return null;
    let parsed = null;

    // Regex expects a scheme. Host part adjusted: [^:\/@]+
    const regexWithScheme = /^(?<type>https?|socks(?:4|5)?):\/\/(?:(?<username>[^:@\/]+)(?::(?<password>[^@\/]*))?@)?(?<host>[^:\/@]+)(?::(?<port>\d+))?\/?$/i;
    
    let match = url.match(regexWithScheme);
    let typeFromMatch = null;

    if (match && match.groups) {
        typeFromMatch = match.groups.type;
    } else if (!url.includes("://")) {
        // If no scheme detected and original parse failed, try prepending socks5://
        const tempUrl = "socks5://" + url;
        match = tempUrl.match(regexWithScheme);
        if (match && match.groups) {
            typeFromMatch = 'socks5'; // Force type if successfully parsed with prepended socks5
        }
    }

    if (match && match.groups) {
        // Use group names directly if they exist, otherwise they'll be undefined
        const groupUsername = match.groups.username;
        const groupPassword = match.groups.password;
        const groupHost = match.groups.host;
        const groupPort = match.groups.port;

        // Basic validation: Host must exist from the regex match
        if (!groupHost) return null;

        let parsedType = typeFromMatch ? typeFromMatch.toLowerCase() : 'socks5';
        if (parsedType === 'socks') parsedType = 'socks5';
        // We don't explicitly support socks4 in the UI type dropdown, so default to socks5 or keep http/s
        if (parsedType === 'socks4') parsedType = 'socks5';

        const parsedPort = groupPort
          ? Number(groupPort)
          : (parsedType === 'http' ? 80 : parsedType === 'https' ? 443 : 1080);
        if (!isValidPort(parsedPort)) return null;

        parsed = {
            type: parsedType,
            host: groupHost,
            port: parsedPort,
            username: safeDecodeURIComponent(groupUsername),
            password: safeDecodeURIComponent(groupPassword),
            name: groupHost, // Default name to host
        };
    } else {
        return null; // Explicitly return null if no successful match
    }
    
    return parsed;
  }

  pasteProxyUrlInput.addEventListener('input', async (event) => {
    const pastedUrl = event.target.value;
    const parsed = parseProxyUrl(pastedUrl);
    if (parsed) {
      proxyNameInput.value = parsed.name; 
      proxyTypeSelect.value = parsed.type;
      proxyHostInput.value = parsed.host;
      proxyPortInput.value = parsed.port;
      proxyUsernameInput.value = parsed.username;
      proxyPasswordInput.value = parsed.password;
      
      // Auto-save the parsed proxy data
      await autoSaveProxy();
    } else if (pastedUrl.trim() !== '') {
      // Failure alert removed as per request
    }
    updateConnectButtonState(); // Update button state after paste/parse attempt
  });

  const formInputs = [
    proxyNameInput,
    proxyTypeSelect,
    proxyHostInput,
    proxyPortInput,
    proxyUsernameInput,
    proxyPasswordInput,
  ];

  function clearPendingAutoSaveTimers() {
    formInputs.forEach((input) => {
      clearTimeout(input.saveTimeout);
    });
  }

  function formatProxyLabel(proxy) {
    const hostDisplay = proxy.host || '[empty]';
    const portDisplay = proxy.port || '0';
    return `${proxy.name} (${proxy.type}://${hostDisplay}:${portDisplay})`;
  }

  function createDragHandleSvg() {
    const svgNS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('width', '10');
    svg.setAttribute('height', '14');
    svg.setAttribute('viewBox', '0 0 10 14');
    svg.setAttribute('fill', 'currentColor');
    const dots = [
      [3, 3], [7, 3],
      [3, 7], [7, 7],
      [3, 11], [7, 11],
    ];
    dots.forEach(([cx, cy]) => {
      const circle = document.createElementNS(svgNS, 'circle');
      circle.setAttribute('cx', String(cx));
      circle.setAttribute('cy', String(cy));
      circle.setAttribute('r', '1.15');
      svg.appendChild(circle);
    });
    return svg;
  }

  function clearForm() {
    clearPendingAutoSaveTimers();
    pasteProxyUrlInput.value = '';
    editingProxyIndexInput.value = '-1';
    proxyNameInput.value = '';
    proxyTypeSelect.value = 'socks5';
    proxyHostInput.value = '';
    proxyPortInput.value = '';
    proxyUsernameInput.value = '';
    proxyPasswordInput.value = '';
    if (currentProxies.length === 0) {
      selectedProxyIndex = -1;
    }
    deleteSelectedBtn.disabled = (selectedProxyIndex < 0 || currentProxies.length === 0);
    updateConnectButtonState();
  }

  function loadProxyIntoForm(index, proxies = currentProxies) {
    clearPendingAutoSaveTimers();
    const proxy = proxies[index];
    if (proxy) {
      editingProxyIndexInput.value = index.toString();
      proxyNameInput.value = proxy.name;
      proxyTypeSelect.value = proxy.type;
      proxyHostInput.value = proxy.host;
      proxyPortInput.value = proxy.port;
      proxyUsernameInput.value = proxy.username || '';
      proxyPasswordInput.value = proxy.password || '';

      // Also update the full proxy URL field
      const fullUrl = buildProxyUrl(proxy);
      pasteProxyUrlInput.value = fullUrl || '';

      deleteSelectedBtn.disabled = false;
      updateConnectButtonState();
    } else {
      clearForm();
    }
  }

  function renderProxyList(proxies, indexToSelect = selectedProxyIndex, { scrollSelected = false } = {}) {
    if (dragState) {
      cleanupDrag();
    }
    currentProxies = Array.isArray(proxies) ? proxies.slice() : [];
    const prevScrollTop = proxyListEl.scrollTop;

    if (indexToSelect >= 0 && indexToSelect < currentProxies.length) {
      selectedProxyIndex = indexToSelect;
    } else {
      selectedProxyIndex = -1;
    }

    proxyListEl.textContent = '';

    if (currentProxies.length === 0) {
      const emptyEl = document.createElement('div');
      emptyEl.className = 'proxy-list-empty';
      emptyEl.textContent = 'No saved proxies';
      proxyListEl.appendChild(emptyEl);
      deleteSelectedBtn.disabled = true;
      return;
    }

    let selectedItemEl = null;
    currentProxies.forEach((proxy, index) => {
      const item = document.createElement('div');
      item.className = 'proxy-list-item';
      item.setAttribute('role', 'option');
      item.dataset.index = index.toString();

      const isSelected = (index === selectedProxyIndex);
      item.setAttribute('aria-selected', isSelected ? 'true' : 'false');
      if (isSelected) {
        item.classList.add('selected');
        selectedItemEl = item;
      }

      const handle = document.createElement('span');
      handle.className = 'drag-handle';
      handle.setAttribute('aria-hidden', 'true');
      handle.title = 'Drag to reorder';
      handle.appendChild(createDragHandleSvg());

      const textSpan = document.createElement('span');
      textSpan.className = 'proxy-item-text';
      const proxyText = formatProxyLabel(proxy);
      textSpan.textContent = proxyText;
      item.title = proxyText;

      item.appendChild(handle);
      item.appendChild(textSpan);
      proxyListEl.appendChild(item);
    });

    const indicator = document.createElement('span');
    indicator.className = 'drop-indicator';
    proxyListEl.appendChild(indicator);

    proxyListEl.scrollTop = prevScrollTop;
    if (scrollSelected && selectedItemEl) {
      selectedItemEl.scrollIntoView({ block: 'nearest' });
    }
    deleteSelectedBtn.disabled = (selectedProxyIndex < 0);
  }

  async function selectProxyByIndex(index, { updateForm = true, scrollIntoView = false } = {}) {
    await proxyWriteQueue;
    const proxies = await getSavedProxies();
    if (proxies.length === 0 || index < 0 || index >= proxies.length) {
      renderProxyList(proxies, -1);
      clearForm();
      return;
    }

    renderProxyList(proxies, index, { scrollSelected: scrollIntoView });
    if (updateForm) {
      loadProxyIntoForm(index, proxies);
    } else {
      editingProxyIndexInput.value = index.toString();
      deleteSelectedBtn.disabled = false;
      updateConnectButtonState();
    }
  }

  // Modified to accept a preferred proxy URL to select and a flag to skip form update
  async function populateProxyList(preferredProxyUrl = null, skipFormUpdate = false) {
    const proxies = await getSavedProxies();
    let preferredIndex = -1;

    if (preferredProxyUrl) {
      preferredIndex = proxies.findIndex((proxy) => proxy && buildProxyUrl(proxy) === preferredProxyUrl);
    }

    if (proxies.length > 0) {
      let targetIndex;
      if (preferredIndex !== -1) {
        targetIndex = preferredIndex;
      } else if (selectedProxyIndex >= 0 && selectedProxyIndex < proxies.length) {
        targetIndex = selectedProxyIndex;
      } else {
        targetIndex = 0;
      }

      renderProxyList(proxies, targetIndex, { scrollSelected: preferredIndex !== -1 });
      if (!skipFormUpdate) {
        loadProxyIntoForm(targetIndex, proxies);
      } else {
        editingProxyIndexInput.value = targetIndex.toString();
        deleteSelectedBtn.disabled = false;
        updateConnectButtonState();
      }
    } else {
      renderProxyList([], -1);
      clearForm(); // This will also call updateConnectButtonState
    }
  }

  function remapIndexAfterMove(index, fromIndex, toIndex) {
    if (index < 0) return index;
    if (index === fromIndex) return toIndex;
    if (fromIndex < index && toIndex >= index) return index - 1;
    if (fromIndex > index && toIndex <= index) return index + 1;
    return index;
  }

  function reorderProxy(fromIndex, toIndex) {
    if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0) return Promise.resolve();

    return enqueueProxyOp(async () => {
      try {
        const proxies = await getSavedProxies();
        if (fromIndex >= proxies.length || toIndex >= proxies.length) return;

        const [movedProxy] = proxies.splice(fromIndex, 1);
        proxies.splice(toIndex, 0, movedProxy);

        await saveProxies(proxies);

        const nextSelectedIndex = remapIndexAfterMove(selectedProxyIndex, fromIndex, toIndex);
        const currentEditIndex = parseInt(editingProxyIndexInput.value, 10);
        if (!isNaN(currentEditIndex) && currentEditIndex >= 0) {
          editingProxyIndexInput.value = remapIndexAfterMove(currentEditIndex, fromIndex, toIndex).toString();
        }

        renderProxyList(proxies, nextSelectedIndex);
        showUIMessage('Proxy order updated.', 'info');
      } catch (error) {
        console.error('Error reordering proxy:', error);
        showUIMessage('Failed to save proxy order.', 'error');
      }
    });
  }

  // --- Drag and Drop Reordering for Proxy List ---
  const DRAG_THRESHOLD = 5;
  let suppressNextClick = false;

  function ensureDropIndicator() {
    let indicator = proxyListEl.querySelector('.drop-indicator');
    if (!indicator) {
      indicator = document.createElement('span');
      indicator.className = 'drop-indicator';
      proxyListEl.appendChild(indicator);
    }
    return indicator;
  }

  function computeInsertIndex(clientY) {
    const items = Array.from(proxyListEl.querySelectorAll('.proxy-list-item'));
    for (let i = 0; i < items.length; i++) {
      const rect = items[i].getBoundingClientRect();
      const midY = rect.top + rect.height / 2;
      if (clientY < midY) {
        return i;
      }
    }
    return items.length;
  }

  function updateDragVisuals(clientY) {
    if (!dragState || !dragState.isDragging) return;

    const listRect = proxyListEl.getBoundingClientRect();
    const ghostHeight = dragState.ghostEl.offsetHeight || dragState.itemRect.height;
    const rawTop = clientY - dragState.pointerOffsetY;
    const clampedTop = Math.max(
      listRect.top - 8,
      Math.min(rawTop, listRect.bottom - ghostHeight + 8)
    );
    dragState.ghostEl.style.top = `${clampedTop}px`;

    const items = Array.from(proxyListEl.querySelectorAll('.proxy-list-item'));
    const insertIndex = computeInsertIndex(clientY);
    dragState.insertIndex = insertIndex;

    const indicator = dragState.indicatorEl;
    const isNoOp = (insertIndex === dragState.fromIndex || insertIndex === dragState.fromIndex + 1);
    if (isNoOp || items.length === 0) {
      indicator.style.display = 'none';
      return;
    }

    let topPos = 0;
    if (insertIndex < items.length) {
      topPos = Math.max(0, items[insertIndex].offsetTop - 1);
    } else {
      const lastItem = items[items.length - 1];
      topPos = lastItem.offsetTop + lastItem.offsetHeight - 2;
    }
    indicator.style.top = `${topPos}px`;
    indicator.style.display = 'block';
  }

  function runAutoScroll() {
    if (!dragState || !dragState.isDragging) {
      autoScrollFrameId = null;
      return;
    }

    const listRect = proxyListEl.getBoundingClientRect();
    const edgeZone = 28;
    const maxSpeed = 7;
    let delta = 0;

    if (dragState.lastClientY < listRect.top + edgeZone) {
      const ratio = Math.min(1, (listRect.top + edgeZone - dragState.lastClientY) / edgeZone);
      delta = -Math.ceil(ratio * maxSpeed);
    } else if (dragState.lastClientY > listRect.bottom - edgeZone) {
      const ratio = Math.min(1, (dragState.lastClientY - (listRect.bottom - edgeZone)) / edgeZone);
      delta = Math.ceil(ratio * maxSpeed);
    }

    if (delta !== 0) {
      const prevScrollTop = proxyListEl.scrollTop;
      proxyListEl.scrollTop += delta;
      if (proxyListEl.scrollTop !== prevScrollTop) {
        updateDragVisuals(dragState.lastClientY);
      }
    }

    autoScrollFrameId = requestAnimationFrame(runAutoScroll);
  }

  function cleanupDrag() {
    if (autoScrollFrameId !== null) {
      cancelAnimationFrame(autoScrollFrameId);
      autoScrollFrameId = null;
    }
    window.removeEventListener('pointermove', onWindowPointerMove);
    window.removeEventListener('pointerup', onWindowPointerUp);
    window.removeEventListener('pointercancel', onWindowPointerCancel);
    window.removeEventListener('keydown', onDragKeyDown);
    window.removeEventListener('blur', onWindowPointerCancel);

    if (dragState) {
      try {
        if (proxyListEl.hasPointerCapture(dragState.pointerId)) {
          proxyListEl.releasePointerCapture(dragState.pointerId);
        }
      } catch (_) {}
      if (dragState.sourceEl) {
        dragState.sourceEl.classList.remove('dragging');
      }
      if (dragState.ghostEl && dragState.ghostEl.parentNode) {
        dragState.ghostEl.parentNode.removeChild(dragState.ghostEl);
      }
      if (dragState.indicatorEl) {
        dragState.indicatorEl.style.display = 'none';
      }
    }
    document.body.classList.remove('is-dragging');
    dragState = null;
  }

  function onDragKeyDown(e) {
    if (e.key === 'Escape') {
      e.preventDefault();
      cleanupDrag();
    }
  }

  function onWindowPointerCancel() {
    cleanupDrag();
  }

  function onWindowPointerMove(e) {
    if (!dragState || e.pointerId !== dragState.pointerId) return;
    dragState.lastClientY = e.clientY;

    if (!dragState.isDragging) {
      const dx = e.clientX - dragState.startX;
      const dy = e.clientY - dragState.startY;
      if (Math.hypot(dx, dy) < DRAG_THRESHOLD) {
        return;
      }

      dragState.isDragging = true;
      dragState.sourceEl.classList.add('dragging');
      document.body.classList.add('is-dragging');
      try {
        proxyListEl.setPointerCapture(e.pointerId);
      } catch (_) {}

      const ghost = document.createElement('div');
      ghost.className = 'proxy-drag-ghost';
      if (dragState.sourceEl.classList.contains('selected')) {
        ghost.classList.add('selected');
      }
      const handleClone = document.createElement('span');
      handleClone.className = 'drag-handle';
      handleClone.appendChild(createDragHandleSvg());
      const textClone = document.createElement('span');
      textClone.className = 'proxy-item-text';
      textClone.textContent = dragState.sourceEl.querySelector('.proxy-item-text')?.textContent || '';
      ghost.appendChild(handleClone);
      ghost.appendChild(textClone);

      ghost.style.left = `${dragState.itemRect.left}px`;
      ghost.style.width = `${dragState.itemRect.width}px`;
      ghost.style.top = `${dragState.itemRect.top}px`;
      document.body.appendChild(ghost);

      dragState.ghostEl = ghost;
      dragState.indicatorEl = ensureDropIndicator();
      autoScrollFrameId = requestAnimationFrame(runAutoScroll);
    }

    e.preventDefault();
    updateDragVisuals(e.clientY);
  }

  async function onWindowPointerUp(e) {
    if (!dragState || e.pointerId !== dragState.pointerId) return;

    const wasDragging = dragState.isDragging;
    const fromIndex = dragState.fromIndex;
    const insertIndex = dragState.insertIndex;

    cleanupDrag();

    suppressNextClick = true;
    setTimeout(() => {
      suppressNextClick = false;
    }, 0);

    if (wasDragging) {
      if (insertIndex !== null && insertIndex !== fromIndex && insertIndex !== fromIndex + 1) {
        const toIndex = insertIndex > fromIndex ? insertIndex - 1 : insertIndex;
        await reorderProxy(fromIndex, toIndex);
      }
    } else {
      proxyListEl.focus({ preventScroll: true });
      await selectProxyByIndex(fromIndex, { updateForm: true });
    }
  }

  proxyListEl.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const item = e.target.closest('.proxy-list-item');
    if (!item || !proxyListEl.contains(item)) return;

    const index = parseInt(item.dataset.index, 10);
    if (isNaN(index)) return;

    // If only 1 item, skip drag tracking and let click handle selection
    if (currentProxies.length <= 1) return;

    const itemRect = item.getBoundingClientRect();
    dragState = {
      pointerId: e.pointerId,
      fromIndex: index,
      sourceEl: item,
      itemRect,
      startX: e.clientX,
      startY: e.clientY,
      lastClientY: e.clientY,
      pointerOffsetY: e.clientY - itemRect.top,
      isDragging: false,
      insertIndex: null,
      ghostEl: null,
      indicatorEl: null,
    };

    window.addEventListener('pointermove', onWindowPointerMove);
    window.addEventListener('pointerup', onWindowPointerUp);
    window.addEventListener('pointercancel', onWindowPointerCancel);
    window.addEventListener('keydown', onDragKeyDown);
    window.addEventListener('blur', onWindowPointerCancel);
  });

  proxyListEl.addEventListener('click', async (e) => {
    if (suppressNextClick) return;
    const item = e.target.closest('.proxy-list-item');
    if (!item || !proxyListEl.contains(item)) return;
    const index = parseInt(item.dataset.index, 10);
    if (isNaN(index)) return;
    proxyListEl.focus({ preventScroll: true });
    await selectProxyByIndex(index, { updateForm: true });
  });

  proxyListEl.addEventListener('keydown', async (e) => {
    if (currentProxies.length === 0) return;

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (e.altKey && selectedProxyIndex >= 0 && selectedProxyIndex < currentProxies.length - 1) {
        await reorderProxy(selectedProxyIndex, selectedProxyIndex + 1);
        const selectedEl = proxyListEl.querySelector('.proxy-list-item.selected');
        if (selectedEl) selectedEl.scrollIntoView({ block: 'nearest' });
      } else {
        const nextIndex = Math.min(currentProxies.length - 1, selectedProxyIndex + 1);
        if (nextIndex !== selectedProxyIndex) {
          await selectProxyByIndex(nextIndex, { updateForm: true, scrollIntoView: true });
        }
      }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (e.altKey && selectedProxyIndex > 0) {
        await reorderProxy(selectedProxyIndex, selectedProxyIndex - 1);
        const selectedEl = proxyListEl.querySelector('.proxy-list-item.selected');
        if (selectedEl) selectedEl.scrollIntoView({ block: 'nearest' });
      } else {
        const prevIndex = Math.max(0, selectedProxyIndex - 1);
        if (prevIndex !== selectedProxyIndex) {
          await selectProxyByIndex(prevIndex, { updateForm: true, scrollIntoView: true });
        }
      }
    } else if (e.key === 'Home') {
      e.preventDefault();
      await selectProxyByIndex(0, { updateForm: true, scrollIntoView: true });
    } else if (e.key === 'End') {
      e.preventDefault();
      await selectProxyByIndex(currentProxies.length - 1, { updateForm: true, scrollIntoView: true });
    }
  });

  function updateConnectButtonState() {
    const currentFormData = getCurrentFormData();
    connectBtn.disabled = !currentFormData;
    connectCurrentSiteBtn.disabled = !currentFormData || !currentSiteDomain;

    if (configuredProxyUrlInPopup && currentFormData) {
      const formProxyUrl = buildProxyUrl(currentFormData);
      // If formProxyUrl is null (e.g., for empty proxy), treat it as different from configured
      if (formProxyUrl && formProxyUrl === configuredProxyUrlInPopup) {
        connectBtn.textContent = "Disconnect";
        connectBtn.dataset.action = "disconnect_selected";
        connectBtn.classList.remove('primary-action');
        connectBtn.classList.add('disconnect-button');
      } else {
        connectBtn.textContent = "Connect";
        connectBtn.dataset.action = "connect_selected";
        connectBtn.classList.remove('disconnect-button');
        connectBtn.classList.add('primary-action');
      }
    } else { // configuredProxyUrlInPopup is null (or form invalid)
      connectBtn.textContent = "Connect";
      connectBtn.dataset.action = "connect_selected";
      connectBtn.classList.remove('disconnect-button');
      connectBtn.classList.add('primary-action');
    }
  }

  // Add event listeners to form inputs to update connect button state dynamically
  formInputs.forEach(input => {
    input.addEventListener('input', updateConnectButtonState);
  });

  async function updateStatusDisplay() {
    // Fetch Node App Status
    chrome.runtime.sendMessage({ action: "getNodeAppStatus" }, (response) => {
      if (chrome.runtime.lastError) {
        nodeAppStatusSpan.textContent = 'Error: BG script.';
        console.error("getNodeAppStatus error:", chrome.runtime.lastError.message);
        displayedNodeUpstreamUrl = null;
        currentUpstreamSpan.textContent = '-';
        if (isInitialLoad) { // On initial load, if error, assume disconnected
            configuredProxyUrlInPopup = null;
        }
        updateConnectButtonState(); // Update button based on (possibly now null) configuredProxyUrlInPopup
        return;
      }

      if (response && response.success) {
        nodeAppStatusSpan.textContent = response.running ? `Online` : 'Offline/Error';
        displayedNodeUpstreamUrl = response.upstreamProxyUrl || null;
        currentUpstreamSpan.textContent = displayedNodeUpstreamUrl || '-';
        if (response.running && response.listeningAddress) {
          nodeAppStatusSpan.textContent += ` (Relay: ${response.listeningAddress})`;
        }
        
        if (isInitialLoad) { // Sync on initial load
            configuredProxyUrlInPopup = (response.running && displayedNodeUpstreamUrl) ? displayedNodeUpstreamUrl : null;
        }
      } else {
        nodeAppStatusSpan.textContent = `Offline: ${response ? response.message : 'Unknown'}`;
        displayedNodeUpstreamUrl = null;
        currentUpstreamSpan.textContent = '-';
        if (isInitialLoad) { // On initial load, if offline, assume disconnected
            configuredProxyUrlInPopup = null;
        }
      }
      // console.log('[Popup] updateStatusDisplay: Node App Response:', response);
      // console.log('[Popup] updateStatusDisplay: displayedNodeUpstreamUrl set to:', displayedNodeUpstreamUrl);
      // console.log('[Popup] updateStatusDisplay: (during initialLoad?',isInitialLoad,') configuredProxyUrlInPopup set to:', configuredProxyUrlInPopup);
      updateConnectButtonState();
    });

    // Fetch Chrome Proxy Status (remains largely the same, updates its own span)
    chrome.runtime.sendMessage({ action: "getChromeProxyStatus" }, (response) => {
      if (chrome.runtime.lastError) {
        chromeProxyStatusSpan.textContent = 'Error';
        console.error("getChromeProxyStatus error:", chrome.runtime.lastError.message);
        return;
      }
      chromeProxyStatusSpan.textContent = (response && response.status === 'success') ? response.proxyStatus : 'Error';
    });
  }

  function getCurrentFormData() {
    const name = proxyNameInput.value.trim();
    const type = proxyTypeSelect.value;
    const host = proxyHostInput.value.trim();
    const portStr = proxyPortInput.value.trim();
    const port = /^\d+$/.test(portStr) ? Number(portStr) : NaN;
    const username = proxyUsernameInput.value.trim();
    const password = proxyPasswordInput.value; // Don't trim

    if (!name || !host || !isValidPort(port)) {
      // No UI message here as button state will reflect this
      return null;
    }
    return { name, type, host, port, username, password };
  }

  // Add auto-save event listeners to all input fields
  formInputs.forEach(input => {
    input.addEventListener('change', () => {
      clearTimeout(input.saveTimeout);
      autoSaveProxy();
    });
    input.addEventListener('input', () => {
      // Small delay to avoid too frequent saves while typing
      clearTimeout(input.saveTimeout);
      input.saveTimeout = setTimeout(autoSaveProxy, 500);
    });
  });

  function autoSaveProxy() {
    const proxyData = getCurrentFormData();
    if (!proxyData) return Promise.resolve(); // Don't save if data is invalid

    // Capture editIndex synchronously before awaiting storage
    const editIndex = parseInt(editingProxyIndexInput.value, 10);

    return enqueueProxyOp(async () => {
      try {
        const proxies = await getSavedProxies();

        if (editIndex > -1 && editIndex < proxies.length) {
          // Update existing proxy
          proxies[editIndex] = proxyData;
          await saveProxies(proxies);
          if (dragState) {
            // Update item text in place so an in-progress drag isn't interrupted
            currentProxies[editIndex] = proxyData;
            const label = formatProxyLabel(proxyData);
            const itemEl = proxyListEl.querySelector(`.proxy-list-item[data-index="${editIndex}"]`);
            if (itemEl) {
              itemEl.title = label;
              const textEl = itemEl.querySelector('.proxy-item-text');
              if (textEl) textEl.textContent = label;
            }
            if (dragState.fromIndex === editIndex && dragState.ghostEl) {
              const ghostTextEl = dragState.ghostEl.querySelector('.proxy-item-text');
              if (ghostTextEl) ghostTextEl.textContent = label;
            }
          } else {
            const keepIndex = (selectedProxyIndex > -1 && selectedProxyIndex < proxies.length)
              ? selectedProxyIndex
              : editIndex;
            renderProxyList(proxies, keepIndex);
          }
          updateConnectButtonState();
        } else if (editIndex === -1 && proxyData.host && proxyData.host.trim() !== '') {
          // Create a new proxy if we're not editing an existing one
          // and the host is filled (don't save completely empty proxies)
          proxies.push(proxyData);
          await saveProxies(proxies);
          const newIndex = proxies.length - 1;
          editingProxyIndexInput.value = newIndex.toString();
          renderProxyList(proxies, newIndex, { scrollSelected: true });
          updateConnectButtonState();
          showUIMessage('New proxy saved', 'info');
        }
      } catch (error) {
        console.error('Error auto-saving proxy:', error);
        showUIMessage('Failed to auto-save proxy.', 'error');
      }
    });
  }

  // Create new empty proxy button
  saveAsNewBtn.addEventListener('click', () => {
    enqueueProxyOp(async () => {
      try {
        clearPendingAutoSaveTimers();
        // Get existing proxies
        const proxies = await getSavedProxies();

        // Generate a unique name by adding a number suffix if needed
        let baseName = 'New Proxy';
        let uniqueName = baseName;
        let counter = 2;

        // Check if the name exists and add a suffix if needed
        while (proxies.some(proxy => proxy.name === uniqueName)) {
          uniqueName = `${baseName} ${counter}`;
          counter++;
        }

        // First create and save a new proxy entry with the unique name
        const newProxy = {
          name: uniqueName,
          type: 'socks5',
          host: '',
          port: 0,
          username: '',
          password: ''
        };

        // Save to storage
        proxies.push(newProxy);
        await saveProxies(proxies);

        // Now manually clear the form
        pasteProxyUrlInput.value = '';
        proxyNameInput.value = uniqueName;
        proxyTypeSelect.value = 'socks5';
        proxyHostInput.value = '';
        proxyPortInput.value = '';
        proxyUsernameInput.value = '';
        proxyPasswordInput.value = '';

        // Mark this as editing the new proxy
        const newIndex = proxies.length - 1;
        editingProxyIndexInput.value = newIndex.toString();

        // Render and select the new proxy without overwriting the form
        renderProxyList(proxies, newIndex, { scrollSelected: true });

        // Enable delete button and update connect button
        deleteSelectedBtn.disabled = false;
        updateConnectButtonState();

        // Focus the name field for immediate editing
        proxyNameInput.focus();
        proxyNameInput.select();

        showUIMessage(`Created new empty proxy configuration: ${uniqueName}`, 'info');
      } catch (error) {
        console.error('Error creating new proxy:', error);
        showUIMessage('Failed to create new proxy', 'error');
      }
    });
  });

  deleteSelectedBtn.addEventListener('click', () => {
    enqueueProxyOp(async () => {
      try {
        clearPendingAutoSaveTimers();
        const selectedIndex = parseInt(editingProxyIndexInput.value, 10);
        if (selectedIndex < 0) {
          showUIMessage('No proxy loaded to delete. Select one from the list first.', 'warning');
          return;
        }
        const proxies = await getSavedProxies();
        if (selectedIndex >= 0 && selectedIndex < proxies.length) {
          const deletedProxyUrl = buildProxyUrl(proxies[selectedIndex]);
          const wasActiveInPopup = (deletedProxyUrl === configuredProxyUrlInPopup);

          proxies.splice(selectedIndex, 1);
          await saveProxies(proxies);
          selectedProxyIndex = proxies.length > 0 ? Math.min(selectedIndex, proxies.length - 1) : -1;
          await populateProxyList();
          showUIMessage('Proxy deleted.', 'success');

          if (wasActiveInPopup) {
            configuredProxyUrlInPopup = null; // Clear our popup's configured state
            // Also tell background to disconnect Chrome and Node app
            chrome.runtime.sendMessage({ action: "disconnectProxy" }, (response) => {
              if (chrome.runtime.lastError || !response || !response.success) {
                console.error('Error auto-disconnecting after delete:', response ? response.message : chrome.runtime.lastError.message);
              }
              updateStatusDisplay();
            });
          } else {
            updateConnectButtonState(); // Update button if a non-active proxy was deleted
          }
        } else {
          showUIMessage('Error: Could not delete proxy. Index out of bounds.', 'error');
          clearForm();
        }
      } catch (error) {
        console.error('Error deleting proxy:', error);
        showUIMessage('Failed to delete proxy.', 'error');
      }
    });
  });

  connectBtn.addEventListener('click', () => {
    const action = connectBtn.dataset.action; // "connect_selected" or "disconnect_selected"

    if (action === "disconnect_selected") {
      // We assume disconnect is for the `configuredProxyUrlInPopup`
      chrome.runtime.sendMessage({ action: "disconnectProxy" }, (bgResponse) => {
        if (chrome.runtime.lastError || !bgResponse || !bgResponse.success) {
          showUIMessage(`Disconnection failed: ${bgResponse ? bgResponse.message : (chrome.runtime.lastError ? chrome.runtime.lastError.message : 'Unknown error')}`, 'error');
        } else {
          showUIMessage('Proxy disconnected.', 'success');
          configuredProxyUrlInPopup = null; // Update popup's state: we are now disconnected
        }
        // updateStatusDisplay(); // To refresh displayed Node status and Chrome status
        // updateConnectButtonState(); // Crucially, update button based on new configuredProxyUrlInPopup
        // Let's call updateStatusDisplay, which in turn calls updateConnectButtonState
        updateStatusDisplay(); 
      });
    } else if (action === "connect_selected") {
      const proxyDataToConnect = getCurrentFormData();
      if (!proxyDataToConnect) {
        showUIMessage('Cannot connect. Please ensure proxy details are filled correctly.', 'error');
        return;
      }
      
      const upstreamToConnect = buildProxyUrl(proxyDataToConnect);
      if (!upstreamToConnect) {
        showUIMessage('Could not build proxy URL from current details.', 'error');
        return;
      }

      chrome.runtime.sendMessage({ action: "connectProxy", data: { upstreamProxyUrl: upstreamToConnect } }, (bgResponse) => {
        if (chrome.runtime.lastError || !bgResponse || !bgResponse.success) {
          showUIMessage(`Connection failed: ${bgResponse ? bgResponse.message : (chrome.runtime.lastError ? chrome.runtime.lastError.message : 'Unknown error')}`, 'error');
          // Should we set configuredProxyUrlInPopup = null here? Or leave it as it was?
          // If connection fails, the previous state (if any) or null (if none) remains.
          // No change to configuredProxyUrlInPopup on failure of connect.
        } else {
          showUIMessage('Proxy connected.', 'success');
          configuredProxyUrlInPopup = upstreamToConnect; // Update popup's state: connected with this URL
        }
        // updateStatusDisplay(); // Refresh displayed Node/Chrome status
        // updateConnectButtonState(); // Update button based on new configuredProxyUrlInPopup
        updateStatusDisplay();
      });
    }
  });

  // --- Bypass List Management --- (UPDATED SECTION)
  async function getBypassList() {
    const storage = await getActiveStorage();
    return new Promise((resolve) => {
      storage.get({ bypassList: [] }, (result) => {
        resolve(Array.isArray(result.bypassList) ? result.bypassList : []);
      });
    });
  }

  async function saveBypassList(list) {
    // Filter out empty strings that might result from split an empty textarea or multiple newlines
    const cleanedList = list.filter(entry => entry && entry.trim() !== '');
    const storage = await getActiveStorage();
    
    return new Promise((resolve, reject) => {
      try {
        // Check size limits for sync storage
        const bypassData = JSON.stringify({ bypassList: cleanedList });
        const isSyncStorage = (storage === chrome.storage.sync);
        
        if (isSyncStorage && bypassData.length > 8000) { // Keep well under the per-item limit
          console.warn("Bypass list is too large for sync storage! Size: " + bypassData.length + " bytes");
          showUIMessage("Warning: Bypass list is too large. Some items may not be saved.", "warning");
          
          // Trim the bypass list to fit by removing entries from the end
          while (JSON.stringify({ bypassList: cleanedList }).length > 7000 && cleanedList.length > 3) {
            cleanedList.pop(); // Remove the last entry, preserving essential entries
          }
        }
        
        storage.set({ bypassList: cleanedList }, () => {
          if (chrome.runtime.lastError) {
            console.error("Error saving bypass list to storage:", chrome.runtime.lastError);
            reject(chrome.runtime.lastError);
          } else {
            resolve();
          }
        });
      } catch (err) {
        console.error("Error preparing bypass list for storage:", err);
        reject(err);
      }
    });
  }

  // Basic formatter: extracts hostname, converts to lowercase.
  // Tries to create a wildcard for subdomains if www. is present, otherwise just hostname.
  // Does not handle IP addresses, CIDR, or <local> specifically, assumes user inputs them correctly.
  function formatBypassEntry(entry) {
    entry = entry.trim().toLowerCase();
    if (!entry) return null;

    try {
      // If it's already a simple pattern like *.example.com or <local> or an IP, keep it.
      if (entry.startsWith('*') || entry === '<local>' || /^\d{1,3}(\.\d{1,3}){3}(?:\/\d{1,2})?$/.test(entry)) {
        return entry;
      }
      
      // Add a scheme if missing, for URL constructor to work reliably
      let urlToParse = entry;
      if (!urlToParse.includes('://')) {
        urlToParse = 'http://' + urlToParse; 
      }
      const url = new URL(urlToParse);
      let hostname = url.hostname;
      // Remove www. and prepend *. if www. was there to make it a wildcard for subdomains.
      // Otherwise, use the plain hostname. Chrome's bypass rules are quite flexible.
      // Example: example.com will match example.com and www.example.com.
      // *.example.com is more explicit for all subdomains.
      // For simplicity, we'll just return the hostname. Users can add '*' if needed.
      // if (hostname.startsWith('www.')) {
      //   hostname = hostname.substring(4);
      //   return '*.' + hostname; 
      // }
      return hostname; // Chrome's rules are flexible with hostnames
    } catch (e) {
      // If parsing fails (e.g., it's not a valid URL structure but maybe a simple host or pattern)
      // return the original entry, cleaned up, if it seems like a valid pattern fragment.
      // This allows for things like just 'my-local-server'
      if (entry.includes('/') || entry.includes(':') || entry.includes('?')){
          console.warn(`Bypass entry "${entry}" could not be parsed as URL and seems complex, not auto-formatting.`);
          return entry; // Don't attempt to format if it looks like a path/query and isn't a valid URL
      }
      return entry; // Return as is if it's simple like 'localhost'
    }
  }

  function notifyBackgroundApplyBypassList() {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage({ action: 'applyBypassList' }, () => {
        if (chrome.runtime.lastError) {
          console.error('applyBypassList error:', chrome.runtime.lastError.message);
        }
        resolve();
      });
    });
  }

  function notifyBackgroundRefreshBadge() {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage({ action: 'refreshBadge' }, () => {
        if (chrome.runtime.lastError) {
          console.error('refreshBadge error:', chrome.runtime.lastError.message);
        }
        resolve();
      });
    });
  }

  async function loadBypassListToTextarea() {
    const list = await getBypassList();
    lastSavedBypassListSnapshot = JSON.stringify(list);
    bypassListTextarea.value = list.join('\n');
  }

  async function saveTextareaToBypassList() {
    const lines = bypassListTextarea.value.split('\n');
    const formattedList = lines.map(line => formatBypassEntry(line)).filter(item => item !== null && item.trim() !== '');
    const uniqueList = [...new Set(formattedList)]; // Ensure uniqueness
    const snapshot = JSON.stringify(uniqueList);
    bypassListTextarea.value = uniqueList.join('\n');
    if (snapshot === lastSavedBypassListSnapshot) {
      return;
    }
    await saveBypassList(uniqueList);
    lastSavedBypassListSnapshot = snapshot;
    await notifyBackgroundApplyBypassList();
    showUIMessage('Bypass list updated.', 'info');
  }

  // Auto-save on textarea blur
  bypassListTextarea.addEventListener('blur', saveTextareaToBypassList);

  clearBypassListBtn.addEventListener('click', async () => {
    await saveBypassList([]);
    lastSavedBypassListSnapshot = JSON.stringify([]);
    bypassListTextarea.value = ''; // Clear textarea as well
    await notifyBackgroundApplyBypassList();
    showUIMessage('Bypass list cleared.', 'info');
  });

  // --- Current Site Specific Proxy ---
  async function getCurrentTabDomain() {
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab?.url) return null;
      
      const url = new URL(tab.url);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        return null;
      }
      const domain = url.hostname.toLowerCase().replace(/^www\./, '');
      return domain || null;
    } catch (e) {
      console.error('Error getting current tab domain:', e);
      return null;
    }
  }

  // Update the current site domain span
  async function updateCurrentSiteDomain() {
    currentSiteDomain = await getCurrentTabDomain();
    if (currentSiteDomain) {
      currentSiteDomainSpan.textContent = currentSiteDomain;
    } else {
      currentSiteDomainSpan.textContent = 'current site';
    }
    updateConnectButtonState();
  }

  // Connect only for current site button
  connectCurrentSiteBtn.addEventListener('click', async () => {
    const proxyDataToConnect = getCurrentFormData();
    if (!proxyDataToConnect) {
      showUIMessage('Cannot connect. Please ensure proxy details are filled correctly.', 'error');
      return;
    }
    
    const upstreamToConnect = buildProxyUrl(proxyDataToConnect);
    if (!upstreamToConnect) {
      showUIMessage('Could not build proxy URL from current details.', 'error');
      return;
    }

    const domain = await getCurrentTabDomain();
    if (!domain) {
      showUIMessage('Could not determine current site domain.', 'error');
      return;
    }

    // Connect via the proxy with site-specific configuration
    // The background script will handle setting up PAC script for site-specific proxy
    chrome.runtime.sendMessage({ 
      action: "connectProxy", 
      data: { 
        upstreamProxyUrl: upstreamToConnect,
        siteSpecific: true,
        targetDomain: domain
      }
    }, (bgResponse) => {
      if (chrome.runtime.lastError || !bgResponse || !bgResponse.success) {
        showUIMessage(`Connection failed: ${bgResponse ? bgResponse.message : (chrome.runtime.lastError ? chrome.runtime.lastError.message : 'Unknown error')}`, 'error');
      } else {
        showUIMessage(`Proxy connected for ${domain} only.`, 'success');
        configuredProxyUrlInPopup = upstreamToConnect; // Update popup's state: connected with this URL
      }
      updateStatusDisplay();
    });
  });

  // --- View Switching --- 
  settingsBtn.addEventListener('click', () => {
    mainView.style.display = 'none';
    settingsView.style.display = 'block';
    loadBypassListToTextarea(); // Populate textarea when settings view is shown
    updateSyncUI(); // Update the sync UI when showing settings
    // Set badge to BYPASS
    chrome.action.setBadgeText({ text: 'BYPASS' });
    chrome.action.setBadgeBackgroundColor({ color: '#FFA500' }); // Orange color
  });

  backToMainIconBtn.addEventListener('click', async () => {
    await saveTextareaToBypassList();
    settingsView.style.display = 'none';
    mainView.style.display = 'block';
    await notifyBackgroundRefreshBadge();
  });

  // --- Sync Settings Management ---
  // Function to get the current sync settings
  async function getSyncSettings() {
    return new Promise((resolve) => {
      chrome.storage.local.get({ syncEnabled: true }, (result) => {
        resolve(result.syncEnabled);
      });
    });
  }
  
  // Function to save sync settings
  async function saveSyncSettings(enabled) {
    return new Promise((resolve) => {
      chrome.storage.local.set({ syncEnabled: enabled }, resolve);
    });
  }
  
  // Function to update the UI based on sync settings
  async function updateSyncUI() {
    const isSyncEnabled = await getSyncSettings();
    syncToggle.checked = isSyncEnabled;
    syncStatusText.textContent = isSyncEnabled ? 'Enabled' : 'Disabled';
    
    // Update the sync storage usage display
    await updateSyncStorageUsage();
  }
  
  // Function to calculate and display sync storage usage
  async function updateSyncStorageUsage() {
    try {
      // Get all sync storage data
      const syncData = await new Promise((resolve) => {
        chrome.storage.sync.get(null, (items) => {
          if (chrome.runtime.lastError) {
            console.error('Error getting sync storage items:', chrome.runtime.lastError);
            resolve({});
          } else {
            resolve(items);
          }
        });
      });
      
      // Calculate the size
      const jsonSize = JSON.stringify(syncData).length;
      const quotaInBytes = 102400; // Chrome sync storage quota is 100KB
      const usedPercentage = Math.round((jsonSize / quotaInBytes) * 100);
      
      syncStorageUsage.textContent = `${jsonSize.toLocaleString()} / ${quotaInBytes.toLocaleString()} bytes (${usedPercentage}%)`;
      
      // Change color based on usage
      if (usedPercentage > 80) {
        syncStorageUsage.style.color = '#dc3545'; // red
      } else if (usedPercentage > 60) {
        syncStorageUsage.style.color = '#fd7e14'; // orange
      } else {
        syncStorageUsage.style.color = '#28a745'; // green
      }
    } catch (error) {
      console.error('Error calculating sync storage usage:', error);
      syncStorageUsage.textContent = 'Error calculating usage';
      syncStorageUsage.style.color = '#dc3545';
    }
  }
  
  // Shared user preference keys that should migrate when toggling Browser Sync.
  // Instance-specific keys (extensionInstanceId, currentProxyStatus, currentUpstream,
  // siteSpecificMode, siteSpecificDomain, localProxyAddress) must remain local-only.
  const SYNCABLE_KEYS = ['savedProxies', 'bypassList'];

  // Event listener for the sync toggle
  syncToggle.addEventListener('change', async () => {
    const isSyncEnabled = syncToggle.checked;
    await saveSyncSettings(isSyncEnabled);
    syncStatusText.textContent = isSyncEnabled ? 'Enabled' : 'Disabled';
    
    // If we're turning off sync, copy only shared preferences from sync to local
    if (!isSyncEnabled) {
      try {
        const syncData = await new Promise((resolve, reject) => {
          chrome.storage.sync.get(SYNCABLE_KEYS, (items) => {
            if (chrome.runtime.lastError) reject(chrome.runtime.lastError);
            else resolve(items || {});
          });
        });

        const payload = {};
        SYNCABLE_KEYS.forEach((key) => {
          if (syncData[key] !== undefined) payload[key] = syncData[key];
        });

        if (Object.keys(payload).length > 0) {
          if (payload.savedProxies) {
            lastSavedProxiesSnapshot = JSON.stringify(payload.savedProxies);
          }
          await new Promise((resolve, reject) => {
            chrome.storage.local.set(payload, () => {
              if (chrome.runtime.lastError) reject(chrome.runtime.lastError);
              else resolve();
            });
          });
        }
        
        showUIMessage('Proxy settings moved to local storage.', 'info');
      } catch (error) {
        console.error('Error moving data from sync to local:', error);
        showUIMessage('Error moving data to local storage.', 'error');
      }
    } else {
      // If we're turning on sync, copy only shared preferences from local to sync
      try {
        const localData = await new Promise((resolve, reject) => {
          chrome.storage.local.get(SYNCABLE_KEYS, (items) => {
            if (chrome.runtime.lastError) reject(chrome.runtime.lastError);
            else resolve(items || {});
          });
        });

        const payload = {};
        SYNCABLE_KEYS.forEach((key) => {
          if (localData[key] !== undefined) payload[key] = localData[key];
        });

        if (Object.keys(payload).length > 0) {
          if (payload.savedProxies) {
            lastSavedProxiesSnapshot = JSON.stringify(payload.savedProxies);
          }
          await new Promise((resolve, reject) => {
            chrome.storage.sync.set(payload, () => {
              if (chrome.runtime.lastError) reject(chrome.runtime.lastError);
              else resolve();
            });
          });
        }
        
        showUIMessage('Proxy settings moved to sync storage.', 'info');
      } catch (error) {
        console.error('Error moving data from local to sync:', error);
        // Roll back toggle so active storage stays local and no data is lost
        syncToggle.checked = false;
        await saveSyncSettings(false);
        syncStatusText.textContent = 'Disabled';
        showUIMessage('Error moving data to sync storage (quota exceeded?). Sync remains disabled.', 'error');
      }
    }
    
    // Refresh UI and re-apply bypass list from the active storage
    await updateSyncUI();
    await loadBypassListToTextarea();
    await populateProxyList(configuredProxyUrlInPopup);
    await notifyBackgroundApplyBypassList();
  });

  async function init() {
    isInitialLoad = true;
    // DO NOT call populateProxyList here yet.

    const initialStatusPromise = new Promise(resolve => {
        chrome.runtime.sendMessage({ action: "getNodeAppStatus" }, (response) => {
            if (chrome.runtime.lastError) {
                displayedNodeUpstreamUrl = null;
                configuredProxyUrlInPopup = null;
                console.error("getNodeAppStatus error during init:", chrome.runtime.lastError.message);
            } else if (response && response.success) {
                displayedNodeUpstreamUrl = response.upstreamProxyUrl || null;
                configuredProxyUrlInPopup = (response.running && displayedNodeUpstreamUrl) ? displayedNodeUpstreamUrl : null;
            } else {
                displayedNodeUpstreamUrl = null;
                configuredProxyUrlInPopup = null;
                console.log("getNodeAppStatus non-success during init:", response);
            }
            
            nodeAppStatusSpan.textContent = response && response.success && response.running ? `Online${response.listeningAddress ? ` (Relay: ${response.listeningAddress})` : ''}` : (response && !response.success ? `Offline: ${response.message}` : 'Offline/Error');
            currentUpstreamSpan.textContent = displayedNodeUpstreamUrl || '-';
            
            // Sync badge accurately via background badgeManager (respects SITE/OFF/BYPASS/ON)
            if (settingsView.style.display === 'block') {
                chrome.action.setBadgeText({ text: 'BYPASS' });
                chrome.action.setBadgeBackgroundColor({ color: '#FFA500' });
            } else {
                notifyBackgroundRefreshBadge();
            }
            
            chrome.runtime.sendMessage({ action: "getChromeProxyStatus" }, (chromeStatusResponse) => {
                 if (!chrome.runtime.lastError && chromeStatusResponse && chromeStatusResponse.status === 'success') {
                    chromeProxyStatusSpan.textContent = chromeStatusResponse.proxyStatus;
                 } else {
                    chromeProxyStatusSpan.textContent = 'Error';
                    if(chrome.runtime.lastError) console.error("getChromeProxyStatus error during init:", chrome.runtime.lastError.message);
                 }
                 resolve();
            });
        });
    });

    initialStatusPromise.then(async () => {
        isInitialLoad = false;
        console.log('[Popup] Init: Initial status fetched. configuredProxyUrlInPopup:', configuredProxyUrlInPopup);
        
        // Now populate the list, trying to select the configured proxy
        await populateProxyList(configuredProxyUrlInPopup);
        
        updateConnectButtonState(); // Ensure button state is correct based on form and configuredProxyUrlInPopup
        
        // Update the current site domain in the button
        updateCurrentSiteDomain();

        // Regular updates and listeners
        chrome.storage.onChanged.addListener(async (changes, namespace) => {
          const syncEnabled = await getSyncSettings();
          const activeNamespace = syncEnabled ? 'sync' : 'local';

          if (namespace === activeNamespace) {
            if (changes.savedProxies && !dragState) {
              const incomingSnapshot = JSON.stringify(changes.savedProxies.newValue || []);
              if (incomingSnapshot !== lastSavedProxiesSnapshot) {
                console.log('[Popup] Storage: savedProxies changed externally.');
                await populateProxyList(configuredProxyUrlInPopup);
              }
            }
            if (changes.savedProxies || changes.bypassList) {
              updateStatusDisplay();
            }
          }

          // Runtime connection state always lives in local storage (instance-isolated)
          if (
            namespace === 'local' &&
            (changes.currentProxyStatus || changes.currentUpstream || changes.siteSpecificMode || changes.localProxyAddress)
          ) {
            updateStatusDisplay();
          }
        });
        setInterval(updateStatusDisplay, 5000);
    });
  }

  init();
}); 