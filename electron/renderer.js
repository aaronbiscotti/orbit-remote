/* global orbit */
(() => {
  let isWindows = false;
  let currentMode;
  let inSession = false;
  const isMac = navigator.platform.startsWith('Mac');
  let hasVideoProfile = false;
  let sessionGeneration = 0;
  let currentFileParentPath = '';
  let currentFilePath = '';
  let pendingPair;
  let lastPairedSignature = null;
  let toastTimeout = null;
  let audioCtx = null;

  const $ = (id) => document.getElementById(id);
  document.documentElement.classList.toggle('mac', isMac);
  const soundToggle = $('soundEffectsToggle');
  soundToggle.checked = localStorage.getItem('orbit_tactile_sounds') !== 'false';

  // Waveform, start and end frequencies in Hz, gain and duration in seconds.
  // The short ramp to near silence prevents a click when the oscillator stops.
  const cues = {
    tab: ['sine', 580, 840, 0.032, 0.022],
    'switch-on': ['triangle', 520, 880, 0.035, 0.028],
    'switch-off': ['triangle', 720, 420, 0.03, 0.026],
    pop: ['sine', 640, 980, 0.04, 0.038],
    tick: ['sine', 500, 190, 0.028, 0.014]
  };

  function playTactileSound(kind) {
    if (!soundToggle.checked) return;
    try {
      audioCtx ??= new AudioContext();
      if (audioCtx.state === 'suspended') audioCtx.resume();
      const [wave, start, end, volume, duration] = cues[kind];
      const now = audioCtx.currentTime;
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.type = wave;
      osc.frequency.setValueAtTime(start, now);
      osc.frequency.exponentialRampToValueAtTime(end, now + duration - 0.002);
      gain.gain.setValueAtTime(volume, now);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);
      osc.start(now);
      osc.stop(now + duration + 0.002);
    } catch (error) {
      console.warn('Could not play UI sound', error);
    }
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

  function setMode(mode) {
    if (mode === currentMode) return;
    if (currentMode) playTactileSound('tab');
    currentMode = mode;
    $('modeHostBtn').classList.toggle('active', mode === 'host');
    $('modeClientBtn').classList.toggle('active', mode === 'client');

    $('hostView').classList.toggle('hidden', mode !== 'host');
    $('clientHomeView').classList.toggle('hidden', mode !== 'client');

    refreshHostStatus();
    if (mode === 'client') refreshPcCards();
  }

  $('modeHostBtn').addEventListener('click', () => setMode('host'));
  $('modeClientBtn').addEventListener('click', () => setMode('client'));

  // This PC (Windows Host)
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

      const ip = st.network?.primaryAddress;
      const reachable = ip && ip !== '127.0.0.1';
      $('hostPrimaryIp').textContent = reachable ? ip : 'No network address';
      $('copyPrimaryIpBtn').disabled = !reachable;

      const dot = $('hostStatusDot');
      const statusLabel = $('hostStatusLabel');
      if (st.running) {
        dot.className = 'dot online';
        statusLabel.textContent = st.activeSessions > 0 ? `${st.activeSessions} connected` : 'Online';
      } else {
        dot.className = 'dot';
        statusLabel.textContent = 'Starting...';
      }

      if (!$('settingsRepairAdminBtn').disabled) showAdminStatus(st.privilege);
      pendingPair = st.pendingPairs?.[0];
      const hint = $('pendingPairHint');
      hint.textContent = pendingPair ? `${pendingPair.name || 'Mac'} waiting` : '4-digit PIN';
      hint.classList.toggle('active-wait', Boolean(pendingPair));

      showPairedDevices(st.pairedClients);
    } catch {
      $('hostStatusLabel').textContent = 'Unavailable';
      $('hostStatusDot').classList.remove('online');
    } finally {
      hostRefreshing = false;
      if (hostVisible()) hostTimer = setTimeout(refreshHostStatus, 5000);
    }
  }

  function showPairedDevices(paired = []) {
    // Polls with unchanged device IDs and names should leave focused Remove buttons intact.
    const signature = JSON.stringify(paired);
    if (signature === lastPairedSignature) return;
    lastPairedSignature = signature;
    $('pairedDevicesSection').classList.toggle('hidden', paired.length === 0);
    const listEl = $('pairedClientsList');
    listEl.textContent = '';
    for (const item of paired) {
      const row = document.createElement('div');
      row.className = 'paired-item';

      const left = document.createElement('div');
      left.className = 'item-left';

      const dot = document.createElement('span');
      dot.className = 'dot online';

      const nameSpan = document.createElement('span');
      nameSpan.className = 'item-title';
      nameSpan.textContent = item.name || 'Mac';

      left.appendChild(dot);
      left.appendChild(nameSpan);

      const btn = document.createElement('button');
      btn.className = 'section-link';
      btn.textContent = 'Remove';
      btn.addEventListener('click', async () => {
        playTactileSound('tick');
        btn.disabled = true;
        try {
          const result = await orbit.revokeClient(item.uuid);
          if (!result.ok) showBanner('The PC could not remove this device.');
          await refreshHostStatus();
        } catch (error) {
          showBanner(error.message);
        } finally {
          btn.disabled = false;
        }
      });

      row.appendChild(left);
      row.appendChild(btn);
      listEl.appendChild(row);
    }
  }

  $('copyPrimaryIpBtn').addEventListener('click', async () => {
    try {
      await orbit.copyText($('hostPrimaryIp').textContent);
    } catch (error) {
      return showBanner(error.message);
    }
    playTactileSound('pop');
    const btn = $('copyPrimaryIpBtn');
    const label = $('copyPrimaryIpText');
    btn.classList.add('pop-success');
    label.textContent = 'Copied';
    setTimeout(() => {
      btn.classList.remove('pop-success');
      label.textContent = 'Copy';
    }, 1400);
  });

  function showAdminStatus(privilege) {
    const active = privilege === 'SYSTEM' || privilege === 'Administrator';
    $('adminRowItem').disabled = false;
    $('enableSystemAccess').classList.toggle('hidden', active);
    $('adminStatusText').textContent = active ? 'Active' : 'Standard';
    $('settingsRepairAdminBtn').textContent = active ? 'Active · Re-apply' : 'Enable';
  }

  async function applyAdminService() {
    playTactileSound('tick');
    const repair = $('settingsRepairAdminBtn');
    const row = $('adminRowItem');
    repair.disabled = row.disabled = true;
    const previousLabel = repair.textContent;
    repair.textContent = 'Applying…';
    try {
      const result = await orbit.enableSystemAccess();
      showAdminStatus(result.privilege);
      showBanner('Administrator service is active.');
    } catch (error) {
      repair.textContent = previousLabel;
      showBanner(error.message || 'Could not enable administrator access.');
    } finally {
      repair.disabled = row.disabled = false;
      refreshHostStatus();
    }
  }

  $('adminRowItem').addEventListener('click', () => {
    if ($('enableSystemAccess').classList.contains('hidden')) showBanner('Administrator service is active.');
    else applyAdminService();
  });
  $('settingsRepairAdminBtn').addEventListener('click', applyAdminService);

  $('hostPairBtn').addEventListener('click', async () => {
    const pin = $('hostPinInput').value.replace(/\D/g, '');
    if (pin.length !== 4) {
      showBanner('Enter the 4-digit PIN shown on your Mac.');
      return;
    }
    try {
      $('hostPairBtn').disabled = true;
      if (!pendingPair) await refreshHostStatus();
      if (!pendingPair) return showBanner('Start pairing in Orbit on your Mac first.');
      await orbit.pairMac(pendingPair.id, pin, pendingPair.name);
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

  const wakeSwitches = [$('keepAwakeToggle'), $('settingsKeepAwakeToggle')];
  for (const toggle of wakeSwitches) {
    toggle.addEventListener('change', () => {
      playTactileSound(toggle.checked ? 'switch-on' : 'switch-off');
      for (const control of wakeSwitches) control.checked = toggle.checked;
      orbit.setKeepAwake(toggle.checked);
    });
  }

  // Main merges discovery into the current saved list before returning cards.
  async function refreshPcCards() {
    const button = $('refreshPcsBtn');
    if (button.disabled) return;
    button.disabled = true;
    try {
      renderPcCards(await orbit.listPcs());
    } catch (error) {
      showBanner(error.message);
    } finally {
      button.disabled = false;
    }
  }

  function renderPcCards(list) {
    const grid = $('pcCardsGrid');
    grid.textContent = '';
    $('emptyPcState').classList.toggle('hidden', list.length !== 0);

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
      let status = 'Checking…';
      if (pc.online === true) status = pc.paired ? 'Paired' : 'Ready to pair';
      if (pc.online === false) status = pc.canTryVideo ? 'Control offline' : 'Offline';
      // Show the address under the name only when the name isn't already the address.
      subEl.textContent = shownName === pc.address ? status : `${pc.address} · ${status}`;

      textGroup.appendChild(nameEl);
      textGroup.appendChild(subEl);

      left.appendChild(dot);
      left.appendChild(textGroup);

      const actions = document.createElement('div');
      actions.className = 'row-gap-sm';

      const mainBtn = document.createElement('button');
      mainBtn.className = pc.paired ? 'accent-pill-btn sh-btn-sm' : 'soft-pill-btn sh-btn-sm';
      mainBtn.textContent = pc.canTryVideo ? 'Try video' : (pc.paired ? 'Connect' : 'Pair');
      mainBtn.disabled = !pc.online && !pc.canTryVideo;
      mainBtn.addEventListener('click', () => {
        if (pc.paired) {
          startSession(pc.address, shownName);
        } else {
          beginClientPairing(pc.address, shownName);
        }
      });

      const delBtn = document.createElement('button');
      delBtn.className = 'sh-btn-icon';
      delBtn.title = 'Remove PC';
      delBtn.textContent = '✕';
      delBtn.addEventListener('click', async () => {
        // Removing forgets the pairing and stream settings, so ask first.
        if (!confirm(`Remove ${shownName}? You will need to pair it again.`)) return;
        try {
          renderPcCards(await orbit.removePc(pc.address));
        } catch (error) {
          showBanner(error.message);
        }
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
      renderPcCards(await orbit.addPc(addr));
      $('addPcAddressInput').value = '';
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
      $('pairModalHostLabel').textContent = label;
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
      renderPcCards(data.computers);
    } else {
      showBanner(data.error || 'Pairing did not complete.');
    }
  });

  // Remote session
  function showDesktopPanel(id) {
    for (const panel of ['connectingPanel', 'controlOnlyPanel', 'externalStreamPanel']) {
      $(panel).classList.toggle('hidden', panel !== id);
    }
    $('streamTools').classList.toggle('hidden', id !== 'externalStreamPanel');
  }

  async function startSession(address, label) {
    const generation = ++sessionGeneration;
    inSession = true;
    clearTimeout(hostTimer);
    $('homeShell').classList.add('hidden');
    $('sessionView').classList.remove('hidden');
    $('headerTitle').textContent = label;
    $('headerTitle').title = label;
    $('connectingPanel').textContent = 'Connecting to PC…';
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

  function streamControls({ spaces = false, requested }, fallback = false) {
    showDesktopPanel('externalStreamPanel');
    $('streamHeading').textContent = spaces ? 'Two Mac Spaces' : requested ? 'Moonlight' : 'Stream unavailable';
    $('streamActionLabel').textContent = spaces ? 'Monitor 1' : requested ? 'Open stream window' : 'Try again';
    $('openStreamWindowBtn').className = spaces ? 'monitor-choice' : 'accent-pill-btn';
    $('openSecondSpace').classList.toggle('hidden', !spaces);
    $('useSingleWindow').classList.toggle('hidden', !fallback);
    $('spacesHelp').classList.toggle('hidden', !spaces);
    $('moonlightKeys').classList.toggle('hidden', spaces);
    $('streamDetailsBtn').classList.toggle('hidden', !requested);
    if (!requested) $('streamDetails').togglePopover(false);
    $('currentStreamProfile').textContent = requested ? 'Requested ' + [
      requested.resolution, requested.fps + ' fps', requested.kbps / 1000 + ' Mbps',
      requested.codec, requested.route
    ].filter(Boolean).join(' · ') : '';
  }

  async function startGpuVideo(singleWindow = false) {
    const generation = sessionGeneration;
    const spaces = !singleWindow && $('windowMode').value === 'spaces';
    $('connectingPanel').textContent = spaces ? 'Opening Two Mac Spaces…' : 'Opening Moonlight…';
    showDesktopPanel('connectingPanel');
    let info;
    try {
      info = await orbit.startVideo({ singleWindow });
    } catch (error) {
      if (generation !== sessionGeneration) return;
      streamControls({}, spaces);
      $('externalStreamStatus').textContent = error.message;
      return;
    }
    if (generation !== sessionGeneration) return;
    streamControls(info);
    $('externalStreamStatus').textContent = info.spaces
      ? 'Choose a monitor to bring it forward.'
      : 'Your desktop opens in a separate Moonlight window.';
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
    } catch (error) {
      if (generation === sessionGeneration) $('externalStreamStatus').textContent = error.message;
    }
  }
  $('openPairedMoonlight').addEventListener('click', () => startGpuVideo(true));
  $('openStreamWindowBtn').addEventListener('click', () => openStream(0));
  $('openSecondSpace').addEventListener('click', () => openStream(1));
  $('useSingleWindow').addEventListener('click', () => openStream(0, true));
  orbit.onVideoStatus(status => {
    if (inSession && status.type === 'closed') {
      streamControls({}, hasVideoProfile && $('windowMode').value === 'spaces');
      $('externalStreamStatus').textContent = status.message;
    }
  });

  function exitSessionUi(refresh = true) {
    sessionGeneration++;
    $('streamDetails').togglePopover(false);
    tabRequest++;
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
    $('bannerBar').classList.add('hidden');

    if (refresh) refreshPcCards();
  }

  $('disconnectBtn').addEventListener('click', async () => {
    const generation = sessionGeneration;
    try {
      await orbit.disconnectSession();
      if (generation === sessionGeneration) exitSessionUi(false);
    } catch (error) {
      if (generation === sessionGeneration) showBanner(error.message);
    }
  });

  orbit.onDisconnected((info) => {
    if (inSession) {
      exitSessionUi();
      showBanner((info && info.reason) || 'Session ended.');
    }
  });

  function showSessionTab(tabName) {
    document.querySelectorAll('.session-tab').forEach((btn) => {
      const active = btn.dataset.tab === tabName;
      btn.classList.toggle('active', active);
      btn.ariaPressed = String(active);
    });
    $('tabDesktop').classList.toggle('hidden', tabName !== 'desktop');
    $('tabTerminal').classList.toggle('hidden', tabName !== 'terminal');
    $('tabFiles').classList.toggle('hidden', tabName !== 'files');
    $('tabProcesses').classList.toggle('hidden', tabName !== 'processes');
  }

  // Connecting control may take longer than the user's next tab selection.
  let tabRequest = 0;
  async function switchSessionTab(tabName) {
    const request = ++tabRequest;
    try {
      if (tabName !== 'desktop') await orbit.ensureControl();
    } catch (error) {
      if (request === tabRequest) showBanner(error.message);
      return;
    }
    if (request !== tabRequest) return;
    showSessionTab(tabName);
    if (tabName === 'terminal') $('termInput').focus();
    if (tabName === 'files') orbit.send({ type: 'fs_list', path: currentFilePath });
    if (tabName === 'processes') orbit.send({ type: 'proc_list' });
  }

  document.querySelectorAll('.session-tab').forEach((btn) => {
    btn.addEventListener('click', () => switchSessionTab(btn.dataset.tab));
  });

  // Session Toolbar Actions
  $('sasBtn').addEventListener('click', () => {
    orbit.send({ type: 'sas' });
  });

  $('sessionQualitySelect').addEventListener('change', e => savePreferences({ qualityMode: e.target.value }));

  $('syncClipBtn').addEventListener('click', async () => {
    const generation = sessionGeneration;
    try {
      const result = await orbit.syncClipboardToPc();
      if (generation === sessionGeneration) showBanner(result.ok ? 'Clipboard sent.' : 'No clipboard text sent.');
    } catch (error) {
      if (generation === sessionGeneration) showBanner(error.message);
    }
  });

  // Terminal, Files & Processes Events
  function appendTerm(text) {
    const out = $('termOutput');
    out.append(text);
    out.scrollTop = out.scrollHeight;
  }

  $('sendTermBtn').addEventListener('click', () => {
    const cmd = $('termInput').value.trim();
    if (!cmd) return;
    const shell = $('termShellSelect').value;
    appendTerm(`\n${shell === 'cmd' ? 'CMD' : 'PS'}> ${cmd}\n`);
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
    orbit.send({ type: 'fs_list', path: currentFileParentPath });
  });

  $('fileRefreshBtn').addEventListener('click', () => {
    orbit.send({ type: 'fs_list', path: currentFilePath });
  });

  $('fileUploadBtn').addEventListener('click', async () => {
    if (!currentFilePath) {
      showBanner('Open a drive or folder first before uploading.');
      return;
    }
    const generation = sessionGeneration;
    try {
      const result = await orbit.uploadFileDialog(currentFilePath);
      if (generation === sessionGeneration && result.ok) showBanner(`Uploading ${result.name}…`);
    } catch (error) {
      if (generation === sessionGeneration) showBanner(error.message);
    }
  });

  $('procRefreshBtn').addEventListener('click', () => {
    orbit.send({ type: 'proc_list' });
  });

  $('powerLockBtn').addEventListener('click', () => {
    orbit.send({ type: 'sys_power', action: 'lock' });
  });

  $('powerRestartBtn').addEventListener('click', () => {
    orbit.send({ type: 'sys_power', action: 'restart' });
  });

  orbit.onEvent((msg) => {
    if (!inSession) return;
    if (msg.error) { showBanner(msg.error); return; }
    if (msg.type === 'sys_power_result') {
      showBanner(msg.ok ? `PC accepted the ${msg.action} request.` : `PC could not ${msg.action}.`);
    } else if (msg.type === 'sas_result') {
      showBanner(msg.ok ? 'PC accepted Ctrl+Alt+Del.' : 'PC could not send Ctrl+Alt+Del.');
    } else if (msg.type === 'proc_kill_result') {
      if (!msg.ok) showBanner(`Could not end process ${msg.pid}.`);
      else if (!$('tabProcesses').classList.contains('hidden')) orbit.send({ type: 'proc_list' });
    } else if (msg.type === 'exec_result') {
      if (msg.stdout) appendTerm(msg.stdout);
      if (msg.stderr) appendTerm(msg.stderr);
      if (msg.exitCode) appendTerm(`\nExit code ${msg.exitCode}\n`);
    } else if (msg.type === 'fs_list_result') {
      currentFilePath = msg.path || '';
      currentFileParentPath = msg.parent || '';
      $('fileCurrentPath').textContent = currentFilePath || 'Computer (Drives)';

      const container = $('fileListContainer');
      container.textContent = '';
      const entries = msg.entries || [];
      for (const item of entries) {
        const row = document.createElement('div');
        row.className = 'table-row';

        const name = document.createElement('span');
        name.className = 'item-title';
        name.textContent = item.name;
        const right = document.createElement('div');
        right.className = 'row-gap-sm';
        if (!item.isDir && Number.isFinite(item.size)) {
          const size = document.createElement('span');
          size.className = 'footer-muted';
          size.textContent = `${Math.ceil(item.size / 1024).toLocaleString()} KiB`;
          right.appendChild(size);
        }
        const action = document.createElement('button');
        action.className = 'soft-pill-btn sh-btn-sm';
        action.textContent = item.isDir ? 'Open' : 'Download';
        action.addEventListener('click', () => {
          orbit.send({ type: item.isDir ? 'fs_list' : 'fs_download', path: item.path });
          if (!item.isDir) showBanner(`Downloading ${item.name} to Downloads…`);
        });
        right.appendChild(action);
        row.appendChild(name);
        row.appendChild(right);
        container.appendChild(row);
      }
    } else if (msg.type === 'download_saved') {
      showBanner(`Downloaded to ${msg.path}`);
    } else if (msg.type === 'fs_upload_result') {
      if (msg.ok) {
        showBanner('Upload complete.');
        if (!$('tabFiles').classList.contains('hidden')) orbit.send({ type: 'fs_list', path: currentFilePath });
      } else {
        showBanner('Upload failed.');
      }
    } else if (msg.type === 'proc_list_result') {
      const container = $('procListContainer');
      container.textContent = '';
      const procs = msg.processes || [];
      for (const p of procs) {
        const row = document.createElement('div');
        row.className = 'table-row';

        const left = document.createElement('div');
        const title = document.createElement('div');
        title.className = 'item-title';
        title.textContent = p.title ? `${p.name} · ${p.title}` : p.name;
        const sub = document.createElement('div');
        sub.className = 'item-sub';
        sub.textContent = `PID ${p.pid} · ${p.memoryMb} MB`;
        left.appendChild(title);
        left.appendChild(sub);

        const killBtn = document.createElement('button');
        killBtn.className = 'soft-pill-btn sh-btn-sm';
        killBtn.textContent = 'End Task';
        killBtn.addEventListener('click', () => {
          orbit.send({ type: 'proc_kill', pid: p.pid });
        });

        row.appendChild(left);
        row.appendChild(killBtn);
        container.appendChild(row);
      }
    }
  });

  // Frameless Window, Settings Popover & Auto-Update Controls
  $('winMinBtn').addEventListener('click', () => orbit.minimizeWindow());
  $('winMaxBtn').addEventListener('click', () => orbit.maximizeWindow());
  $('winCloseBtn').addEventListener('click', () => orbit.closeWindow());

  function setSettingsOpen(open) {
    const popover = $('settingsPopover');
    const backdrop = $('settingsBackdrop');
    const gearBtn = $('checkUpdatesCircleBtn');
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
    $('releaseKeys').textContent = keys('release');
    $('closeKeys').textContent = keys('close');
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

  $('checkUpdatesCircleBtn').addEventListener('click', () => {
    const isOpen = !$('settingsPopover').classList.contains('hidden');
    playTactileSound(isOpen ? 'switch-off' : 'switch-on');
    setSettingsOpen(!isOpen);
  });

  $('settingsBackdrop').addEventListener('click', () => {
    playTactileSound('tick');
    setSettingsOpen(false);
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('settingsPopover').classList.contains('hidden')) {
      setSettingsOpen(false);
    }
  });

  const macFields = ['windowMode', 'systemKeys', 'streamSize', 'crispRate'];
  const qualityButtons = document.querySelectorAll('#settingsQualitySegment .seg-btn');
  function showPreferences({ qualityMode, macStream }) {
    for (const button of qualityButtons) button.classList.toggle('active', button.dataset.quality === qualityMode);
    $('sessionQualitySelect').value = qualityMode;
    if (!isMac) return;
    for (const field of macFields) $(field).value = macStream[field];
    const spaces = macStream.windowMode === 'spaces';
    $('spacesKeys').classList.toggle('hidden', !spaces);
    $('macMonitorKeys').classList.toggle('hidden', spaces);
    $('systemKeys').options[0].textContent = spaces ? 'Send edit keys to PC' : 'In a window';
  }

  // Stream preferences are saved for the next launch, never reapplied to an active player.
  let preferenceRequest = 0;
  async function savePreferences(changes) {
    const request = ++preferenceRequest;
    try {
      const settings = await orbit.setStreamSettings(changes);
      if (request !== preferenceRequest) return;
      showPreferences(settings);
      if (inSession) $('nextStreamHint').classList.remove('hidden');
    } catch (error) {
      if (request !== preferenceRequest) return;
      showBanner(error.message);
      try {
        const info = await orbit.getAppInfo();
        if (request === preferenceRequest) showPreferences(info.clientConfig);
      } catch (readError) {
        if (request === preferenceRequest) showBanner(readError.message);
      }
    }
  }

  for (const field of macFields) {
    $(field).addEventListener('change', () => savePreferences({ macStream: { [field]: $(field).value } }));
  }

  for (const button of qualityButtons) {
    button.addEventListener('click', () => {
      playTactileSound('tab');
      savePreferences({ qualityMode: button.dataset.quality });
    });
  }

  soundToggle.addEventListener('change', () => {
    localStorage.setItem('orbit_tactile_sounds', String(soundToggle.checked));
    playTactileSound('switch-on');
  });

  function showUpdate({ commit, message }) {
    if (commit) {
      $('updateVersionLabel').textContent = `Automatic · ${commit}`;
      $('settingsCommitBadge').textContent = commit;
      $('settingsCommitBadge').classList.remove('hidden');
    }
    showBanner(message);
  }
  orbit.onUpdateEvent(showUpdate);

  $('updatesRowItem').addEventListener('click', () => $('checkUpdatesBtn').click());
  $('settingsCheckUpdatesBtn').addEventListener('click', () => $('checkUpdatesBtn').click());

  $('checkUpdatesBtn').addEventListener('click', async () => {
    playTactileSound('tick');
    const btn = $('checkUpdatesBtn');
    const popBtn = $('settingsCheckUpdatesBtn');
    btn.disabled = popBtn.disabled = true;
    btn.textContent = popBtn.textContent = 'Checking…';
    try {
      showUpdate(await orbit.checkForUpdates());
    } catch (error) {
      showBanner(error.message || 'Update check failed.');
    } finally {
      btn.textContent = 'Check for updates';
      popBtn.textContent = 'Check now';
      btn.disabled = popBtn.disabled = false;
    }
  });

  async function init() {
    const info = await orbit.getAppInfo();
    isWindows = info.isWindows;
    showPreferences(info.clientConfig);
    showStreamShortcuts(info.clientConfig.streamShortcuts);
    if (isWindows) {
      setMode('host');
      orbit.setKeepAwake(true);
    } else {
      // A paired GPU profile can stream while control discovery is still pending.
      renderPcCards(info.clientConfig.computers);
      setMode('client');
    }
  }

  init().catch(error => showBanner(error.message));
})();
