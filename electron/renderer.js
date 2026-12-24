/* global orbit */
(() => {
  let isWindows = false;
  let currentMode = 'host';
  let inSession = false;
  const isMac = navigator.platform.startsWith('Mac');
  let hasVideoProfile = false;
  let sessionGeneration = 0;
  let currentFileParentPath = '';
  let currentFilePath = '';
  let pendingPairingsList = [];
  let lastPairedSignature = null;
  let toastTimeout = null;
  let audioCtx = null;
  let tactileSoundsEnabled = localStorage.getItem('orbit_tactile_sounds') !== 'false';

  const $ = (id) => document.getElementById(id);
  document.documentElement.classList.toggle('mac', isMac);

  // ============================================================================
  // Nintendo Switch Audio-Visual Synesthesia (Synthesized Micro-Acoustics)
  // ============================================================================
  function playTactileSound(kind = 'tick') {
    if (!tactileSoundsEnabled) return;
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      if (!audioCtx) audioCtx = new Ctx();
      if (audioCtx.state === 'suspended') audioCtx.resume();

      const now = audioCtx.currentTime;
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.connect(gain);
      gain.connect(audioCtx.destination);

      if (kind === 'tab') {
        osc.type = 'sine';
        osc.frequency.setValueAtTime(580, now);
        osc.frequency.exponentialRampToValueAtTime(840, now + 0.018);
        gain.gain.setValueAtTime(0.032, now);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.022);
        osc.start(now);
        osc.stop(now + 0.024);
      } else if (kind === 'switch-on') {
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(520, now);
        osc.frequency.exponentialRampToValueAtTime(880, now + 0.024);
        gain.gain.setValueAtTime(0.035, now);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.028);
        osc.start(now);
        osc.stop(now + 0.03);
      } else if (kind === 'switch-off') {
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(720, now);
        osc.frequency.exponentialRampToValueAtTime(420, now + 0.022);
        gain.gain.setValueAtTime(0.03, now);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.026);
        osc.start(now);
        osc.stop(now + 0.028);
      } else if (kind === 'pop') {
        osc.type = 'sine';
        osc.frequency.setValueAtTime(640, now);
        osc.frequency.exponentialRampToValueAtTime(980, now + 0.032);
        gain.gain.setValueAtTime(0.04, now);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.038);
        osc.start(now);
        osc.stop(now + 0.04);
      } else {
        osc.type = 'sine';
        osc.frequency.setValueAtTime(500, now);
        osc.frequency.exponentialRampToValueAtTime(190, now + 0.012);
        gain.gain.setValueAtTime(0.028, now);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.014);
        osc.start(now);
        osc.stop(now + 0.016);
      }
    } catch {}
  }

  function showBanner(msg) {
    if (!msg) return;
    $('bannerText').textContent = msg;
    $('bannerBar').classList.remove('hidden');
    if (toastTimeout) clearTimeout(toastTimeout);
    toastTimeout = setTimeout(() => {
      $('bannerBar').classList.add('hidden');
    }, 4000);
  }

  $('bannerCloseBtn').addEventListener('click', () => {
    $('bannerBar').classList.add('hidden');
  });

  // ============================================================================
  // Mode Switching (This PC vs Remote PCs) + Sliding Spring Glider
  // ============================================================================
  function syncTabGlider() {
    const tabsEl = $('homeTabs');
    const glider = $('homeTabGlider');
    if (!tabsEl || !glider) return;
    const activeBtn = modeHostVisibleAndActive();
    if (!activeBtn || activeBtn.offsetWidth === 0) return;
    tabsEl.classList.add('has-glider');
    glider.style.width = `${activeBtn.offsetWidth}px`;
    glider.style.transform = `translateX(${activeBtn.offsetLeft}px)`;
  }

  function modeHostVisibleAndActive() {
    return currentMode === 'host' && !$('modeHostBtn').classList.contains('hidden')
      ? $('modeHostBtn')
      : $('modeClientBtn');
  }

  function setMode(mode, userInitiated = false) {
    if (userInitiated && mode !== currentMode) {
      playTactileSound('tab');
    }
    currentMode = mode;
    $('modeHostBtn').classList.toggle('active', mode === 'host');
    $('modeClientBtn').classList.toggle('active', mode === 'client');
    requestAnimationFrame(syncTabGlider);

    $('hostView').classList.toggle('hidden', mode !== 'host');
    $('clientHomeView').classList.toggle('hidden', mode !== 'client');

    refreshHostStatus();
    if (mode === 'client') refreshPcCards();
  }

  $('modeHostBtn').addEventListener('click', () => setMode('host', true));
  $('modeClientBtn').addEventListener('click', () => setMode('client', true));
  window.addEventListener('resize', syncTabGlider);

  // ============================================================================
  // This PC (Windows Host)
  // ============================================================================
  let hostTimer;
  let hostRefreshing = false;

  function hostVisible() {
    return isWindows && currentMode === 'host' && !inSession && !document.hidden && document.hasFocus();
  }

  // Keep one outstanding request at most. Hidden windows do not need a timer.
  window.addEventListener('blur', () => clearTimeout(hostTimer));
  window.addEventListener('focus', refreshHostStatus);
  document.addEventListener('visibilitychange', refreshHostStatus);
  async function refreshHostStatus() {
    clearTimeout(hostTimer);
    if (!hostVisible() || hostRefreshing) return;
    hostRefreshing = true;
    try {
      const st = await orbit.getHostStatus();
      if (!st.supported || !hostVisible()) return;

      const ip = (st.network && st.network.primaryAddress) || '127.0.0.1';
      $('hostPrimaryIp').textContent = ip;

      const dot = $('hostStatusDot');
      const statusLabel = $('hostStatusLabel');
      if (st.running) {
        dot.className = 'dot online';
        statusLabel.textContent = st.activeSessions > 0 ? `${st.activeSessions} connected` : 'Online';
      } else {
        dot.className = 'dot';
        statusLabel.textContent = 'Starting...';
      }

      const isSystem = st.privilege === 'SYSTEM' || st.privilege === 'Administrator';
      const checkIcon = $('adminStatusIcon');
      const statusText = $('adminStatusText');
      const enableBtn = $('enableSystemAccessBtn');
      const repairBtn = $('settingsRepairAdminBtn');

      if (isSystem) {
        checkIcon.classList.remove('hidden');
        statusText.textContent = 'Active';
        enableBtn.classList.add('hidden');
        if (repairBtn && !repairBtn.disabled) repairBtn.textContent = 'Active · Re-apply';
      } else {
        checkIcon.classList.add('hidden');
        statusText.textContent = 'Standard';
        enableBtn.classList.remove('hidden');
        if (!enableBtn.disabled) enableBtn.textContent = 'Enable';
        if (repairBtn && !repairBtn.disabled) repairBtn.textContent = 'Enable';
      }

      // Pending pairing requests
      pendingPairingsList = st.pendingPairs || [];
      const hint = $('pendingPairHint');
      if (pendingPairingsList.length > 0) {
        const latest = pendingPairingsList[0];
        hint.textContent = `● ${latest.name || 'Mac'} waiting`;
        hint.className = 'field-hint active-wait';
      } else {
        hint.textContent = '4-digit PIN';
        hint.className = 'field-hint';
      }

      // Paired devices list (only rebuild DOM when signature changes)
      const paired = st.pairedClients || [];
      const nextSig = JSON.stringify(paired.map((p) => `${p.uuid}:${p.name}`));
      if (nextSig !== lastPairedSignature) {
        lastPairedSignature = nextSig;
        const section = $('pairedDevicesSection');
        const listEl = $('pairedClientsList');
        listEl.innerHTML = '';
        if (paired.length === 0) {
          section.classList.add('hidden');
        } else {
          section.classList.remove('hidden');
          for (const item of paired) {
            const row = document.createElement('div');
            row.className = 'paired-item';

            const left = document.createElement('div');
            left.className = 'item-left';

            const d = document.createElement('span');
            d.className = 'dot online';

            const nameSpan = document.createElement('span');
            nameSpan.className = 'item-title';
            nameSpan.textContent = item.name || 'Mac';

            left.appendChild(d);
            left.appendChild(nameSpan);

            const btn = document.createElement('button');
            btn.className = 'sh-btn sh-btn-ghost sh-btn-sm';
            btn.textContent = 'Remove';
            btn.addEventListener('click', async () => {
              playTactileSound('tick');
              await orbit.revokeClient(item.uuid);
              lastPairedSignature = null;
              refreshHostStatus();
            });

            row.appendChild(left);
            row.appendChild(btn);
            listEl.appendChild(row);
          }
        }
      }
    } catch {
      // The host can be restarting while its status is requested.
    } finally {
      hostRefreshing = false;
      if (hostVisible()) hostTimer = setTimeout(refreshHostStatus, 5000);
    }
  }

  $('copyPrimaryIpBtn').addEventListener('click', async () => {
    playTactileSound('pop');
    const ip = $('hostPrimaryIp').textContent;
    await orbit.copyText(ip);
    const btn = $('copyPrimaryIpBtn');
    const label = $('copyPrimaryIpText');
    btn.classList.add('pop-success');
    if (label) label.textContent = 'Copied';
    else btn.textContent = 'Copied';
    setTimeout(() => {
      btn.classList.remove('pop-success');
      if (label) label.textContent = 'Copy';
      else btn.textContent = 'Copy';
    }, 1400);
  });

  async function applyAdminService() {
    const enableBtn = $('enableSystemAccessBtn');
    const repairBtn = $('settingsRepairAdminBtn');
    const statusText = $('adminStatusText');
    try {
      if (enableBtn) {
        enableBtn.disabled = true;
        enableBtn.textContent = 'Enabling...';
      }
      if (repairBtn) {
        repairBtn.disabled = true;
        repairBtn.textContent = 'Applying...';
      }
      if (statusText) statusText.textContent = 'Applying...';

      await orbit.enableSystemAccess();
      if (statusText) statusText.textContent = 'Active';
      if (enableBtn) enableBtn.classList.add('hidden');
      showBanner('Administrator service is active.');
    } catch (err) {
      showBanner(err.message || 'Could not enable administrator access.');
    } finally {
      if (enableBtn) {
        enableBtn.disabled = false;
        enableBtn.textContent = 'Enable';
      }
      if (repairBtn) {
        repairBtn.disabled = false;
      }
      await refreshHostStatus();
    }
  }

  $('enableSystemAccessBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    playTactileSound('tick');
    applyAdminService();
  });

  $('hostPairBtn').addEventListener('click', async () => {
    const pin = $('hostPinInput').value.replace(/\D/g, '');
    if (pin.length !== 4) {
      showBanner('Enter the 4-digit PIN shown on your Mac.');
      return;
    }
    try {
      $('hostPairBtn').disabled = true;
      const target = pendingPairingsList[0] || { id: '', name: 'Mac' };
      await orbit.pairMac(target.id || '', pin, target.name || 'Mac');
      $('hostPinInput').value = '';
      showBanner('Device paired! You can now connect from your Mac.');
      await refreshHostStatus();
    } catch (err) {
      showBanner(err.message || 'Pairing failed. Check the 4-digit PIN.');
    } finally {
      $('hostPairBtn').disabled = false;
    }
  });

  $('hostPinInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') $('hostPairBtn').click();
  });

  $('keepAwakeToggle').addEventListener('change', (e) => {
    const checked = e.target.checked;
    playTactileSound(checked ? 'switch-on' : 'switch-off');
    if ($('settingsKeepAwakeToggle')) $('settingsKeepAwakeToggle').checked = checked;
    orbit.setKeepAwake(checked);
  });

  $('adminRowItem')?.addEventListener('click', (e) => {
    if (e.target.closest('#enableSystemAccessBtn')) return;
    playTactileSound('tick');
    if (!$('enableSystemAccessBtn').classList.contains('hidden')) {
      $('enableSystemAccessBtn').click();
    } else {
      showBanner('Administrator service is active.');
    }
  });

  $('updatesRowItem')?.addEventListener('click', () => {
    playTactileSound('tick');
    $('checkUpdatesBtn').click();
  });

  // ============================================================================
  // Remote PCs (Client View)
  // ============================================================================
  async function refreshPcCards() {
    const res = await orbit.listPcs();
    const grid = $('pcCardsGrid');
    const empty = $('emptyPcState');
    grid.innerHTML = '';

    const list = res;
    if (list.length === 0) {
      empty.classList.remove('hidden');
      return;
    }
    empty.classList.add('hidden');

    for (const pc of list) {
      const card = document.createElement('div');
      card.className = 'pc-item';

      const left = document.createElement('div');
      left.className = 'item-left';

      const dot = document.createElement('span');
      dot.className = 'dot' + (pc.online ? ' online' : '');

      const textGroup = document.createElement('div');
      const nameEl = document.createElement('div');
      nameEl.className = 'item-title';
      const shownName = pc.name || pc.address;
      nameEl.textContent = shownName;

      const subEl = document.createElement('div');
      subEl.className = 'item-sub';
      const status = pc.online ? (pc.paired ? 'Paired' : 'Ready to pair')
        : (pc.canTryVideo ? 'Control offline' : 'Offline');
      // Show the address under the name only when the name isn't already the address.
      subEl.textContent = shownName === pc.address ? status : `${pc.address} · ${status}`;

      textGroup.appendChild(nameEl);
      textGroup.appendChild(subEl);

      left.appendChild(dot);
      left.appendChild(textGroup);

      const actions = document.createElement('div');
      actions.className = 'row-gap-sm';

      const mainBtn = document.createElement('button');
      mainBtn.className = pc.paired ? 'sh-btn sh-btn-primary sh-btn-sm' : 'sh-btn sh-btn-secondary sh-btn-sm';
      mainBtn.textContent = pc.canTryVideo ? 'Try video' : (pc.paired ? 'Connect' : 'Pair');
      mainBtn.disabled = !pc.online && !pc.canTryVideo;
      mainBtn.addEventListener('click', () => {
        if (pc.paired) {
          startSession(pc.address, pc.name || pc.address);
        } else {
          beginClientPairing(pc.address, pc.name || pc.address);
        }
      });

      const delBtn = document.createElement('button');
      delBtn.className = 'sh-btn-icon';
      delBtn.title = 'Remove PC';
      delBtn.textContent = '✕';
      delBtn.addEventListener('click', async () => {
        // Removing forgets the pairing and stream settings, so ask first.
        if (!confirm(`Remove ${pc.name || pc.address}? You will need to pair it again.`)) return;
        await orbit.removePc(pc.address);
        refreshPcCards();
      });

      actions.appendChild(mainBtn);
      actions.appendChild(delBtn);

      card.appendChild(left);
      card.appendChild(actions);
      grid.appendChild(card);
    }
  }

  $('refreshPcsBtn').addEventListener('click', refreshPcCards);

  $('confirmAddPcBtn').addEventListener('click', async () => {
    const addr = $('addPcAddressInput').value.trim();
    if (!addr) {
      $('addPcAddressInput').focus();
      return;
    }
    try {
      $('confirmAddPcBtn').disabled = true;
      await orbit.addPc(addr);
      $('addPcAddressInput').value = '';
      await refreshPcCards();
    } catch (err) {
      showBanner(err.message || 'Could not add PC.');
    } finally {
      $('confirmAddPcBtn').disabled = false;
    }
  });

  $('addPcAddressInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') $('confirmAddPcBtn').click();
  });

  async function beginClientPairing(address, label) {
    try {
      const res = await orbit.startPairing(address);
      $('pairModalHostLabel').textContent = label || address;
      $('pairModalPinDisplay').textContent = res.pin;
      $('pairPinModal').classList.remove('hidden');
    } catch (err) {
      showBanner(err.message || 'Could not start pairing.');
    }
  }

  $('cancelPairModalBtn').addEventListener('click', async () => {
    await orbit.cancelPairing();
    $('pairPinModal').classList.add('hidden');
  });

  orbit.onPairComplete((data) => {
    $('pairPinModal').classList.add('hidden');
    if (data.paired) {
      showBanner('Paired. Select Connect to manage your PC.');
      refreshPcCards();
    } else {
      showBanner(data.error || 'Pairing did not complete.');
    }
  });

  // ============================================================================
  // Remote session
  // ============================================================================
  function showDesktopPanel(id) {
    for (const panel of ['connectingPanel', 'controlOnlyPanel', 'externalStreamPanel']) {
      $(panel).classList.toggle('hidden', panel !== id);
    }
    $('sessionQualitySelect').classList.toggle('hidden', id !== 'externalStreamPanel');
  }

  async function startSession(address, label) {
    const generation = ++sessionGeneration;
    inSession = true;
    clearTimeout(hostTimer);
    $('homeShell').classList.add('hidden');
    $('sessionView').classList.remove('hidden');
    $('headerTitle').textContent = label;
    showDesktopPanel('connectingPanel');
    showSessionTab('desktop');
    setControlsEnabled(false);
    try {
      const res = await orbit.connectToPc(address);
      if (generation !== sessionGeneration) return;
      hasVideoProfile = Boolean(res.videoAvailable);
      setControlsEnabled(true);
      if (hasVideoProfile) await startGpuVideo();
      else showDesktopPanel('controlOnlyPanel');
    } catch (err) {
      if (generation !== sessionGeneration) return;
      exitSessionUi();
      showBanner(err.message || 'Connection failed.');
    }
  }

  function setControlsEnabled(enabled) {
    $('sasBtn').disabled = !enabled;
    document.querySelectorAll('.session-tab').forEach(btn => { btn.disabled = !enabled; });
  }

  function streamControls(spaces, fallback = false) {
    $('streamHeading').textContent = spaces ? 'Two Mac Spaces' : 'Desktop in its own window';
    $('openStreamWindowBtn').textContent = spaces ? 'Monitor 1' : 'Open stream window';
    $('openSecondSpace').classList.toggle('hidden', !spaces);
    $('useSingleWindow').classList.toggle('hidden', !fallback);
    $('spacesHelp').classList.toggle('hidden', !spaces);
    $('moonlightKeys').classList.toggle('hidden', spaces || fallback);
    $('moonlightStats').classList.toggle('hidden', spaces || fallback);
  }

  async function startGpuVideo(singleWindow = false) {
    const generation = sessionGeneration;
    showDesktopPanel('externalStreamPanel');
    $('currentStreamProfile').textContent = '';
    $('externalStreamStatus').textContent = 'Opening stream window…';
    streamControls(false);
    let info;
    try {
      info = await orbit.startVideo({ quality: $('sessionQualitySelect').value, singleWindow });
    } catch (error) {
      if (generation !== sessionGeneration) return;
      streamControls(false, !singleWindow && $('windowMode').value === 'spaces');
      $('externalStreamStatus').textContent = error.message;
      return;
    }
    if (generation !== sessionGeneration) return;
    const { spaces, requested } = info;
    streamControls(spaces);
    $('externalStreamStatus').textContent = spaces
      ? 'Open a monitor to make it live. The other keeps its last frame.'
      : 'Your desktop opens in a separate Moonlight window.';
    $('currentStreamProfile').textContent = 'Requested ' + [requested.resolution, requested.fps + ' fps', requested.kbps / 1000 + ' Mbps', requested.codec, requested.route].filter(Boolean).join(' · ');
    $('nextStreamHint').classList.add('hidden');
  }

  // A Mac paired only in Moonlight must keep using that player on retries.
  async function openStream(index, singleWindow = !hasVideoProfile) {
    const generation = sessionGeneration;
    try {
      const result = await orbit.focusVideo(index);
      if (generation !== sessionGeneration) return;
      if (!result.running) await startGpuVideo(singleWindow);
      else if (!result.focused) showBanner('The stream is open. Select it from the Dock.');
    } catch(error) { $('externalStreamStatus').textContent = error.message; }
  }
  $('openPairedMoonlight').addEventListener('click', () => startGpuVideo(true));
  $('openStreamWindowBtn').addEventListener('click', () => openStream(0));
  $('openSecondSpace').addEventListener('click', () => openStream(1));
  $('useSingleWindow').addEventListener('click', () => openStream(0, true));
  orbit.onVideoStatus(status => {
    if (inSession && status.type === 'closed') {
      streamControls(false, hasVideoProfile && $('windowMode').value === 'spaces');
      $('externalStreamStatus').textContent = status.message;
      $('currentStreamProfile').textContent = '';
    }
  });

  function exitSessionUi() {
    sessionGeneration++;
    inSession = false;
    hasVideoProfile = false;
    currentFileParentPath = currentFilePath = '';
    $('fileCurrentPath').textContent = 'Computer';
    $('fileListContainer').textContent = '';
    $('procListContainer').textContent = '';
    $('termInput').value = '';
    $('termOutput').textContent = '';
    $('nextStreamHint').classList.add('hidden');
    $('sessionView').classList.add('hidden');
    $('homeShell').classList.remove('hidden');

    setMode(currentMode);
  }

  $('disconnectBtn').addEventListener('click', async () => {
    await orbit.disconnectSession();
    exitSessionUi();
  });

  orbit.onDisconnected((info) => {
    if (inSession) {
      exitSessionUi();
      showBanner((info && info.reason) || 'Session ended.');
    }
  });

  function showSessionTab(tabName) {
    document.querySelectorAll('.session-tab').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.tab === tabName);
    });
    $('tabDesktop').classList.toggle('hidden', tabName !== 'desktop');
    $('tabTerminal').classList.toggle('hidden', tabName !== 'terminal');
    $('tabFiles').classList.toggle('hidden', tabName !== 'files');
    $('tabProcesses').classList.toggle('hidden', tabName !== 'processes');
  }

  async function switchSessionTab(tabName) {
    const generation = sessionGeneration;
    try {
      await orbit.sessionTab(tabName);
    } catch (error) {
      if (generation === sessionGeneration) showBanner(error.message);
      return;
    }
    if (generation !== sessionGeneration) return;
    showSessionTab(tabName);
    if (tabName === 'terminal') $('termInput').focus();
    if (tabName === 'files') orbit.send({ type: 'fs_list', path: currentFilePath });
    if (tabName === 'processes') orbit.send({ type: 'proc_list' });
  }

  document.querySelectorAll('.session-tab').forEach((btn) => {
    btn.addEventListener('click', () => switchSessionTab(btn.dataset.tab));
  });

  // ============================================================================
  // Session Toolbar Actions
  // ============================================================================
  $('sasBtn').addEventListener('click', () => {
    orbit.send({ type: 'sas' });
    showBanner('Sent Ctrl+Alt+Del (Secure Attention Sequence) to PC.');
  });

  $('sessionQualitySelect').addEventListener('change', e => saveQuality(e.target.value));

  $('syncClipBtn').addEventListener('click', async () => {
    await orbit.syncClipboardToPc();
    showBanner('Clipboard synced to remote PC.');
  });

  // ============================================================================
  // Terminal, Files & Processes Events
  // ============================================================================
  function appendTerm(text) {
    const out = $('termOutput');
    out.textContent += text;
    out.scrollTop = out.scrollHeight;
  }

  $('sendTermBtn').addEventListener('click', () => {
    const cmd = $('termInput').value.trim();
    if (!cmd) return;
    const shell = $('termShellSelect').value;
    appendTerm(`\nPS> ${cmd}\n`);
    $('termInput').value = '';
    orbit.send({ type: 'exec_cmd', command: cmd, shell });
  });

  $('termInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') $('sendTermBtn').click();
  });

  $('clearTermBtn').addEventListener('click', () => {
    $('termOutput').textContent = '';
  });

  $('fileDrivesBtn').addEventListener('click', () => {
    orbit.send({ type: 'fs_list', path: '' });
  });

  $('fileUpBtn').addEventListener('click', () => {
    orbit.send({ type: 'fs_list', path: currentFileParentPath || '' });
  });

  $('fileRefreshBtn').addEventListener('click', () => {
    orbit.send({ type: 'fs_list', path: currentFilePath || '' });
  });

  $('fileUploadBtn').addEventListener('click', async () => {
    if (!currentFilePath) {
      showBanner('Open a drive or folder first before uploading.');
      return;
    }
    const res = await orbit.uploadFileDialog(currentFilePath);
    if (res && res.ok) {
      showBanner(`Uploading ${res.name}...`);
    }
  });

  $('procRefreshBtn').addEventListener('click', () => {
    orbit.send({ type: 'proc_list' });
  });

  $('powerLockBtn').addEventListener('click', () => {
    orbit.send({ type: 'sys_power', action: 'lock' });
    showBanner('Locked Windows PC.');
  });

  $('powerRestartBtn').addEventListener('click', () => {
    orbit.send({ type: 'sys_power', action: 'restart' });
    showBanner('Restarting Windows PC in 5 seconds...');
  });

  orbit.onEvent((msg) => {
    if (!inSession) return;
    if (msg.error) { showBanner(msg.error); return; }
    if (msg.type === 'exec_result') {
      if (msg.stdout) appendTerm(msg.stdout);
      if (msg.stderr) appendTerm(msg.stderr);
    } else if (msg.type === 'fs_list_result') {
      currentFilePath = msg.path || '';
      currentFileParentPath = msg.parent || '';
      $('fileCurrentPath').textContent = currentFilePath || 'Computer (Drives)';

      const container = $('fileListContainer');
      container.innerHTML = '';
      const entries = msg.entries || [];
      for (const item of entries) {
        const row = document.createElement('div');
        row.className = 'table-row';

        const left = document.createElement('div');
        left.className = 'row-gap-sm';
        const name = document.createElement('span');
        name.className = 'item-title';
        name.textContent = item.isDir ? `📁 ${item.name}` : `📄 ${item.name}`;
        left.appendChild(name);

        const right = document.createElement('div');
        right.className = 'row-gap-sm';
        if (item.isDir) {
          const openBtn = document.createElement('button');
          openBtn.className = 'sh-btn sh-btn-outline sh-btn-sm';
          openBtn.textContent = 'Open';
          openBtn.addEventListener('click', () => {
            orbit.send({ type: 'fs_list', path: item.path });
          });
          right.appendChild(openBtn);
        } else {
          const kb = Math.max(1, Math.round((item.size || 0) / 1024));
          const sz = document.createElement('span');
          sz.className = 'footer-muted';
          sz.textContent = `${kb.toLocaleString()} KB`;
          right.appendChild(sz);

          const dlBtn = document.createElement('button');
          dlBtn.className = 'sh-btn sh-btn-outline sh-btn-sm';
          dlBtn.textContent = 'Download';
          dlBtn.addEventListener('click', () => {
            orbit.send({ type: 'fs_download', path: item.path });
            showBanner(`Downloading ${item.name} to Downloads...`);
          });
          right.appendChild(dlBtn);
        }

        row.appendChild(left);
        row.appendChild(right);
        container.appendChild(row);
      }
    } else if (msg.type === 'download_saved') {
      showBanner(`Downloaded to ${msg.path}`);
    } else if (msg.type === 'fs_upload_result') {
      if (msg.ok) {
        showBanner('Upload complete.');
        orbit.send({ type: 'fs_list', path: currentFilePath });
      } else {
        showBanner(msg.error || 'Upload failed.');
      }
    } else if (msg.type === 'proc_list_result') {
      const container = $('procListContainer');
      container.innerHTML = '';
      const procs = msg.processes || [];
      for (const p of procs) {
        const row = document.createElement('div');
        row.className = 'table-row';

        const left = document.createElement('div');
        const title = document.createElement('div');
        title.className = 'item-title';
        title.textContent = p.title ? `${p.name} — ${p.title}` : p.name;
        const sub = document.createElement('div');
        sub.className = 'item-sub';
        sub.textContent = `PID ${p.pid} · ${p.memoryMb} MB`;
        left.appendChild(title);
        left.appendChild(sub);

        const killBtn = document.createElement('button');
        killBtn.className = 'sh-btn sh-btn-outline sh-btn-sm';
        killBtn.textContent = 'End Task';
        killBtn.addEventListener('click', () => {
          orbit.send({ type: 'proc_kill', pid: p.pid });
          const generation = sessionGeneration;
          setTimeout(() => {
            if (generation === sessionGeneration && !$('tabProcesses').classList.contains('hidden')) {
              orbit.send({ type: 'proc_list' });
            }
          }, 400);
        });

        row.appendChild(left);
        row.appendChild(killBtn);
        container.appendChild(row);
      }
    }
  });

  // ============================================================================
  // Frameless Window, Settings Popover & Auto-Update Controls
  // ============================================================================
  $('winMinBtn')?.addEventListener('click', () => orbit.minimizeWindow?.());
  $('winMaxBtn')?.addEventListener('click', () => orbit.maximizeWindow?.());
  $('winCloseBtn')?.addEventListener('click', () => orbit.closeWindow?.());

  function setSettingsOpen(open) {
    const popover = $('settingsPopover');
    const backdrop = $('settingsBackdrop');
    const gearBtn = $('checkUpdatesCircleBtn');
    if (!popover || !backdrop || !gearBtn) return;
    popover.classList.toggle('hidden', !open);
    backdrop.classList.toggle('hidden', !open);
    gearBtn.classList.toggle('is-open', open);
    gearBtn.setAttribute('aria-expanded', String(open));
    if (!open) showStreamShortcuts(); // stop waiting for a key press
  }

  $('macMonitorKeys').addEventListener('click', async () => {
    try { await orbit.setupMonitorKeys(); }
    catch (error) { showBanner(error.message); }
  });

  // Settings: the two Mac stream shortcuts. Click one, then press the new keys. Esc cancels.
  let streamShortcuts = {};
  let recordingShortcut = null; // the button waiting for a key press
  function showStreamShortcuts(shortcuts = streamShortcuts) {
    streamShortcuts = shortcuts;
    recordingShortcut = null;
    const keys = (action) => OrbitShortcuts.formatAccelerator(streamShortcuts[action]);
    document.querySelectorAll('.shortcut-btn').forEach((btn) => { btn.textContent = keys(btn.dataset.shortcut); });
    $('streamShortcutHint').textContent = `${keys('release')} brings you back to your Mac and ${keys('close')} closes the stream.`;
  }
  document.querySelectorAll('.shortcut-btn').forEach((btn) => btn.addEventListener('click', () => {
    showStreamShortcuts();
    recordingShortcut = btn;
    btn.textContent = 'Press keys…';
  }));
  document.addEventListener('keydown', async (e) => {
    if (!recordingShortcut) return;
    e.preventDefault();
    e.stopPropagation(); // keep Esc from also closing Settings
    const accelerator = OrbitShortcuts.acceleratorFromKeyEvent(e);
    if (!accelerator && e.key !== 'Escape') return; // only modifier keys are down so far
    const action = recordingShortcut.dataset.shortcut;
    showStreamShortcuts();
    if (!accelerator) return;
    try { showStreamShortcuts((await orbit.setStreamShortcut(action, accelerator)).streamShortcuts); }
    catch (error) { showBanner(error.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')); }
  }, true);

  $('checkUpdatesCircleBtn')?.addEventListener('click', () => {
    const isOpen = !$('settingsPopover')?.classList.contains('hidden');
    playTactileSound(isOpen ? 'switch-off' : 'switch-on');
    setSettingsOpen(!isOpen);
  });

  $('settingsBackdrop')?.addEventListener('click', () => {
    playTactileSound('tick');
    setSettingsOpen(false);
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('settingsPopover')?.classList.contains('hidden')) {
      setSettingsOpen(false);
    }
  });

  // Saving Mac preferences must never relaunch the active Moonlight process.
  async function saveQuality(mode) {
    try {
      const saved = await orbit.setStreamSettings({ qualityMode: mode });
      syncQualityButtons(saved.qualityMode);
      if (inSession) $('nextStreamHint').classList.remove('hidden');
    } catch (error) {
      showBanner(error.message);
      const previous = document.querySelector('#settingsQualitySegment .seg-btn.active');
      if (previous) syncQualityButtons(previous.dataset.quality);
    }
  }

  function syncQualityButtons(mode) {
    document.querySelectorAll('#settingsQualitySegment .seg-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.quality === mode);
    });
    if ($('sessionQualitySelect')) {
      $('sessionQualitySelect').value = mode;
    }
  }

  const macFields = ['windowMode', 'systemKeys', 'streamSize', 'crispRate'];
  function showMacSettings(settings) {
    for (const field of macFields) $(field).value = settings[field];
    const spaces = settings.windowMode === 'spaces';
    $('spacesKeys').classList.toggle('hidden', !spaces);
    $('macMonitorKeys').classList.toggle('hidden', spaces);
    $('systemKeys').options[0].textContent = spaces ? 'Send edit keys to PC' : 'In a window';
  }
  for (const field of macFields) {
    $(field).addEventListener('change', async () => {
      try {
        const saved = await orbit.setStreamSettings({ macStream: { [field]: $(field).value } });
        showMacSettings(saved.macStream);
        if (inSession) $('nextStreamHint').classList.remove('hidden');
      } catch (error) {
        showBanner(error.message);
        showMacSettings((await orbit.getAppInfo()).clientConfig.macStream);
      }
    });
  }

  document.querySelectorAll('#settingsQualitySegment .seg-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      playTactileSound('tab');
      await saveQuality(btn.dataset.quality);
    });
  });

  // Settings Popover: Tactile UI Sounds Toggle
  if ($('soundEffectsToggle')) {
    $('soundEffectsToggle').checked = tactileSoundsEnabled;
    $('soundEffectsToggle').addEventListener('change', (e) => {
      tactileSoundsEnabled = e.target.checked;
      localStorage.setItem('orbit_tactile_sounds', String(tactileSoundsEnabled));
      if (tactileSoundsEnabled) playTactileSound('switch-on');
    });
  }

  // Settings Popover: Keep PC Awake Sync
  $('settingsKeepAwakeToggle')?.addEventListener('change', (e) => {
    const checked = e.target.checked;
    playTactileSound(checked ? 'switch-on' : 'switch-off');
    if ($('keepAwakeToggle')) $('keepAwakeToggle').checked = checked;
    orbit.setKeepAwake(checked);
  });

  // Settings Popover: Re-apply administrator service
  $('settingsRepairAdminBtn')?.addEventListener('click', () => {
    playTactileSound('tick');
    applyAdminService();
  });

  // Settings Popover: Check Updates Button
  $('settingsCheckUpdatesBtn')?.addEventListener('click', () => {
    playTactileSound('tick');
    $('checkUpdatesBtn')?.click();
  });

  $('checkUpdatesBtn').addEventListener('click', async () => {
    playTactileSound('tick');
    const btn = $('checkUpdatesBtn');
    const popBtn = $('settingsCheckUpdatesBtn');
    const prev = btn.textContent;
    btn.textContent = 'Checking...';
    btn.disabled = true;
    if (popBtn) {
      popBtn.textContent = 'Checking...';
      popBtn.disabled = true;
    }
    try {
      const res = await orbit.checkForUpdates();
      if (res && res.commit) {
        $('updateVersionLabel').textContent = `Automatic · ${res.commit}`;
        if ($('settingsCommitBadge')) $('settingsCommitBadge').textContent = `v1.0 · ${res.commit}`;
      }
      if (res && res.message) {
        showBanner(res.message);
      }
    } catch {
      showBanner('Update check complete.');
    } finally {
      btn.textContent = prev;
      btn.disabled = false;
      if (popBtn) {
        popBtn.textContent = 'Check now';
        popBtn.disabled = false;
      }
    }
  });

  if (orbit.onUpdateEvent) {
    orbit.onUpdateEvent((evt) => {
      if (evt && evt.commit) {
        $('updateVersionLabel').textContent = `Automatic · ${evt.commit}`;
        if ($('settingsCommitBadge')) $('settingsCommitBadge').textContent = `v1.0 · ${evt.commit}`;
      }
      if (evt && evt.message) {
        showBanner(evt.message);
      }
    });
  }

  async function init() {
    const info = await orbit.getAppInfo();
    isWindows = Boolean(info.isWindows);
    const qMode = info.clientConfig?.qualityMode || 'crisp';
    syncQualityButtons(qMode);
    if (isMac) showMacSettings(info.clientConfig.macStream);
    showStreamShortcuts(info.clientConfig?.streamShortcuts);

    if (!isWindows) {
      $('modeHostBtn').classList.add('hidden');
      setMode('client');
    } else {
      setMode('host');
      orbit.setKeepAwake(true);
    }
  }

  init();
})();
