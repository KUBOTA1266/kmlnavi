/* KMLナビ 無線（全員無線＝押して話す ＋ 班の同時通話）
   声の中継は Cloudflare Realtime SFU。サーバー（_worker.js）の /api/rtc が中継の受付を代わりに行い、/api/radio が「誰がいるか・班の編成」を配る。
   1台が出す声は2本：all（全員無線・押している間だけ）と grp（班の同時通話・話せる人だけ）。
   聞く側は、全員の all と、同じ班で「話す」役の人の grp だけを受け取る。 */
(function () {
  'use strict';
  function waitIce(pc, ms) {
    return new Promise(function (ok) {
      if (pc.iceGatheringState === 'complete') return ok();
      var t = setTimeout(done, ms);
      function done() { clearTimeout(t); pc.removeEventListener('icegatheringstatechange', ch); ok(); }
      function ch() { if (pc.iceGatheringState === 'complete') done(); }
      pc.addEventListener('icegatheringstatechange', ch);
    });
  }
  // 2 seconds of silence (8 kHz, 8 bit). Playing it in a loop makes this page the one that the earphone / car buttons talk to.
  function silentWav() {
    var n = 16000, b = new Uint8Array(44 + n), v = new DataView(b.buffer);
    function w(o, t) { for (var i = 0; i < t.length; i++) b[o + i] = t.charCodeAt(i); }
    w(0, 'RIFF'); v.setUint32(4, 36 + n, true); w(8, 'WAVE'); w(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, 8000, true); v.setUint32(28, 8000, true); v.setUint16(32, 1, true); v.setUint16(34, 8, true); w(36, 'data'); v.setUint32(40, n, true);
    for (var i = 0; i < n; i++) b[44 + i] = 128;
    return URL.createObjectURL(new Blob([b], { type: 'audio/wav' }));
  }
  function hwKey(e) {
    var t = e.target, tag = t && t.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (t && t.isContentEditable)) return false;
    return e.code === 'Space' || e.key === ' ' || e.key === 'Spacebar';
  }
  function Radio(o) {
    // o: { post(path, body) -> Promise<json>, get(path) -> Promise<json>, dev, name() , admin, canTalkAll() -> bool, onChange(radio) }
    this.o = o; this.on = false; this.ready = false; this.mute = false; this.ptt = false; this.err = '';
    this.state = null; this.group = null; this.role = null; this.pulled = {}; this.mids = {}; this.busy = false; this.speaking = []; this.micLv = 0;
  }
  var R = Radio.prototype;
  R.supported = function () { return !!(window.RTCPeerConnection && navigator.mediaDevices && navigator.mediaDevices.getUserMedia); };
  R.start = function () {
    var self = this;
    if (this.on) return Promise.resolve();
    if (!this.supported()) { this.err = 'この端末・ブラウザでは無線が使えません'; this._ch(); return Promise.resolve(); }
    this.on = true; this.ready = false; this.err = ''; this._ch();
    this._hwOn();
    try { var AC = window.AudioContext || window.webkitAudioContext; this.ac = AC ? new AC() : null; if (this.ac && this.ac.resume) this.ac.resume(); } catch (e) { this.ac = null; }
    // the voice path: STUN, and TURN when the server has a TURN key (it relays over TCP/TLS 443, so it gets through VPNs, blockers and strict Wi-Fi)
    var iceP = this.o.post('/api/rtc', { op: 'ice' }).then(function (j) { return j && Array.isArray(j.iceServers) && j.iceServers.length ? j : null; }, function () { return null; });
    return navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false }).then(function (mic) {
      if (!self.on) { mic.getTracks().forEach(function (t) { t.stop(); }); return; }
      self.mic = mic;
      var t = mic.getAudioTracks()[0];
      self.tAll = t; self.tGrp = t.clone(); self.tAll.enabled = false; self.tGrp.enabled = false;
      self.micAn = self._an(new MediaStream([t]));
      self.tVad = t.clone(); self.tVad.enabled = true; self.vadAn = self._an(new MediaStream([self.tVad])); self.nf = null;
      return iceP;
    }).then(function (ij) {
      if (!self.on || !self.mic) return;
      self.turn = !!(ij && ij.turn);
      var pc = self.pc = new RTCPeerConnection({ iceServers: (ij && ij.iceServers) || [{ urls: 'stun:stun.cloudflare.com:3478' }], bundlePolicy: 'max-bundle' });
      pc.ontrack = function (e) { self._track(e); };
      pc.onconnectionstatechange = function () { if (pc.connectionState === 'failed' && self.on) { self.err = self.turn ? '声の中継につながりません。「無線から出る」→「無線に入る」で入り直してください' : 'この回線・この端末の設定では、無線の声の道が開きません（電波の強さではありません）。VPN・広告ブロックを切るか、管理者に「抜け道（TURN）」を入れてもらってください'; self._ch(); } };
      self.trA = pc.addTransceiver(self.tAll, { direction: 'sendonly' });
      self.trG = pc.addTransceiver(self.tGrp, { direction: 'sendonly' });
      return self.o.post('/api/rtc', { op: 'new' }).then(function (s) {
        if (!s || !s.sessionId) throw new Error(s && s.error === 'no_realtime' ? '無線の準備（Cloudflare Realtime）がまだです' : '無線の中継につながりません');
        self.session = s.sessionId;
        return pc.createOffer();
      }).then(function (of) { return pc.setLocalDescription(of); }).then(function () { return waitIce(pc, 1500); }).then(function () {
        return self.o.post('/api/rtc', { op: 'tracks', session: self.session, body: { sessionDescription: { type: 'offer', sdp: pc.localDescription.sdp },
          tracks: [{ location: 'local', mid: self.trA.mid, trackName: 'all' }, { location: 'local', mid: self.trG.mid, trackName: 'grp' }] } });
      }).then(function (r) {
        if (!r || !r.sessionDescription) throw new Error('無線の中継につながりません');
        return pc.setRemoteDescription(r.sessionDescription);
      }).then(function () {
        self.ready = true; self._ch();
        self._hello();
        self.tH = setInterval(function () { self._hello(); }, 20000);
        self.tP = setInterval(function () { self._poll(); }, 4000);
        self.tL = setInterval(function () { self._levels(); }, 400);
      });
    }).catch(function (e) {
      self.err = e && e.name === 'NotAllowedError' ? 'マイクが使えません。設定で、このブラウザのマイクを「許可」にしてください' : (e && e.message) || '無線を始められませんでした';
      self.stop(true);
    });
  };
  R.stop = function (keepErr) {
    var self = this;
    if (this.session && this.ready) { try { this.o.post('/api/radio', { op: 'bye', dev: this.o.dev }); } catch (e) {} }
    this.on = false; this.ready = false; this.ptt = false; this.state = null; this.group = null; this.role = null; this.speaking = [];
    clearInterval(this.tH); clearInterval(this.tP); clearInterval(this.tL); clearTimeout(this.tPtt);
    this._hwOff();
    Object.keys(this.pulled).forEach(function (k) { var p = self.pulled[k]; if (p.el) { try { p.el.pause(); p.el.srcObject = null; p.el.remove(); } catch (e) {} } });
    this.pulled = {}; this.mids = {};
    if (this.pc) { try { this.pc.close(); } catch (e) {} this.pc = null; }
    if (this.mic) { this.mic.getTracks().forEach(function (t) { t.stop(); }); this.mic = null; }
    if (this.tGrp) { try { this.tGrp.stop(); } catch (e) {} this.tGrp = null; }
    if (this.tVad) { try { this.tVad.stop(); } catch (e) {} this.tVad = null; } this.vadAn = null; clearInterval(this.tVadI);
    if (this.ac && this.ac.close) { try { this.ac.close(); } catch (e) {} this.ac = null; }
    this.session = null;
    if (!keepErr) this.err = '';
    this._ch();
  };
  R.setMute = function (m) { this.mute = !!m; this._mic(); this._ch(); };
  // src: undefined = the button on the screen (hold), 'hw' = earphone / car / keyboard-type button (hands-free)
  R.pttDown = function (src) {
    var self = this;
    if (!this.ready || this.ptt) return false;
    if (this.o.canTalkAll && !this.o.canTalkAll(src)) return false;
    this.ptt = true; this.pttSrc = src || 'screen'; this._mic(); this._beep('on'); this._ch();
    clearTimeout(this.tPtt); clearInterval(this.tVadI);
    if (src === 'hw' || src === 'key') this.tPtt = setTimeout(function () { if (self.ptt) { self.pttUp(); self._say('1分たったので、話すのを終わりました'); } }, 60000);
    if (src === 'hw') this._vadStart();
    return true;
  };
  R.pttUp = function () { if (!this.ptt) return; clearTimeout(this.tPtt); clearInterval(this.tVadI); this.ptt = false; this.pttSrc = null; this._mic(); this._beep('off'); this._ch(); };
  // earphone / car button: ends by itself when you stop talking (2.5 s of quiet after speaking, or 8 s with no voice at all)
  R.VAD_QUIET = 2500; R.VAD_NONE = 8000;
  R._vadStart = function () {
    var self = this, t0 = Date.now(), heard = false, last = t0;
    if (!this.vadAn) return;
    this.tVadI = setInterval(function () {
      if (!self.ptt || self.pttSrc !== 'hw') { clearInterval(self.tVadI); return; }
      var v = lvl(self.vadAn), now = Date.now(), thr = Math.max(0.012, (self.nf || 0.004) * 2.5);
      if (v > thr) { heard = true; last = now; }
      if ((heard && now - last > self.VAD_QUIET) || (!heard && now - t0 > self.VAD_NONE)) { clearInterval(self.tVadI); self.pttUp(); }
    }, 100);
  };
  // background loudness (road noise), learned all the time from the measuring copy
  R._floor = function () {
    if (!this.vadAn) return;
    var v = lvl(this.vadAn);
    if (this.nf == null) this.nf = v; else if (v < this.nf) this.nf = this.nf * 0.6 + v * 0.4; else this.nf += (v - this.nf) * 0.01;
  };
  /* ---------- earphone button, car steering-wheel button, keyboard-type button ---------- */
  R._hwOn = function () {
    var self = this, ms = navigator.mediaSession;
    try { if (!this.sil) { this.sil = new Audio(); this.sil.src = silentWav(); this.sil.loop = true; this.sil.setAttribute('playsinline', ''); } var pr = this.sil.play(); if (pr && pr.catch) pr.catch(function () {}); } catch (e) {}
    if (ms) {
      try { ms.metadata = new MediaMetadata({ title: 'KMLナビ 無線', artist: 'イヤホンのボタン：1回で全員に話す・もう1回で終わり' }); } catch (e) {}
      var t = function () { self.hwToggle(); }, g = function () { self.hwGroup(); };
      [['play', t], ['pause', t], ['stop', t], ['nexttrack', g], ['togglemicrophone', g], ['previoustrack', function () {}]].forEach(function (x) { try { ms.setActionHandler(x[0], x[1]); } catch (e) {} });
      try { ms.playbackState = 'playing'; } catch (e) {}
    }
    if (!this._kd) {
      this._kd = function (e) { if (!self.on || !hwKey(e)) return; e.preventDefault(); if (!e.repeat && !self.ptt) { if (!self.pttDown('key')) self._no(); } };
      this._ku = function (e) { if (!self.on || !hwKey(e)) return; e.preventDefault(); if (self.ptt && self.pttSrc === 'key') self.pttUp(); };
      document.addEventListener('keydown', this._kd, true); document.addEventListener('keyup', this._ku, true);
    }
  };
  R._hwOff = function () {
    var ms = navigator.mediaSession;
    if (this.sil) { try { this.sil.pause(); } catch (e) {} }
    if (ms) { ['play', 'pause', 'stop', 'nexttrack', 'togglemicrophone', 'previoustrack'].forEach(function (a) { try { ms.setActionHandler(a, null); } catch (e) {} }); try { ms.playbackState = 'none'; } catch (e) {} }
  };
  R._keep = function () {
    if (this.sil && this.sil.paused) { var pr = this.sil.play(); if (pr && pr.catch) pr.catch(function () {}); }
    try { navigator.mediaSession.playbackState = 'playing'; } catch (e) {}
  };
  // one press: talk to everyone / one more press: end
  R.hwToggle = function () {
    this._keep();
    if (!this.on) return;
    if (!this.ready) { this._beep('ng'); return; }
    if (this.ptt) { this.pttUp(); return; }
    if (!this.pttDown('hw')) this._no();
  };
  // two presses: in the group, talk <-> listen only (each person decides)
  R.hwGroup = function () {
    this._keep();
    if (!this.ready) return;
    if (this.role !== 'talk') { this._beep('ng'); this._say(this.group ? '聞くだけの設定です' : '班に入っていません'); return; }
    this.setMute(!this.mute); this._say(this.mute ? '班は、聞くだけにしました' : '班で、話せるようにしました');
  };
  R._no = function () { this._beep('ng'); this._say('今は話せません'); };
  R._beep = function (k) {
    var ac = this.ac; if (!ac) return;
    try {
      if (ac.state === 'suspended' && ac.resume) ac.resume();
      var seq = k === 'on' ? [[1046, 0, 0.13]] : k === 'off' ? [[784, 0, 0.08], [784, 0.13, 0.08]] : [[330, 0, 0.3]];
      var t0 = ac.currentTime + 0.01;
      seq.forEach(function (x) {
        var o = ac.createOscillator(), g = ac.createGain();
        o.frequency.value = x[0]; o.connect(g); g.connect(ac.destination);
        g.gain.setValueAtTime(0, t0 + x[1]); g.gain.linearRampToValueAtTime(0.25, t0 + x[1] + 0.01); g.gain.setValueAtTime(0.25, t0 + x[1] + x[2] - 0.02); g.gain.linearRampToValueAtTime(0, t0 + x[1] + x[2]);
        o.start(t0 + x[1]); o.stop(t0 + x[1] + x[2] + 0.02);
      });
    } catch (e) {}
  };
  R._say = function (t) {
    try { if (!window.speechSynthesis) return; var u = new SpeechSynthesisUtterance(t); u.lang = 'ja-JP'; u.rate = 1.1; window.speechSynthesis.speak(u); } catch (e) {}
  };
  R.canTalkGroup = function () { return this.role === 'talk'; };
  R._mic = function () {
    if (this.tGrp) this.tGrp.enabled = !!(this.ready && this.role === 'talk' && !this.mute);
    if (this.tAll) this.tAll.enabled = !!(this.ready && this.ptt);
  };
  R._ch = function () { if (this.o.onChange) try { this.o.onChange(this); } catch (e) {} };
  R._hello = function () {
    var self = this;
    if (!this.ready) return;
    this.o.post('/api/radio', { op: 'hello', dev: this.o.dev, name: (this.o.name && this.o.name()) || '', session: this.session, admin: this.o.admin ? 1 : 0 })
      .then(function (st) { if (st && st.members) self._sync(st); }).catch(function () {});
  };
  R._poll = function () {
    var self = this;
    if (!this.ready || this.busy) return;
    this.o.get('/api/radio').then(function (st) { if (st && st.members) self._sync(st); }).catch(function () {});
  };
  R._sync = function (st) {
    var self = this, me = this.o.dev;
    this.state = st;
    var g = null, role = null;
    (st.groups || []).forEach(function (gr) { (gr.members || []).forEach(function (m) { if (!g && m.dev === me) { g = gr; role = m.role === 'talk' ? 'talk' : 'listen'; } }); });
    this.group = g; this.role = role; this._mic();
    var want = {};
    (st.members || []).forEach(function (m) {
      if (m.dev === me || !m.session) return;
      want[m.session + '|all'] = m;
      if (g) { var gm = (g.members || []).filter(function (x) { return x.dev === m.dev; })[0]; if (gm && gm.role === 'talk') want[m.session + '|grp'] = m; }
    });
    Object.keys(want).forEach(function (k) { if (self.pulled[k]) self.pulled[k].m = want[k]; });
    var add = Object.keys(want).filter(function (k) { return !self.pulled[k]; });
    var rm = Object.keys(this.pulled).filter(function (k) { return !want[k]; });
    this._ch();
    if ((!add.length && !rm.length) || this.busy) return;
    this.busy = true;
    var pc = this.pc;
    var p = Promise.resolve();
    if (rm.length) {
      var mids = rm.map(function (k) { return self.pulled[k].mid; }).filter(function (x) { return x; });
      rm.forEach(function (k) { var q = self.pulled[k]; if (q.el) { try { q.el.pause(); q.el.srcObject = null; q.el.remove(); } catch (e) {} } delete self.mids[q.mid]; delete self.pulled[k]; });
      if (mids.length) p = p.then(function () { return self.o.post('/api/rtc', { op: 'close', session: self.session, mids: mids }); }).catch(function () {});
    }
    if (add.length) {
      p = p.then(function () {
        return self.o.post('/api/rtc', { op: 'tracks', session: self.session, body: { tracks: add.map(function (k) { var s = k.split('|'); return { location: 'remote', sessionId: s[0], trackName: s[1] }; }) } });
      }).then(function (r) {
        if (!r || !self.pc || self.pc !== pc) return;
        (r.tracks || []).forEach(function (t, i) {
          var k = add[i]; if (!k || t.errorCode || !t.mid) return;
          self.mids[t.mid] = k; self.pulled[k] = { mid: t.mid, m: want[k], ch: k.split('|')[1] };
        });
        if (r.requiresImmediateRenegotiation && r.sessionDescription) {
          return pc.setRemoteDescription(r.sessionDescription).then(function () { return pc.createAnswer(); }).then(function (an) { return pc.setLocalDescription(an); })
            .then(function () { return waitIce(pc, 1000); })
            .then(function () { return self.o.post('/api/rtc', { op: 'renego', session: self.session, sdp: pc.localDescription.sdp }); });
        }
      });
    }
    p.catch(function () {}).then(function () { self.busy = false; self._ch(); });
  };
  R._track = function (e) {
    var mid = e.transceiver && e.transceiver.mid, k = this.mids[mid], p = k && this.pulled[k];
    if (!p) return;
    var el = document.createElement('audio');
    el.autoplay = true; el.setAttribute('playsinline', ''); el.style.display = 'none';
    var ms = new MediaStream([e.track]);
    el.srcObject = ms; document.body.appendChild(el);
    var pr = el.play(); if (pr && pr.catch) pr.catch(function () {});
    p.el = el; p.an = this._an(ms);
  };
  R._an = function (ms) {
    if (!this.ac) return null;
    try { var src = this.ac.createMediaStreamSource(ms), an = this.ac.createAnalyser(); an.fftSize = 512; src.connect(an); return { an: an, buf: new Float32Array(an.fftSize) }; } catch (e) { return null; }
  };
  function lvl(a) { if (!a) return 0; a.an.getFloatTimeDomainData(a.buf); var s = 0; for (var i = 0; i < a.buf.length; i++) s += a.buf[i] * a.buf[i]; return Math.sqrt(s / a.buf.length); }
  R._levels = function () {
    var self = this;
    if (this.ac && this.ac.state === 'suspended' && this.ac.resume) try { this.ac.resume(); } catch (e) {}
    this.micLv = (this.tAll && this.tAll.enabled) || (this.tGrp && this.tGrp.enabled) ? lvl(this.micAn) : 0;
    if (!this.ptt) this._floor();
    if (!this.pc || this._stBusy) return;
    this._stBusy = true;
    // who is talking: audio level of each received track, from WebRTC statistics (fallback: Web Audio)
    this.pc.getStats().then(function (st) {
      var byMid = {}, now = Date.now();
      st.forEach(function (x) { if (x.type === 'inbound-rtp' && (x.kind === 'audio' || x.mediaType === 'audio') && x.mid != null) byMid[x.mid] = x; });
      var out = [];
      Object.keys(self.pulled).forEach(function (k) {
        var p = self.pulled[k], x = byMid[p.mid], v;
        // average loudness since the last check (energy / duration), so short words are not missed
        if (x && x.totalAudioEnergy != null && x.totalSamplesDuration != null) {
          var dE = x.totalAudioEnergy - (p._e || 0), dT = x.totalSamplesDuration - (p._d || 0);
          v = p._d != null && dT > 0 ? Math.sqrt(Math.max(0, dE) / dT) : (x.audioLevel || 0);
          p._e = x.totalAudioEnergy; p._d = x.totalSamplesDuration;
        } else v = x && x.audioLevel != null ? x.audioLevel : lvl(p.an);
        p.lv = v; if (v > 0.02) p.lastSpk = now;
        if (p.lastSpk && now - p.lastSpk < 1200) out.push({ name: (p.m && p.m.name) || '名前なし', ch: p.ch, dev: p.m && p.m.dev });
      });
      var key = out.map(function (x) { return x.dev + x.ch; }).join(',') + '|' + (self.micLv > 0.02 ? 1 : 0);
      if (key !== self._lk) { self._lk = key; self.speaking = out; self._ch(); }
    }).catch(function () {}).then(function () { self._stBusy = false; });
  };
  R.label = function () {
    if (!this.on) return '';
    if (this.err) return this.err;
    if (!this.ready) return '無線につないでいます…';
    return this.group ? (this.group.name || '班') + '・' + (this.role === 'talk' && !this.mute ? '話す・聞く' : '聞くだけ') : '全員無線';
  };
  window.KNRadio = Radio;
})();
