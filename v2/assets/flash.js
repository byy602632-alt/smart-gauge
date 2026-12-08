/* ============================================================
   ECU TUNE — flash screen (Honda 110cc-160cc K-Line + Echo Filter)
   ============================================================ */
(function () {
  'use strict';

  const BUILD = 'r6-baud-scan';
  const BLOCK = 256;
  let link = null;
  let mode = 'demo';
  let running = false;
  let built = false;
  /* สถานะสำหรับ “อัดในพื้นหลัง” — จำ progress/log ไว้แม้ออกจากหน้าอัดไฟล์ */
  const flashProgress = { pct: 0, bytes: 0, total: 0 };
  const flashLogBuffer = [];
  let holdTimer = 0, holdStart = 0;
  let baudOverride = 0;

  function twosComplementByte(bytes) {
    const sum = bytes.reduce((acc, b) => (acc + b) & 0xFF, 0);
    return (0x100 - sum) & 0xFF;
  }

  function withTwosSum(bytes) {
    return bytes.concat([twosComplementByte(bytes)]);
  }

  function checksumValid(bytes) {
    if (!bytes || !bytes.length) return false;
    return bytes.reduce((acc, b) => (acc + b) & 0xFF, 0) === 0;
  }

  function buildHondaMsg(mtype, data) {
    const m = Array.from(mtype || []);
    const d = Array.from(data || []);
    const len = 2 + m.length + d.length;
    const body = m.concat([len & 0xFF], d);
    return withTwosSum(body);
  }

  function hondaSum8HighByte(bytes) {
    let sum = 0;
    for (const b of bytes) sum += b;
    return (0xFF - ((sum - 1) >> 8)) & 0xFF;
  }

  /* ---------------- Honda 110cc-160cc K-Line Flash Config ----------------
     ปรับเทียบเฟรมและลำดับคำสั่งจาก wwww.txt / rrrr.txt
     ต้องยืนยันกับรุ่นกล่อง ECU จริงก่อนใช้งานจริง */
  const HONDA_FLASH_CFG = {
    baud: 10400,
    /* DTR/RTS: สายหลายแบบใช้จ่ายไฟ/เปิดวงจร K-line
       ถ้า Echo ยังเป็น 0 ให้ลองสลับ: (true,false) (false,true) (true,true) */
    dtr: true,
    rts: false,
    /* รอก่อนลบ: 11 วิ — ค่าที่ใช้กับกล่องจริงแล้ว (Wave/MSX) · 3–5 วิ กล่องยังตอบ f0/ff แล้วลบไม่ผ่าน */
    eraseWaitSec: 11,
    /* ตำแหน่งไบต์ checksum ของไฟล์ (ผลรวมทุกไบต์ต้องเป็น 0) · K73/64KB = 0x0 — แก้ให้อัตโนมัติตอนอัด */
    cksLoc: 0x0,
    /* ต้อง break 70 ms ก่อนปลุก (K-line handshake ที่ทดสอบกับกล่องจริง) ไม่ใช่ส่งเฟรมเปล่า */
    useBreak: true,
    wakeLowMs: 70,
    wakeHighMs: 130,
    /* FE 72 (กล่องตอบ 0E 04 72) แล้วต่อด้วย 72 71 00 (กล่องตอบ 02 0F 71 00 …) */
    wakeFrames: [
      [0xFE, 0x04, 0x72, 0x8C]
    ],
    initFrame: [0x72, 0x05, 0x71, 0x00, 0x18],
    infoCmd: [0x72, 0x05, 0x71, 0x00, 0x18],

    buildMsg: (mtype, data = []) => {
      const m = Array.from(mtype);
      const d = Array.from(data);
      const msgsize = (2 + m.length + d.length) & 0xFF;
      const body = [...m, msgsize, ...d];
      return [...body, twosComplementByte(body)];
    },

    getInitWriteFrames: (recover = false) => {
      if (recover) {
        return [
          HONDA_FLASH_CFG.buildMsg([0x7B], [0x00, 0x02, 0x76, 0x03, 0x17]),
          HONDA_FLASH_CFG.buildMsg([0x7B], [0x00, 0x03, 0x75, 0x05, 0x13]),
          HONDA_FLASH_CFG.buildMsg([0x72], [0x00, 0xF1]),
          HONDA_FLASH_CFG.buildMsg([0x27], [0x00, 0x01, 0x00])
        ];
      }
      return [
        HONDA_FLASH_CFG.buildMsg([0x7D], [0x01, 0x02, 0x50, 0x47, 0x4D]),
        HONDA_FLASH_CFG.buildMsg([0x7D], [0x01, 0x03, 0x2D, 0x46, 0x49])
      ];
    },

    getEraseFrames: () => [
      { cmd: HONDA_FLASH_CFG.buildMsg([0x7E], [0x01, 0x02]), waitMs: 60 },
      { cmd: HONDA_FLASH_CFG.buildMsg([0x7E], [0x01, 0x03, 0x00, 0x00]), waitMs: 60 },
      { cmd: HONDA_FLASH_CFG.buildMsg([0x7E], [0x01, 0x01, 0x00]), waitMs: 60 },
      { cmd: HONDA_FLASH_CFG.buildMsg([0x7E], [0x01, 0x0B, 0x00, 0x00, 0x00, 0xFF, 0xFF, 0xFF]), waitMs: 60 },
      { cmd: HONDA_FLASH_CFG.buildMsg([0x7E], [0x01, 0x01, 0x00]), waitMs: 60 },
      { cmd: HONDA_FLASH_CFG.buildMsg([0x7E], [0x01, 0x0E, 0x01, 0x90]), waitMs: 120 },
      { cmd: HONDA_FLASH_CFG.buildMsg([0x7E], [0x01, 0x04, 0xFF]), waitMs: 150, checkEraseDone: true }
    ],

    buildWriteFrame: (addr, chunkUint8, nextAddr, offset = 0) => {
      const chunk = Array.from(chunkUint8);
      const offseti = Math.floor(offset / 16);
      const start = offseti + Math.floor(addr / 16);
      const end = nextAddr == null ? 0 : (offseti + Math.floor(nextAddr / 16));
      const x = [
        (start >> 8) & 0xFF,
        start & 0xFF,
        ...chunk,
        (end >> 8) & 0xFF,
        end & 0xFF
      ];
      const c1 = hondaSum8HighByte(x);
      const c2 = twosComplementByte(x);
      return HONDA_FLASH_CFG.buildMsg([0x7E], [0x01, 0x06, ...x, c1, c2]);
    },

    buildWriteData: (addr, chunkUint8, nextAddr, offset = 0) => {
      const chunk = Array.from(chunkUint8);
      const offseti = Math.floor(offset / 16);
      const start = offseti + Math.floor(addr / 16);
      const end = nextAddr == null ? 0 : (offseti + Math.floor(nextAddr / 16));
      const x = [(start >> 8) & 0xFF, start & 0xFF, ...chunk, (end >> 8) & 0xFF, end & 0xFF];
      return [0x01, 0x06, ...x, hondaSum8HighByte(x), twosComplementByte(x)];
    },

    buildReadFrame: (addr, len) => {
      const clampedLen = Math.max(1, Math.min(len, 12));
      const locBytes = [
        (addr >> 16) & 0xFF,
        addr & 0xFF,
        (addr >> 8) & 0xFF
      ];
      return HONDA_FLASH_CFG.buildMsg([0x82, 0x82, 0x00], [...locBytes, clampedLen]);
    },

    getPostWriteSteps: () => [
      { cmd: HONDA_FLASH_CFG.buildMsg([0x7E], [0x01, 0x08]), waitMs: 500 },
      { cmd: HONDA_FLASH_CFG.buildMsg([0x7E], [0x01, 0x01, 0x00]), waitMs: 80 },
      { cmd: HONDA_FLASH_CFG.buildMsg([0x7E], [0x01, 0x09]), waitMs: 500 },
      { cmd: HONDA_FLASH_CFG.buildMsg([0x7E], [0x01, 0x01, 0x00]), waitMs: 80 },
      { cmd: HONDA_FLASH_CFG.buildMsg([0x7E], [0x01, 0x0A]), waitMs: 500 },
      { cmd: HONDA_FLASH_CFG.buildMsg([0x7E], [0x01, 0x01, 0x00]), waitMs: 80 },
      { cmd: HONDA_FLASH_CFG.buildMsg([0x7E], [0x01, 0x0C]), waitMs: 500 },
      { cmd: HONDA_FLASH_CFG.buildMsg([0x7E], [0x01, 0x01, 0x00]), waitMs: 80 },
      { cmd: HONDA_FLASH_CFG.buildMsg([0x7E], [0x01, 0x0D]), waitMs: 120, isFinal: true }
    ],

    isValidAck: (respBytes, stage) => {
      if (!Array.isArray(respBytes) || respBytes.length < 3) return false;
      if (!checksumValid(respBytes)) return false;
      if (stage === 'erase' || stage === 'write' || stage === 'post') {
        return respBytes.includes(0x7E) || respBytes.includes(0x01);
      }
      return true;
    }
  };

  /* จุดตรวจสอบจากคอนโซล (ใช้ debug เท่านั้น) */
  window.__FLASH_CFG = HONDA_FLASH_CFG;
  window.__flash = () => flash();

  const stepNames = ['check', 'connect', 'erase', 'write', 'verify', 'reset'];
  const stepText = {
    check: 'sCheck',
    connect: 'sConnect',
    erase: 'sErase',
    write: 'sWrite',
    verify: 'sVerify',
    reset: 'sReset'
  };

  const $id = id => document.getElementById(id);
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const hexs = a => Array.from(a).map(b => (b < 16 ? '0' : '') + b.toString(16)).join(' ').toUpperCase();

  /* ---------------- UI helpers ---------------- */
  function setStep(name, state, text) {
    const el = document.querySelector('.step[data-step="' + name + '"]');
    if (el) {
      el.classList.remove('run', 'done', 'fail');
      if (state) el.classList.add(state);
    }
    if (text != null) {
      const t = $id(stepText[name]);
      if (t) t.textContent = text;
    }
  }

  function resetSteps() {
    stepNames.forEach(n => setStep(n, '', n === 'check' ? 'รอตรวจสอบ' : n === 'connect' ? 'ยังไม่เชื่อมต่อ' : '—'));
    progress(0, 0);
  }

  function progress(pct, bytesDone) {
    const s = App.state;
    const total = s.bin ? s.bin.length : (flashProgress.total || 0);
    flashProgress.pct = Math.max(0, Math.min(100, pct || 0));
    flashProgress.bytes = bytesDone || 0;
    flashProgress.total = total;
    const fill = $id('flashFill');
    if (fill) fill.style.width = flashProgress.pct + '%';
    if ($id('flashPct')) $id('flashPct').textContent = Math.round(flashProgress.pct) + '%';
    if ($id('flashBytes')) {
      $id('flashBytes').textContent = Math.round(flashProgress.bytes / 1024) + ' / ' + Math.round(total / 1024) + ' KB';
    }
    updateBgIndicator();
  }

  function updateBgIndicator() {
    const el = document.getElementById('flashBgPill');
    if (!el) return;
    if (running) {
      el.hidden = false;
      el.className = 'pill amber';
      el.innerHTML = '<i></i>อัดไฟ ' + Math.round(flashProgress.pct) + '%';
    } else {
      el.hidden = true;
    }
  }

  function log(msg, cls) {
    const t = new Date();
    const stamp = String(t.getHours()).padStart(2, '0') + ':' +
      String(t.getMinutes()).padStart(2, '0') + ':' +
      String(t.getSeconds()).padStart(2, '0');
    flashLogBuffer.push({ stamp, msg, cls });
    const box = $id('flashLog');
    if (!box) return;
    box.innerHTML += (box.dataset.started ? '\n' : '');
    box.dataset.started = '1';
    const span = document.createElement('span');
    if (cls) span.className = cls;
    span.textContent = stamp + '  ' + msg;
    box.appendChild(span);
    box.scrollTop = box.scrollHeight;
  }

  function clearLog() {
    flashLogBuffer.length = 0;
    const box = $id('flashLog');
    if (box) { box.innerHTML = ''; box.dataset.started = ''; }
  }

  function replayLog() {
    const box = $id('flashLog');
    if (!box || box.dataset.started) return;
    box.dataset.started = '1';
    flashLogBuffer.forEach(e => {
      const span = document.createElement('span');
      if (e.cls) span.className = e.cls;
      span.textContent = e.stamp + '  ' + e.msg;
      box.appendChild(span);
      box.appendChild(document.createTextNode('\n'));
    });
    box.scrollTop = box.scrollHeight;
  }

  /* ---------------- Checksums ---------------- */
  function renderChecksums() {
    const s = App.state;
    const bin = s.bin, orig = s.orig;
    const ck = App.checksums(bin);
    const co = App.checksums(orig);
    const set = (id, a, b, pad) => {
      const el = $id(id);
      if (!el) return;
      if (!bin || a == null) { el.textContent = '—'; return; }
      const changed = b != null && a !== b;
      el.innerHTML = App.hex(a, pad) + (changed ? ' <span style="color:var(--amber)">(เดิม ' + App.hex(b, pad) + ')</span>' : '');
    };
    set('ckSum8', ck && ck.sum8, co && co.sum8, 2);
    set('ckSum16', ck && ck.sum16, co && co.sum16, 4);
    set('ckCrc', ck && ck.crc16, co && co.crc16, 4);

    const row = $id('ckDefRow');
    const out = $id('ckDef');
    if (!row || !out) return;
    const defs = (s.xdf && s.xdf.checksums) ? s.xdf.checksums.filter(c => c.valid) : [];
    if (!bin || !defs.length) { row.hidden = true; return; }
    row.hidden = false;
    out.textContent = defs.map(c => {
      const end = Math.min(c.end, bin.length - 1);
      const v = c.bits === 16 ? Xdf.sum16(bin, c.start, end) : Xdf.sum8(bin, c.start, end);
      return c.title + ': ' + App.hex(v, c.bits === 16 ? 4 : 2);
    }).join(' · ');
  }

  /* ---------------- Port & Mode Management ---------------- */
  let autoTried = false;
  function autoFlashConnect() {
    if (autoTried || running || raw.running || mode === 'real') return;
    autoTried = true;
    connectReal('auto');
  }

  document.addEventListener('serial-plugged', () => {
    autoTried = false;
    if (App.state.tab === 'flash') setTimeout(autoFlashConnect, 400);
  });

  App.releasePort = async function () {
    if (raw.running) {
      try { await rawStop(); } catch (e) { }
    }
    if (mode === 'real' && link) {
      try { await link.close(); } catch (e) { }
      link = null;
      mode = 'demo';
      const fm = $id('flashMode'); if (fm) fm.textContent = 'โหมดจำลอง';
      const bc = $id('btnConnect'); if (bc) bc.textContent = 'เชื่อมต่อสาย';
    }
    autoTried = false;
  };

  function render() {
    bindOnce();
    if (window.FlashCount) window.FlashCount.render();
    if (App.state.tab === 'flash') setTimeout(autoFlashConnect, 0);
    /* ถ้าอัดในพื้นหลังอยู่ ให้ซิงค์ UI กับความคืบหน้าที่จำไว้ */
    if (running) {
      setTimeout(() => { replayLog(); progress(flashProgress.pct, flashProgress.bytes); }, 0);
    } else {
      replayLog();
    }
    const s = App.state;
    const has = !!s.bin;
    const mod = App.changedBytes();

    if ($id('flashSrc')) $id('flashSrc').textContent = has ? 'READY' : 'ไม่มีไฟล์';
    if ($id('flashName')) $id('flashName').textContent = has ? s.binName : '—';
    if ($id('flashSize')) $id('flashSize').textContent = has ? App.kb(s.bin.length) + ' (' + s.bin.length.toLocaleString('en-US') + ' ไบต์)' : '—';
    if ($id('flashMod')) $id('flashMod').innerHTML = has ? (mod ? '<span style="color:var(--amber)">' + mod + ' ไบต์ (แก้ในแอป)</span>' : '0 ไบต์ — จะเขียนทั้งไฟล์ (' + App.kb(s.bin.length) + ')') : '—';
    if ($id('flashXdf')) $id('flashXdf').textContent = s.xdfName || (has ? 'ไม่มี (สแกน)' : '—');

    const chk = $id('flashCheck');
    if (chk) {
      if (!has) { chk.textContent = '—'; chk.className = 'v'; }
      else if (s.xdf && s.xdf.binSize && s.xdf.binSize !== s.bin.length) {
        chk.innerHTML = 'ขนาดไม่ตรง XDF (' + App.kb(s.xdf.binSize) + ')';
        chk.className = 'v bad';
      } else {
        chk.textContent = 'ผ่าน · ' + App.kb(s.bin.length);
        chk.className = 'v good';
      }
    }

    if ($id('flashMode')) $id('flashMode').textContent = running ? 'กำลังทำงาน' : (mode === 'demo' ? 'โหมดจำลอง' : 'อุปกรณ์จริง (K-Line)');
    if ($id('btnFlash')) $id('btnFlash').disabled = running || !has;
    if ($id('btnBackup')) $id('btnBackup').disabled = !has;
    if ($id('btnExport')) $id('btnExport').disabled = !has;
    if ($id('btnConnect')) $id('btnConnect').disabled = running;
    if ($id('btnSim')) $id('btnSim').disabled = running;

    renderChecksums();
  }

  /* ---------------- Honda K-Line Link (with Echo Stripping) ---------------- */
  class HondaKlineFlashLink {
    constructor(port) {
      this.port = port;
      this.reader = null;
      this.buf = [];
      this.pendingTx = [];
      this.echoStrippedBytes = 0;
      this.echoFrames = 0;
      this.rxTotal = 0;
      this.rxHead = [];
      this.open = false;
      this.readErrors = 0;
    }

    async start() {
      this.open = true;
      /* ห้ามดึง reader ที่นี่ — readLoop เป็นคนขอ reader เอง
         ถ้าล็อก stream ไว้ก่อน readLoop จะ getReader ไม่ได้ แล้วจะไม่มีการอ่านไบต์เลย (รับ 0 ไบต์ตลอด) */
      this.readLoop().catch(e => log('ตัวอ่านพอร์ตหยุดทำงาน: ' + (e && e.message ? e.message : e), 'er'));
    }

    async readLoop() {
      /* error แบบไม่ร้ายแรง (BreakError / FramingError / BufferOverrun) ทำให้ stream ที่อ่านอยู่ตาย
         แต่ port.readable จะถูกสร้างใหม่ — ต้องขอ reader ใหม่ ไม่ใช่เลิกอ่าน */
      let errs = 0;
      this.readErrors = 0;
      while (this.open && this.port && this.port.readable) {
        let reader = null;
        try {
          reader = this.port.readable.getReader();
          this.reader = reader;
          while (this.open) {
            const { value, done } = await reader.read();
            if (done) break;
            if (value && value.length) this.feed(value);
          }
        } catch (e) {
          errs++;
          this.readErrors = errs;
          if (errs <= 3) log('อ่านพอร์ตเจอ ' + (e && e.name ? e.name : 'error') + ' (ไม่ร้ายแรง) — เปิดตัวอ่านใหม่', 'wn');
          await sleep(5);
        } finally {
          try { reader.releaseLock(); } catch (e) { }
        }
        if (errs > 200) break;
      }
    }

    feed(chunk) {
      this.rxTotal += chunk.length;
      if (this.rxHead.length < 64) {
        const take = Math.min(64 - this.rxHead.length, chunk.length);
        for (let i = 0; i < take; i++) this.rxHead.push(chunk[i]);
      }
      for (let i = 0; i < chunk.length; i++) this.buf.push(chunk[i]);
      this.stripEchoes();
    }

    stripEchoes() {
      while (this.pendingTx.length && this.buf.length > 0) {
        const tx = this.pendingTx[0];
        const cmpLen = Math.min(tx.length, this.buf.length);
        let match = true;
        for (let i = 0; i < cmpLen; i++) {
          if (this.buf[i] !== tx[i]) { match = false; break; }
        }
        if (!match) {
          const idx = this.findSubsequence(this.buf, tx);
          if (idx > 0) {
            this.buf.splice(0, idx);
            continue;
          }
          break;
        }
        if (this.buf.length >= tx.length) {
          this.buf.splice(0, tx.length);
          this.pendingTx.shift();
          this.echoStrippedBytes += tx.length;
          this.echoFrames++;
        } else {
          break;
        }
      }
    }

    findSubsequence(haystack, needle) {
      if (!needle.length || haystack.length < needle.length) return -1;
      for (let i = 0; i <= haystack.length - needle.length; i++) {
        let ok = true;
        for (let j = 0; j < needle.length; j++) {
          if (haystack[i + j] !== needle[j]) { ok = false; break; }
        }
        if (ok) return i;
      }
      return -1;
    }

    clearBuffer() {
      this.buf = [];
    }

    async sendBytes(bytes, gapMs) {
      if (!this.port || !this.port.writable) throw new Error('พอร์ตไม่พร้อมใช้งาน');
      const arr = Array.from(bytes);
      this.pendingTx.push(arr);
      if (this.pendingTx.length > 16) this.pendingTx.shift();

      const writer = this.port.writable.getWriter();
      try {
        if (gapMs && gapMs > 0) {
          for (let i = 0; i < arr.length; i++) {
            await writer.write(new Uint8Array([arr[i]]));
            await sleep(gapMs);
          }
        } else {
          await writer.write(new Uint8Array(arr));
        }
      } catch (e) {
        this.pendingTx.pop();
        throw e;
      } finally {
        try { writer.releaseLock(); } catch (e) { }
      }
      await sleep(25);
      this.stripEchoes();
    }

    waitResponse(predicate, timeoutMs) {
      const limit = timeoutMs || 1500;
      return new Promise((resolve, reject) => {
        const start = Date.now();
        const check = () => {
          this.stripEchoes();
          if (this.buf.length > 0) {
            if (typeof predicate === 'function') {
              const res = predicate(this.buf.slice());
              if (res && res.matched) {
                const consume = res.consume || this.buf.length;
                this.buf.splice(0, consume);
                return res.data || res;
              }
            } else {
              for (let i = 0; i + 3 < this.buf.length; i++) {
                if (this.buf[i] === 0x02) {
                  const len = this.buf[i + 1];
                  if (len >= 4 && len <= 64 && i + len <= this.buf.length) {
                    const frame = this.buf.slice(i, i + len);
                    if (checksumValid(frame)) {
                      this.buf.splice(0, i + len);
                      return frame;
                    }
                  }
                }
              }
            }
          }
          return null;
        };

        const immediate = check();
        if (immediate) { resolve(immediate); return; }

        const iv = setInterval(() => {
          const hit = check();
          if (hit) {
            clearInterval(iv);
            resolve(hit);
            return;
          }
          if (Date.now() - start >= limit) {
            clearInterval(iv);
            reject(new Error('กล่องไม่ตอบสนอง (timeout)'));
          }
        }, 15);
      });
    }

    /* ลองสลับ DTR/RTS ทีละแบบ แล้วส่งเฟรมทดสอบ ดูว่าแบบไหนทำให้ได้ไบต์ย้อนกลับ (Echo) */
    async probeSignals(quiet) {
      const combos = [[true, false], [false, true], [true, true], [false, false]];
      for (const [dtr, rts] of combos) {
        try { await this.port.setSignals({ dataTerminalReady: dtr, requestToSend: rts }); }
        catch (e) { log('setSignals ใช้ไม่ได้: ' + e.message, 'wn'); return null; }
        await sleep(150);
        this.clearBuffer();
        this.rxTotal = 0;
        await this.sendBytes([0xFE, 0x04, 0x72, 0x8C], 0);
        await sleep(200);
        const got = this.rxTotal;
        if (!quiet || got) log('ทดสอบ DTR=' + (dtr ? 1 : 0) + ' RTS=' + (rts ? 1 : 0) + ' → รับ ' + got + ' ไบต์', got ? 'ok' : 'wn');
        if (got > 0) {
          this.clearBuffer();
          this.pendingTx = [];
          return { dtr, rts };
        }
      }
      return null;
    }

    async wakeAndInit() {
      this.echoStrippedBytes = 0;
      this.echoFrames = 0;
      if (HONDA_FLASH_CFG.useBreak) await this.wakeBreak();

      for (const w of HONDA_FLASH_CFG.wakeFrames) {
        await this.sendBytes(w, 0);
        await sleep(160);
        if (this.buf.length > 0) break;
      }

      if (HONDA_FLASH_CFG.initFrame && HONDA_FLASH_CFG.initFrame.length) {
        await this.sendBytes(HONDA_FLASH_CFG.initFrame, 0);
        await sleep(120);
      }

      const initResp = this.buf.slice();
      this.clearBuffer();
      return initResp;
    }

    /* ---- ชั้นคำสั่งแบบ HondaECU (send_command): ตรวจชนิดคำตอบ + checksum + retry ---- */
    parseReply(mtype) {
      const ml = mtype.length;
      const b = this.buf;
      for (let i = 0; i + ml + 2 <= b.length; i++) {
        let ok;
        if (ml === 3) ok = b[i] === (mtype[0] | 0x10) && b[i + 1] === (mtype[1] | 0x10);
        else if (ml === 2) ok = b[i] === mtype[0] && b[i + 1] === mtype[1];
        else ok = b[i] === (mtype[0] & 0x0F);
        if (!ok) continue;
        const len = b[i + ml];
        if (len < ml + 2 || i + len > b.length) continue;
        const frame = b.slice(i, i + len);
        if (!checksumValid(frame)) continue;
        b.splice(0, i + len);
        return { type: frame.slice(0, ml), rml: len, data: frame.slice(ml + 1, len - 1) };
      }
      return null;
    }

    async sendCommand(mtype, data, opts) {
      const o = opts || {};
      const retries = o.retries == null ? 2 : o.retries;
      const timeout = o.timeout || 1200;
      const msg = HONDA_FLASH_CFG.buildMsg(mtype, data || []);
      for (let r = 0; r <= retries; r++) {
        this.clearBuffer();
        this.pendingTx = [];
        await this.sendBytes(msg, 0);
        const deadline = Date.now() + timeout;
        while (Date.now() < deadline) {
          this.stripEchoes();
          const rep = this.parseReply(mtype);
          if (rep) return rep;
          await sleep(10);
        }
      }
      return null;
    }

    async getWriteStatus() {
      const r = await this.sendCommand([0x7E], [0x01, 0x01, 0x00], { retries: 1 });
      return r && r.data.length > 1 ? r.data[1] : null;
    }

    async wakeBreak() {
      try {
        await this.port.setSignals({ break: true });
        await sleep(HONDA_FLASH_CFG.wakeLowMs);
        await this.port.setSignals({ break: false });
        await sleep(HONDA_FLASH_CFG.wakeHighMs);
      } catch (e) {
        if (!this.breakWarned) { this.breakWarned = true; log('ส่งสัญญาณ break ไม่ได้: ' + e.message, 'wn'); }
      }
    }

    /* เหมือน detect_ecu_state ของ HondaECU: OK / FLASH / SECURE / RECOVER_OLD / RECOVER_NEW / UNKNOWN */
    async detectState() {
      const q = { retries: 0, timeout: 500 };
      let ping = await this.sendCommand([0xFE], [0x72], { retries: 1, timeout: 500 });
      if (!ping) {
        await this.wakeBreak();
        await this.wakeBreak();
        ping = await this.sendCommand([0xFE], [0x72], { retries: 1, timeout: 500 });
      }
      if (!ping) {
        await this.wakeAndInit();               // วิธีปลุกแบบเดิม (เฟรมพิเศษ) เป็นตัวสำรอง
        ping = await this.sendCommand([0xFE], [0x72], { retries: 1, timeout: 500 });
      }
      const t0 = await this.sendCommand([0x72], [0x71, 0x00], q);
      if (t0) {
        const d = t0.data;
        const ecm = d.length >= 7 ? d.slice(2, 7) : null;
        if (d.length >= 7 && d[5] === 0x00 && d[6] === 0x00) {
          if (await this.sendCommand([0x7D], [0x01, 0x01, 0x03], q)) return { state: 'RECOVER_OLD', ecm };
          if (await this.sendCommand([0x7B], [0x00, 0x01, 0x04], q)) return { state: 'RECOVER_NEW', ecm };
          return { state: 'UNKNOWN', ecm };
        }
        return { state: 'OK', ecm };
      }
      if (await this.sendCommand([0x7E], [0x01, 0x01, 0x00], q)) return { state: 'FLASH', ecm: null };
      if (await this.sendCommand([0x82, 0x82, 0x10], [0x00], q)) return { state: 'SECURE', ecm: null };
      return { state: 'UNKNOWN', ecm: null, pinged: !!ping };
    }

    async close() {
      this.open = false;
      try { if (this.reader) await this.reader.cancel(); } catch (e) { }
      try { this.reader && this.reader.releaseLock(); } catch (e) { }
      try { await this.port.close(); } catch (e) { }
      this.port = null;
    }
  }

  /* เปิดให้ทดสอบตัวอ่านพอร์ตด้วยพอร์ตเสมือนได้ (ไม่มีผลกับการทำงานจริง) */
  window.__KlineLink = HondaKlineFlashLink;

  /* HondaECU: do_get_flashcount → ส่ง 7D 01 01 03 แล้วอ่าน data[4] = จำนวนครั้งที่กล่องใบนี้ถูกอัด */
  async function readBoxFlashCount(quiet, ecm) {
    if (!link || mode !== 'real' || typeof link.sendCommand !== 'function') {
      if (!quiet) App.toast('ต้องเชื่อมต่อสายก่อนอ่านจำนวนอัดจากกล่อง', 'bad');
      return null;
    }
    /* ลองอ่านอัตโนมัติสูงสุด 3 รอบ (กล่องอาจยังไม่พร้อมตอบในรอบแรก) */
    let lastRep = null;
    for (let round = 1; round <= 3; round++) {
      if (ecm == null) {
        try {
          const st = await link.detectState();
          if (st && st.ecm) ecm = st.ecm;
        } catch (e) { }
      }
      const rep = await link.sendCommand([0x7D], [0x01, 0x01, 0x03], { retries: 2, timeout: 900 });
      if (rep) lastRep = rep;
      if (rep && rep.data && rep.data.length >= 5) {
        const n = rep.data[4];
        if (window.FlashCount) window.FlashCount.setBox(n, ecm);
        log('จำนวนครั้งที่กล่องนี้ถูกอัด = ' + n + ' ครั้ง (อ่านจากกล่องที่เสียบอยู่' + (ecm ? ' · ECM ' + hexs(ecm) : '') + ')', 'ok');
        return n;
      }
      if (round < 3) {
        try { await link.wakeBreak(); await sleep(250); } catch (e) { }
      }
    }
    if (lastRep) {
      log('กล่องตอบ 7D 01 01 03 แต่ข้อมูลสั้นเกิน (ได้ ' + lastRep.data.length + ' ไบต์: ' + hexs(lastRep.data) + ')' +
        (ecm ? ' · ECM ' + hexs(ecm) : ''), 'er');
    } else {
      log('กล่องไม่ตอบ 7D 01 01 03 — ไม่ได้ไบต์กลับมา (ลอง 3 รอบแล้ว)' + (ecm ? ' · ECM ' + hexs(ecm) : ''), 'er');
    }
    if (!quiet) App.toast('อ่านจำนวนอัดจากกล่องไม่สำเร็จ — ปิดกุญแจ 3 วิ แล้วเปิดใหม่ แล้วกด “อ่านจำนวนอัด” อีกครั้ง', 'bad');
    return null;
  }
  window.readBoxFlashCount = readBoxFlashCount;

  /* ---------------- Demo ECU Link ---------------- */
  class DemoLink {
    constructor() {
      this.img = new Uint8Array(65536);
      this.open = true;
    }
    async probe() {
      if (!document.hidden) await sleep(20);
      return 'HONDA-PGM-FI-DEMO (110cc-160cc)';
    }
    async erase(totalBytes) {
      if (!document.hidden) await sleep(35);
      if (totalBytes > this.img.length) throw new Error('ขนาดไฟล์ใหญ่กว่าความจุกล่องจำลอง (' + this.img.length + ' B)');
      this.img.fill(0xFF);
      return true;
    }
    async writeBlock(addr, chunk) {
      if (!document.hidden) await sleep(6);
      if (addr + chunk.length > this.img.length) throw new Error('ที่อยู่เขียนเกินขอบเขต');
      this.img.set(chunk, addr);
      return true;
    }
    async verifyBlock(addr, len, expectedChunk) {
      if (!document.hidden) await sleep(4);
      const actual = this.img.slice(addr, addr + len);
      let bad = 0;
      for (let i = 0; i < len; i++) if (actual[i] !== expectedChunk[i]) bad++;
      return bad;
    }
    async resetEcu() {
      if (!document.hidden) await sleep(20);
      return true;
    }
    async close() {
      this.open = false;
    }
  }

  function isMobile() { return /Android|iPhone|iPad|iPod/i.test(navigator.userAgent || ''); }

  function startConnectReal() {
    const S = App.serial;
    if (!S.secure()) {
      App.toast(S.why() + ' — ดู docs/android-otg.md (ADB reverse / Chrome flag)', 'bad');
      return;
    }
    /* มือถือ/OTG: ข้ามหน้าเลือก baud/ช่องทาง — ใช้ USB ที่ 10400 baud แล้วสแกนอัตโนมัติ */
    if (isMobile() && S.usbSupported()) {
      connectReal('usb');
      return;
    }
    App.chooseTransport(kind => connectReal(kind));
  }

  async function reopenAt(port, baud) {
    if (link && link.open) {
      link.open = false;
      try { await link.reader.cancel(); } catch (e) { }
      try { link.reader.releaseLock(); } catch (e) { }
      for (let k = 0; k < 30 && port.readable && port.readable.locked; k++) await sleep(15);
    }
    try { await port.close(); } catch (e) { }
    await port.open({ baudRate: baud, dataBits: 8, stopBits: 1, parity: 'none' });
    link = new HondaKlineFlashLink(port);
    await link.start();
    await sleep(150);
  }

  /* ถ้า baud ที่ตั้งไว้ไม่ตอบ ลองค่าอื่นที่ใช้กับ K-Line/สาย USB ทั่วไป */
  async function scanBauds(port, firstBaud) {
    const list = [10400, 9600, 4800, 19200, 38400, 57600, 115200].filter(b => b !== firstBaud);
    log('สแกน baud: ' + list.join(', ') + ' (ใช้เวลาประมาณ ' + Math.ceil(list.length * 1.5) + ' วินาที)…', 'wn');
    for (const b of list) {
      try {
        await reopenAt(port, b);
        const sig = await link.probeSignals(true);
        log('baud ' + b + ' → ' + (sig ? 'มีไบต์ย้อนกลับ (DTR=' + (sig.dtr ? 1 : 0) + ' RTS=' + (sig.rts ? 1 : 0) + ')' : 'ไม่มี'), sig ? 'ok' : 'wn');
        if (sig) return { baud: b, sig };
      } catch (e) {
        log('baud ' + b + ' เปิดไม่ได้: ' + e.message, 'wn');
      }
    }
    try { await reopenAt(port, firstBaud); } catch (e) { }
    return null;
  }

  async function connectReal(kind) {
    if (raw.running) await rawStop();
    let port;
    try {
      if (kind === 'auto') {
        port = await App.serial.knownPort();
        if (!port) return;
      } else {
        port = await App.serial.requestPort(kind);
      }
      if (App.serial.open) {
        try { await App.serial.disconnect(); } catch (e) { }
      }
      const baud = baudOverride || App.serial.baud() || HONDA_FLASH_CFG.baud;
      if (kind !== 'ble') {
        App.serial.lastPort = port;
        await port.open({ baudRate: baud, dataBits: 8, stopBits: 1, parity: 'none' });
        try {
          await port.setSignals({
            dataTerminalReady: HONDA_FLASH_CFG.dtr,
            requestToSend: HONDA_FLASH_CFG.rts
          });
        } catch (e) { /* log เมื่อ link พร้อมแล้ว */ }
      }
    } catch (e) {
      const msg = App.serial.friendly(e);
      App.setStatusPill(false);
      if (msg && kind !== 'auto') App.toast('เปิดพอร์ตไม่ได้: ' + msg, 'bad');
      return;
    }

    if (link && link.close) {
      try { await link.close(); } catch (e) { }
    }

    link = new HondaKlineFlashLink(port);
    await link.start();
    mode = 'real';
    /* ป้ายเขียวขึ้นเฉพาะเมื่อกล่องตอบกลับจริง — ไม่ใช่แค่เปิดพอร์ตได้ */
    if ($id('flashMode')) $id('flashMode').textContent = 'อุปกรณ์จริง (K-Line)';
    if ($id('btnConnect')) $id('btnConnect').textContent = 'เปลี่ยนสาย';
    setStep('connect', 'run', 'กำลังปลุกกล่อง K-Line…');
    let pinfo = '';
    try {
      const gi = port.getInfo ? port.getInfo() : {};
      if (gi.usbVendorId != null) {
        pinfo = ' · USB VID:' + gi.usbVendorId.toString(16).toUpperCase() + ' PID:' + (gi.usbProductId || 0).toString(16).toUpperCase();
        const vid = gi.usbVendorId, pid = gi.usbProductId || 0;
        const chip = vid === 0x0403 ? (pid === 0x6001 ? 'FTDI FT232R' : 'FTDI')
          : vid === 0x1a86 ? (pid === 0x7523 ? 'CH340' : 'CH340/CH341')
          : vid === 0x10c4 ? 'CP210x'
          : vid === 0x0483 ? 'STM32 CDC'
          : '';
        if (chip) pinfo += ' · ชิป ' + chip;
      }
    } catch (e) { }
    log('เปิดพอร์ตที่ ' + (baudOverride || App.serial.baud() || HONDA_FLASH_CFG.baud) + ' baud' + pinfo + ' · kind=' + kind);

    /* ปลุกกล่องตามลำดับที่ใช้ได้จริง: break 70 ms → FE 72 → 72 71 00 */
    try {
      const wake = await link.wakeAndInit();
      log('ปลุกกล่อง: break ' + HONDA_FLASH_CFG.wakeLowMs + ' ms → FE 72 → 72 71 00 · ตอบกลับ ' +
        (wake && wake.length ? hexs(wake) : 'ไม่มีไบต์'), wake && wake.length ? 'ok' : 'wn');
    } catch (e) { log('ปลุกกล่องผิดพลาด: ' + e.message, 'wn'); }

    await sleep(400);
    try {
      const sig = await link.probeSignals();
      if (sig) log('พบการตั้งสัญญาณที่มีไบต์ย้อนกลับ: DTR=' + (sig.dtr ? 1 : 0) + ' RTS=' + (sig.rts ? 1 : 0), 'ok');
      else {
        log('ทุกแบบของ DTR/RTS ที่ ' + (baudOverride || App.serial.baud() || HONDA_FLASH_CFG.baud) + ' baud ไม่มีไบต์ย้อนกลับ', 'er');
        if (kind !== 'ble') {
          const found = await scanBauds(port, baudOverride || App.serial.baud() || HONDA_FLASH_CFG.baud);
          if (found) {
            baudOverride = found.baud;
            log('พบว่าสายตอบที่ ' + found.baud + ' baud — จะใช้ค่านี้ต่อ', 'ok');
          } else {
            let others = '';
            try {
              const ps = await navigator.serial.getPorts();
              others = ps.map(q => { const i = q.getInfo(); return i.usbVendorId != null ? (i.usbVendorId.toString(16) + ':' + (i.usbProductId || 0).toString(16)) : 'ไม่ใช่ USB'; }).join(', ');
            } catch (e) { }
            log('ไม่พบ baud ที่ตอบเลย · พอร์ตที่เบราว์เซอร์จำไว้: ' + (others || '—') + ' — ตรวจว่าเลือกพอร์ตเดียวกับโปรแกรมอื่น', 'er');
            log('รับ 0 ไบต์ทุกค่า = ขา RX ไม่มีสัญญาณเข้าเลย แม้แต่เสียงสะท้อนของไบต์ที่โปรแกรมส่งเอง → ปัญหาอยู่ที่สาย/พอร์ต/ไฟเลี้ยง ไม่ใช่ baud', 'er');
            log('ทดสอบสาย: ถอดสายอกจากรถ แล้วต่อ jumper ระหว่างขา TX กับ RX ของหัว USB (FTDI: TXD ขา 1 ↔ RXD ขา 5) — ถ้ายังได้ 0 ไบต์ แปลว่าพอร์ต/ไดรเวอร์นี้ไม่ใช่สาย K-line หรือมีโปรแกรมอื่นยึด COM ไว้', 'wn');
            log('ถ้าตอนต่อ jumper ได้ไบต์ แต่ต่อรถแล้วเงียบ → ตรวจไฟ 12V + กราวด์ที่หัวสาย และสวิตช์กุญแจต้อง ON', 'wn');
            log('ถ้าโปรแกรมอื่น (เช่นโปรแกรมจูนไทย) อัดกล่องได้ด้วยสายเส้นเดียวกัน ให้ดูว่าโปรแกรมนั้นใช้ COM ไหน — มักเป็นชิป CH340 (1a86:7523) ไม่ใช่ FTDI 0403:6001', 'wn');
          }
        }
      }
    } catch (e) { log('ทดสอบสัญญาณผิดพลาด: ' + e.message, 'wn'); }
    log('flash.js build ' + BUILD + ' · รับรวมหลังทดสอบสัญญาณ ' + link.rxTotal + ' ไบต์');
    let initResp = [];
    try {
      const pr = await link.sendCommand([0xFE], [0x72], { retries: 1, timeout: 700 });
      if (pr) {
        initResp = pr.type.concat([pr.rml], pr.data);
        log('ping ตรง ๆ (ไม่ส่ง break): กล่องตอบ ' + hexs(initResp), 'ok');
      } else {
        log('ping ตรง ๆ ไม่มีคำตอบ (รับรวม ' + link.rxTotal + ' ไบต์, error การอ่าน ' + link.readErrors + ' ครั้ง) — ลองปลุกด้วย break', 'wn');
        await link.wakeBreak();
        const before = link.rxTotal;
        const pr2 = await link.sendCommand([0xFE], [0x72], { retries: 1, timeout: 700 });
        log('หลัง break: รับเพิ่ม ' + (link.rxTotal - before) + ' ไบต์ · error การอ่าน ' + link.readErrors + ' ครั้ง', pr2 ? 'ok' : 'wn');
        if (pr2) initResp = pr2.type.concat([pr2.rml], pr2.data);
        else initResp = await link.wakeAndInit();
      }
    } catch (e) {
      log('การปลุกมีแจ้งเตือน: ' + e.message, 'wn');
    }

    if (initResp.length > 0) {
      const hexOut = hexs(initResp);
      log('กล่องตอบกลับหลังตัด Echo (' + initResp.length + ' ไบต์): ' + hexOut, 'ok');
      setStep('connect', 'done', 'ตอบกลับแล้ว (' + initResp.length + ' B)');
      App.toast('เชื่อมต่อกล่อง K-Line แล้ว', 'good');
      await sleep(200);
      try {
        const st = await link.detectState();
        log('ตรวจสถานะกล่อง: ' + st.state + (st.ecm ? ' · ECM ' + hexs(st.ecm) : ''), st.state === 'OFF' ? 'er' : 'ok');
        if (st.state !== 'OFF' && st.state !== 'UNKNOWN') {
          App.setStatusPill(true);
          readBoxFlashCount(false, st.ecm).catch(() => { });
        } else {
          App.setStatusPill(false);
          if (st.state === 'OFF') App.toast('กล่องยังไม่พร้อม (สถานะ OFF) — ตรวจไฟ/โหมดกล่อง', 'bad');
        }
      } catch (e) {
        log('ตรวจสถานะผิดพลาด: ' + e.message, 'wn');
        App.setStatusPill(false);
        readBoxFlashCount(false).catch(() => { });
      }
    } else if (link.echoFrames > 0) {
      log('ตัดไบต์สะท้อนกลับ (Echo) ออกแล้ว ' + link.echoFrames + ' ชุด (' + link.echoStrippedBytes + ' ไบต์) แต่ยังไม่พบเฟรมคำตอบจาก ECU', 'wn');
      setStep('connect', 'run', 'ตัด Echo แล้ว · ลองอ่านสถานะกล่อง…');
      App.toast('ตัด Echo แล้ว — ลองอ่านสถานะกล่อง…', 'bad');
      /* แม้ ping ไม่ผ่าน กรองกล่องอาจยังตอบคำสั่งอื่น (เช่น 72 71 00) — ลอง detectState + อ่านจำนวนอัด */
      try {
        const st = await link.detectState();
        log('ตรวจสถานะกล่อง: ' + st.state + (st.ecm ? ' · ECM ' + hexs(st.ecm) : ''), st.state === 'OFF' ? 'er' : 'ok');
        if (st.state !== 'OFF' && st.state !== 'UNKNOWN') {
          App.setStatusPill(true);
          readBoxFlashCount(false, st.ecm).catch(() => { });
        } else {
          App.setStatusPill(false);
        }
      } catch (e) {
        log('ตรวจสถานะผิดพลาด: ' + e.message, 'wn');
        App.setStatusPill(false);
      }
    } else if (link.rxTotal > 0) {
      log('รับข้อมูลรวม ' + link.rxTotal + ' ไบต์ แต่ยังไม่เข้าเงื่อนไขคำตอบ: ' + hexs(link.rxHead), 'wn');
      setStep('connect', 'run', 'รับ ' + link.rxTotal + ' ไบต์');
    } else {
      log('ไม่พบไบต์ตอบกลับจากกล่อง — ตรวจสาย K-Line, ไฟ 12V และสวิตช์กุญแจ', 'er');
      setStep('connect', 'fail', 'ไม่มีคำตอบจากกล่อง');
      App.toast('กล่องไม่ตอบกลับ', 'bad');
    }
    render();
  }

  function useDemo() {
    if (link && link.close) {
      try { link.close(); } catch (e) { }
    }
    link = new DemoLink();
    mode = 'demo';
    App.setStatusPill(false);
    if ($id('flashMode')) $id('flashMode').textContent = 'โหมดจำลอง';
    if ($id('btnConnect')) $id('btnConnect').textContent = 'เชื่อมต่อสาย';
    setStep('connect', 'done', 'จำลอง ECU 64 KB');
    log('เปิดโหมดจำลอง ECU 110cc–160cc (64 KB)', 'dm');
    App.toast('เปิดโหมดจำลองแล้ว');
    render();
  }

  /* ---------------- Flash Sequence ---------------- */
  async function flash() {
    const s = App.state;
    if (!s.bin) { App.toast('ยังไม่มีไฟล์ .bin', 'bad'); return; }
    if (running) return;
    if (!link) useDemo();

    running = true;
    flashProgress.pct = 0; flashProgress.bytes = 0; flashProgress.total = (s.bin ? s.bin.length : 0);
    resetSteps();
    if (mode !== 'real') clearLog();
    else log('--- เริ่มอัดไฟ · build ' + BUILD + ' ---');
    updateBgIndicator();
    render();

    /* เขียนจากสำเนา — เผื่อต้องแก้ไบต์ checksum ให้ผลรวมทั้งไฟล์เป็น 0 ก่อนส่ง (ไม่แตะไฟล์ผู้ใช้) */
    const img = s.bin.slice();
    const total = img.length;
    let ecuState = 'OK';
    let erased = false;
    let finalized = false;

    try {
      setStep('check', 'run', 'ตรวจไฟล์และขนาด…');
      log('ตรวจไฟล์ ' + s.binName + ' · ' + App.kb(total));
      if (total < 512) throw new Error('ไฟล์เล็กเกินไป');
      if (s.xdf && s.xdf.binSize && s.xdf.binSize !== total) {
        throw new Error('ขนาดไฟล์ไม่ตรงกับ XDF (' + App.kb(s.xdf.binSize) + ')');
      }
      const mod = App.changedBytes();
      if (mod) log('ต่างจากต้นฉบับ ' + mod + ' ไบต์ — จะเขียนทั้งไฟล์ลงกล่อง', 'wn');
      else if (s.undo && s.undo.length) log('แก้แล้วกลับมาเหมือนต้นฉบับทุกไบต์ — จะเขียนทับ', 'wn');
      else log('เหมือนต้นฉบับทุกไบต์ — จะเขียนทับ', 'wn');
      /* checksum ไฟล์: ผลรวมทุกไบต์ต้องเป็น 0 (สูตร Honda) — ถ้าไม่ตรงให้แก้ไบต์ที่ 0x0 ในสำเนา
         (กล่องที่เขียนด้วยไฟล์ checksum ผิดจะขึ้นไฟ engine/ไม่สตาร์ต) */
      const ckLocCfg = Number(HONDA_FLASH_CFG.cksLoc);
      const ckLoc = (Number.isFinite(ckLocCfg) && ckLocCfg >= 0 && ckLocCfg < img.length) ? ckLocCfg : 0;
      let ckSum = 0;
      for (let ci = 0; ci < img.length; ci++) ckSum = (ckSum + img[ci]) & 0xFF;
      if (ckSum !== 0) {
        let acc = 0;
        for (let fi = 0; fi < img.length; fi++) if (fi !== ckLoc) acc = (acc + img[fi]) & 0xFF;
        const wantCk = (0x100 - acc) & 0xFF;
        img[ckLoc] = wantCk;
        log('checksum ไฟล์ไม่ผ่าน — แก้ไบต์ที่ 0x' + ckLoc.toString(16).toUpperCase() + ' เป็น 0x' +
          ('0' + wantCk.toString(16).toUpperCase()).slice(-2) +
          ' ในสำเนาที่จะส่งอัตโนมัติ (ไฟล์ต้นฉบับไม่ถูกแตะ)', 'wn');
      } else {
        log('checksum ไฟล์ผ่าน (ผลรวมเป็น 0)' +
          (ckLoc ? ' · ไบต์ตรวจที่ 0x' + ckLoc.toString(16).toUpperCase() : ''), 'ok');
      }
      progress(4, 0);
      setStep('check', 'done', 'ผ่าน · ' + App.kb(total) + (mod ? ' · แก้ ' + mod + ' ไบต์' : ''));

      setStep('connect', 'run', 'เตรียมการเชื่อมต่อ…');
      if (mode === 'demo') {
        const info = await link.probe();
        log('โหมดจำลอง: ' + info, 'dm');
        setStep('connect', 'done', info);
      } else {
        if (!link || !link.open) {
          throw new Error('สายอุปกรณ์จริงไม่ได้เชื่อมต่อ — กด "เชื่อมต่อสาย" ก่อน');
        }
        const st = await link.detectState();
        log('สถานะกล่อง: ' + st.state + (st.ecm ? ' · ECM ID ' + hexs(st.ecm) : '') +
          ' (Echo ตัดแล้ว ' + link.echoFrames + ' ชุด, รับรวม ' + link.rxTotal + ' ไบต์)',
          (st.state === 'UNKNOWN') ? 'er' : 'ok');
        if (st.state === 'UNKNOWN') {
          if (link.rxHead.length) log('ไบต์ที่รับได้ (ต้นข้อมูล): ' + hexs(link.rxHead), 'wn');
          setStep('connect', 'fail', 'กล่องไม่ตอบ');
          throw new Error('กล่องไม่ตอบคำสั่งใดเลย — หยุดก่อนส่งคำสั่งลบ');
        }
        if (st.state === 'SECURE') {
          setStep('connect', 'fail', 'กล่องล็อกรหัส');
          throw new Error('กล่องอยู่สถานะ SECURE (ต้องส่งรหัสผ่านก่อน) — โปรแกรมนี้ยังไม่รองรับ');
        }
        ecuState = st.state;
        setStep('connect', 'done', 'สถานะ ' + st.state);
      }
      progress(10, 0);

      if (mode === 'demo') {
        setStep('erase', 'run', 'ลบหน่วยความจำจำลอง…');
        await link.erase(total);
        setStep('erase', 'done', 'ลบแล้ว');
        progress(15, 0);

        const blocks = Math.ceil(total / BLOCK);
        setStep('write', 'run', 'เขียน 0 / ' + blocks + ' บล็อก');
        for (let i = 0; i < blocks; i++) {
          if (!running) throw new Error('ยกเลิกการทำงาน');
          const addr = i * BLOCK;
          const chunk = img.slice(addr, Math.min(total, addr + BLOCK));
          await link.writeBlock(addr, chunk);
          const pct = 15 + ((i + 1) / blocks) * 65;
          progress(pct, Math.min(total, addr + BLOCK));
          if (i % 16 === 0 || i === blocks - 1) {
            setStep('write', 'run', 'เขียน ' + (i + 1) + ' / ' + blocks + ' บล็อก');
          }
        }
        setStep('write', 'done', 'เขียนครบ ' + blocks + ' บล็อก');
        log('เขียนข้อมูลครบ ' + blocks + ' บล็อก (โหมดจำลอง)', 'ok');

        setStep('verify', 'run', 'ตรวจไบต์จำลอง…');
        let bad = 0;
        for (let i = 0; i < blocks; i++) {
          const addr = i * BLOCK;
          const len = Math.min(BLOCK, total - addr);
          bad += await link.verifyBlock(addr, len, img.slice(addr, addr + len));
          progress(80 + ((i + 1) / blocks) * 15, total);
        }
        if (bad) throw new Error('ตรวจไบต์ไม่ตรง ' + bad + ' ตำแหน่ง');
        setStep('verify', 'done', 'ตรงกัน 100%');
        log('ตรวจสอบไบต์ผ่าน (0 ผิดพลาด)', 'ok');

        setStep('reset', 'run', 'รีเซ็ตกล่องจำลอง…');
        await link.resetEcu();
        progress(100, total);
        setStep('reset', 'done', 'เสร็จสมบูรณ์');
        log('จำลองการอัดไฟเสร็จสมบูรณ์', 'ok');
      } else {
        /* 3. Init Write + Erase (ตามลำดับของ HondaECU / TunerPro-HondaECU) */
        if (total % 128 !== 0) throw new Error('ขนาดไฟล์ต้องหารด้วย 128 ลงตัว (ตอนนี้ ' + total + ' ไบต์)');
        setStep('erase', 'run', 'เข้าโหมดเขียน…');

        if (ecuState === 'OK') {
          for (const f of HONDA_FLASH_CFG.getInitWriteFrames(false)) {
            if (!running) throw new Error('ยกเลิกการทำงาน');
            const mt = [f[0]];
            const dt = f.slice(2, f.length - 1);
            const r = await link.sendCommand(mt, dt, { retries: 1 });
            log('init write ' + hexs(f) + ' → ' + (r ? 'ตอบ ' + hexs(r.data) : 'ไม่ตอบ'), r ? 'ok' : 'wn');
          }
          await sleep(100);
        } else if (ecuState === 'RECOVER_OLD' || ecuState === 'RECOVER_NEW') {
          log('กล่องอยู่โหมดกู้คืน (' + ecuState + ') — ใช้ลำดับ init แบบ recover', 'wn');
          await link.sendCommand([0x7B], [0x00, 0x02, 0x76, 0x03, 0x17], { retries: 1 });
          await link.sendCommand([0x7B], [0x00, 0x03, 0x75, 0x05, 0x13], { retries: 1 });
          await link.sendCommand([0x72], [0x00, 0xF1], { retries: 1 });
          await sleep(1000);
          await link.sendCommand([0x27], [0x00, 0x01, 0x00], { retries: 1 });
          await sleep(100);
        } else {
          log('กล่องอยู่โหมดแฟลชอยู่แล้ว — ข้ามขั้น init write');
        }

        /* ต้องได้สถานะเขียน 0x00 ก่อนลบเท่านั้น — f0/ff = ยังไม่พร้อมแล้วกล่องจะปฏิเสธการลบ
           (สำคัญ: ส่งคำสั่งลบตอนยังไม่พร้อม = ล้มเหลวกลางทาง) */
        let ws0 = await link.getWriteStatus();
        let waited = 0;
        while (ws0 !== 0x00 && waited < 30) {
          if (!running) throw new Error('ยกเลิกการทำงาน');
          setStep('erase', 'run', 'รอกล่องพร้อมลบ … (สถานะเขียน ' +
            (ws0 == null ? 'ไม่ตอบ' : '0x' + ws0.toString(16).toUpperCase()) + ')');
          await sleep(500);
          waited++;
          if (waited === 6) {
            /* 3 วิแล้วยังไม่พร้อม → ส่ง init write ซ้ำ 1 รอบ (กล่องชอบหลุดโหมดเขียนหลังล้มเหลวรอบก่อน) */
            log('สถานะยังไม่เป็น 0x00 — ส่ง init write ซ้ำ', 'wn');
            for (const f of HONDA_FLASH_CFG.getInitWriteFrames(false)) {
              const mt = [f[0]];
              const dt = f.slice(2, f.length - 1);
              await link.sendCommand(mt, dt, { retries: 1 });
            }
          }
          ws0 = await link.getWriteStatus();
        }
        if (ws0 !== 0x00) {
          const msg = 'กล่องยังไม่พร้อมลบ (สถานะเขียน ' + (ws0 == null ? 'ไม่ตอบ' : '0x' + ws0.toString(16).toUpperCase()) + ')';
          log(msg + ' — กล่องอยู่โหมดกู้คืน (' + ecuState + ') และไม่เปลี่ยนเป็น 0x00', 'er');
          if (ecuState === 'RECOVER_OLD' || ecuState === 'RECOVER_NEW') {
            log('คำแนะนำ: ปิดกุญแจ 10 วินาที → เปิดใหม่ (ให้กล่องบูตกลับเป็นสถานะปกติ OK) แล้วกด "เชื่อมต่อสาย" อีกครั้ง — โหมดกู้คืนมักเกิดหลังอัดล้มเหลว/ขัดจังหวะ', 'wn');
          }
          throw new Error(msg + ' — ปิดกุญแจ รอ 10 วิ เปิดใหม่แล้วลองอีกครั้ง');
        }
        log('กล่องพร้อมลบ · สถานะเขียน 0x00 (รอรวม ' + (waited * 0.5).toFixed(1) + ' วิ)', 'ok');

        const waitSec = HONDA_FLASH_CFG.eraseWaitSec;
        for (let w = waitSec; w > 0; w--) {
          if (!running) throw new Error('ยกเลิกการทำงาน');
          setStep('erase', 'run', 'รอก่อนลบ ' + w + ' วินาที…');
          await sleep(1000);
        }

        setStep('erase', 'run', 'ลบหน่วยความจำ…');
        const E = (d, o) => link.sendCommand([0x7E], d, o || { retries: 1 });
        erased = true;                       // จากจุดนี้ถ้าล้มเหลว กล่องอาจบูตไม่ขึ้น
        await E([0x01, 0x02]);
        await E([0x01, 0x03, 0x00, 0x00]);
        await link.getWriteStatus();
        await E([0x01, 0x0B, 0x00, 0x00, 0x00, 0xFF, 0xFF, 0xFF]);
        await link.getWriteStatus();
        await E([0x01, 0x0E, 0x01, 0x90]);
        await sleep(40);
        const er = await E([0x01, 0x04, 0xFF], { retries: 1, timeout: 3000 });
        if (!(er && er.data.length > 1 && er.data[1] === 0x00)) {
          throw new Error('กล่องไม่ยอมรับคำสั่งลบ (7E 01 04 FF)');
        }
        await sleep(2000);
        let eraseDone = false;
        for (let n = 0; n < 600; n++) {
          if (!running) throw new Error('ยกเลิกการทำงาน');
          progress(10 + Math.min(n / 35, 1) * 5, 0);
          await sleep(100);
          const pr = await E([0x01, 0x05], { retries: 0, timeout: 1500 });
          if (!pr || pr.data.length < 2) throw new Error('กล่องหยุดตอบระหว่างรอลบเสร็จ');
          if (pr.data[1] === 0x00) { eraseDone = true; break; }
          if (pr.data[1] === 0xFA) throw new Error('ลบบล็อกไม่สำเร็จ (กล่องตอบ 0xFA)');
        }
        if (!eraseDone) throw new Error('รอลบเสร็จเกินเวลา');
        await link.getWriteStatus();
        setStep('erase', 'done', 'ลบแล้ว');
        log('ลบหน่วยความจำเสร็จ', 'ok');
        progress(15, 0);

        /* 4. Write (128B -> fallback 64B) พร้อมตรวจที่อยู่ที่กล่องตอบกลับ */
        let writeSize = 128;
        let blocks = total / writeSize;
        let i = 0;
        /* ที่อยู่ในโปรโตคอลเป็นหน่วย 16 ไบต์ และต้องรวมฐานของ flash ด้วย — กล่อง Wave/MSX ใช้ฐาน 0x8000
           (ถ้าส่ง 0x0000 กล่องจะตอบ 06 03 08 00 = ที่อยู่ไม่ตรง + ที่อยู่ที่ต้องการ) */
        let baseBytes = 0x8000;
        let rebaseDone = false;
        setStep('write', 'run', 'เขียน 0 / ' + blocks + ' บล็อก (' + writeSize + ' B)');

        while (i < blocks) {
          if (!running) throw new Error('ยกเลิกการทำงาน');
          const addr = i * writeSize;
          const nextAddr = (i + 1 === blocks) ? null : (i + 1) * writeSize;
          const chunk = img.slice(addr, addr + writeSize);
          const wdata = HONDA_FLASH_CFG.buildWriteData(addr, chunk, nextAddr, baseBytes);
          const wr = await link.sendCommand([0x7E], wdata, { retries: 3, timeout: 1500 });

          if (!wr) {
            if (i === 0 && writeSize === 128) {
              writeSize = 64;
              blocks = total / writeSize;
              log('บล็อกแรก 128B ไม่ตอบรับ — ลดขนาดบล็อกเป็น 64B และเริ่มใหม่', 'wn');
              continue;
            }
            throw new Error('เขียนบล็อกที่ ' + (i + 1) + ' (' + writeSize + 'B) ไม่สำเร็จ (ไม่ตอบหลังลองซ้ำ)');
          }
          if (wr.rml === 7 && wr.data.length >= 4) {
            const returned = (wr.data[2] << 8) | wr.data[3];
            const baseI = Math.floor(baseBytes / 16);
            const expect = (nextAddr == null ? 0 : baseI + Math.floor(nextAddr / 16));
            if (nextAddr != null && returned !== expect) {
              const status = wr.data.length >= 2 ? wr.data[1] : -1;
              const wantBase = returned - Math.floor(nextAddr / 16);
              /* กล่องบอกที่อยู่ที่ต้องการ → ปรับฐานตามกล่องแล้วส่งบล็อกเดิมซ้ำ 1 ครั้ง */
              if (!rebaseDone && status !== 0x00 && wantBase >= 0) {
                rebaseDone = true;
                baseBytes = wantBase * 16;
                log('กล่องบอกที่อยู่ไม่ตรง (status 0x' + status.toString(16).toUpperCase() +
                  ') → ปรับฐานเป็น 0x' + baseBytes.toString(16).toUpperCase() + ' แล้วส่งบล็อกเดิมซ้ำ', 'wn');
                continue;
              }
              throw new Error('กล่องตอบที่อยู่ไม่ตรงที่บล็อก ' + (i + 1) + ' (ได้ 0x' + returned.toString(16) + ' ต้องเป็น 0x' + expect.toString(16) + ')');
            }
          }

          i += 1;
          if (writeSize === 64 && i % 2 === 0) {
            await link.sendCommand([0x7E], [0x01, 0x07], { retries: 1 });
            await sleep(200);
          }

          progress(15 + (i / blocks) * 65, i * writeSize);
          if (i % 16 === 0 || i === blocks) {
            setStep('write', 'run', 'เขียน ' + i + ' / ' + blocks + ' บล็อก (' + writeSize + ' B)');
          }
        }
        setStep('write', 'done', 'เขียนครบ ' + blocks + ' บล็อก (' + writeSize + ' B)');
        log('เขียนข้อมูลครบ ' + blocks + ' บล็อก (ขนาดบล็อก ' + writeSize + ' ไบต์)', 'ok');

        /* 5. Post-Write (ต้องทำเสมอหลังเขียนสำเร็จ ก่อนจะอ่านตรวจ) */
        setStep('reset', 'run', 'ปิดจ๊อบหลังเขียน (Post-Write)…');
        const P = (d) => link.sendCommand([0x7E], d, { retries: 1, timeout: 3000 });
        for (const code of [0x08, 0x09, 0x0A, 0x0C]) {
          if (!running) throw new Error('ยกเลิกการทำงาน');
          await P([0x01, code]);
          await sleep(500);
          const ps = await link.getWriteStatus();
          log('post-write 0x' + code.toString(16).toUpperCase() + ' → สถานะ ' + (ps == null ? 'ไม่ตอบ' : '0x' + ps.toString(16).toUpperCase()));
          if (code === 0x0C && ps !== 0x0F) throw new Error('Post-Write ไม่ผ่าน (สถานะ ' + (ps == null ? 'ไม่ตอบ' : '0x' + ps.toString(16)) + ') — อย่าปิดกุญแจ ลองอัดซ้ำ');
        }
        const fin = await P([0x01, 0x0D]);
        if (!(fin && fin.data.length > 1 && fin.data[1] === 0x0F)) {
          throw new Error('คำสั่งปิดจ๊อบ (7E 01 0D) ไม่สำเร็จ — อย่าปิดกุญแจ ลองอัดซ้ำ');
        }
        finalized = true;
        progress(85, total);
        setStep('reset', 'done', 'ปิดจ๊อบแล้ว');
        log('Post-Write สำเร็จ', 'ok');
        if (window.FlashCount) window.FlashCount.bump(s.binName);
        /* อ่านจำนวนอัดของกล่องใหม่ (ค่าปัจจุบัน) หลังอัดสำเร็จ — กล่องจะเพิ่มตัวนับเอง */
        readBoxFlashCount(true, (typeof st !== 'undefined' && st && st.ecm) ? st.ecm : null).catch(() => { });

        /* 6. อ่านกลับตรวจไบต์ (ทำหลัง Post-Write; ถ้ากล่องยังไม่อ่านได้จะข้ามพร้อมเตือน) */
        setStep('verify', 'run', 'อ่านกลับเพื่อตรวจไบต์…');
        await sleep(1000);
        const st2 = await link.detectState();
        log('สถานะกล่องหลังเขียน: ' + st2.state);
        /* อ่านกลับต้องใช้ฐานเดียวกับตอนเขียน (0x8000) ไม่ใช่ 0x0 */
        const readBase = 0x8000;
        let bad = 0, offsetRead = 0, skipped = false;
        while (offsetRead < total) {
          if (!running) throw new Error('ยกเลิกการทำงาน');
          const len = Math.min(12, total - offsetRead);
          const ra = readBase + offsetRead;
          const loc = [(ra >> 16) & 0xFF, ra & 0xFF, (ra >> 8) & 0xFF, len];
          const rr = await link.sendCommand([0x82, 0x82, 0x00], loc, { retries: 2, timeout: 1000 });
          if (!rr || rr.rml !== len + 5) {
            if (offsetRead === 0) { skipped = true; break; }
            throw new Error('อ่านกลับไม่สำเร็จที่ตำแหน่ง 0x' + offsetRead.toString(16));
          }
          for (let k = 0; k < len; k++) if (rr.data[k] !== img[offsetRead + k]) bad++;
          offsetRead += len;
          progress(85 + (offsetRead / total) * 15, offsetRead);
        }
        if (skipped) {
          setStep('verify', 'done', 'ข้าม (กล่องยังอ่านกลับไม่ได้)');
          log('อ่านกลับไม่ได้ในสถานะนี้ — ข้ามการตรวจ ให้ปิด-เปิดกุญแจแล้วอ่านตรวจเองอีกครั้ง', 'wn');
        } else {
          if (bad) throw new Error('อ่านกลับแล้วไม่ตรง ' + bad + ' ไบต์');
          setStep('verify', 'done', 'ไบต์ตรงกันทั้งหมด');
          log('ตรวจสอบไบต์ผ่าน (0 ผิดพลาด)', 'ok');
        }
        progress(100, total);
        log('อัดไฟเสร็จแล้ว — ปิดสวิตช์กุญแจ 3 วินาทีแล้วทดสอบสตาร์ท', 'ok');
      }

      App.toast('อัดไฟสำเร็จ', 'good');
    } catch (e) {
      running = false;
      updateBgIndicator();
      const cur = stepNames.find(n => {
        const el = document.querySelector('.step[data-step="' + n + '"]');
        return el && el.classList.contains('run');
      });
      if (cur) setStep(cur, 'fail', 'ล้มเหลว: ' + (e.message || 'ไม่ทราบสาเหตุ'));
      log('ผิดพลาด: ' + (e.message || e), 'er');
      if (mode === 'real' && erased && !finalized) {
        log('⚠ กล่องถูกลบแล้วแต่ยังเขียน/ปิดจ๊อบไม่เสร็จ — อย่าปิดกุญแจหรือถอดสาย ให้กดอัดไฟซ้ำทันที (กล่องจะอยู่โหมดกู้คืน)', 'er');
      }
      App.toast('อัดไฟไม่สำเร็จ — ดูบันทึก', 'bad');
      render();
      return;
    }

    running = false;
    updateBgIndicator();
    render();
  }

  function confirmSheet() {
    const s = App.state;
    const mod = App.changedBytes();
    App.sheet(
      '<div class="sh-head"><b>ยืนยันการอัดไฟ (110cc–160cc)</b><button class="x" onclick="App.closeSheet()">✕</button></div>' +
      '<div class="sh-sub">' + App.esc(s.binName) + ' · ' + App.kb(s.bin.length) + ' · ' +
      (mod ? (mod + ' ไบต์ต่าง') : '0 ไบต์ต่าง') +
      (s.xdf ? ' · ' + App.esc(s.xdfName) : '') + '</div>' +
      '<div class="note red"><b>คำเตือน:</b> ตรวจรหัสกล่องและไฟล์ให้ตรงรุ่น/ปี สำรองไฟล์เดิมทุกครั้ง ' +
      'และต่อไฟเลี้ยงให้เสถียรห้ามไฟตกขณะเขียนข้อมูล</div>' +
      '<label class="chk"><input type="checkbox" id="ckConfirm"> ฉันตรวจไฟล์และรหัสกล่อง 110cc–160cc แล้ว</label>' +
      '<label class="chk"><input type="checkbox" id="ckBatt"> ต่อแบตเตอรี่/ไฟเลี้ยงสำรองเสถียรแล้ว</label>' +
      '<button class="btn danger wide" id="btnConfirmFlash" disabled>เริ่มอัดไฟ</button>'
    );
    const a = document.getElementById('ckConfirm');
    const b = document.getElementById('ckBatt');
    const go = document.getElementById('btnConfirmFlash');
    const sync = () => { go.disabled = !(a.checked && b.checked); };
    a.onchange = sync;
    b.onchange = sync;
    go.onclick = () => { App.closeSheet(); flash(); };
  }

  /* ---------------- K-Line Raw Tool (ส่ง/รับไบต์เอง + ตัด Echo) ---------------- */
  const raw = {
    poll: false,
    last: null,
    lastOk: false,
    port: null,
    running: false,
    baud: 10400,
    buf: [],
    pendingTx: [],
    echoCount: 0,
    timer: null,
    dtr: true,
    rts: false
  };

  function rawLine(dir, bytes, extra) {
    const box = $id('rawLog');
    if (!box) return;
    const d = document.createElement('div');
    d.style.color = dir === 'TX' ? '#ffb347' : dir === 'RX' ? '#7ee787' : dir === 'DAT' ? '#6cb6ff' : '#9fb3c8';
    const t = new Date();
    const ms = String(t.getSeconds()).padStart(2, '0') + '.' + String(t.getMilliseconds()).padStart(3, '0');
    d.textContent = ms + '  ' + dir + (bytes ? '  ' + hexs(bytes) : '') + (extra ? '  ' + extra : '');
    box.appendChild(d);
    box.scrollTop = box.scrollHeight;
  }

  function rawStripEchoes() {
    while (raw.pendingTx.length && raw.buf.length > 0) {
      const tx = raw.pendingTx[0];
      const len = Math.min(tx.length, raw.buf.length);
      let same = true;
      for (let i = 0; i < len; i++) {
        if (raw.buf[i] !== tx[i]) { same = false; break; }
      }
      if (!same) break;
      if (raw.buf.length >= tx.length) {
        const echoed = raw.buf.splice(0, tx.length);
        raw.pendingTx.shift();
        raw.echoCount++;
        if (!raw.poll) rawLine('SYS', echoed, '(ตัด Echo ออก)');
      } else {
        break;
      }
    }
  }

  function rawFlush() {
    rawStripEchoes();
    if (!raw.buf.length) return;
    const r = raw.buf.slice();
    raw.buf = [];
    if (r.length >= 6 && r[0] === 0x02 && r[1] === r.length && r[2] === 0x71) {
      const ok = checksumValid(r);
      raw.last = r.slice(4, r.length - 1);
      raw.lastOk = ok;
      if (raw.poll) {
        rawLine('DAT', raw.last, ok ? '' : '(checksum ผิด)');
      } else {
        rawLine('RX', r, '(' + r.length + ' ไบต์)');
        rawLine('DAT', raw.last, ok ? '← ตาราง ' + r[3].toString(16).toUpperCase() + ' (checksum ถูก)' : '← checksum ผิด');
      }
      return;
    }
    if (raw.poll) return;
    rawLine('RX', r, '(' + r.length + ' ไบต์)');
  }

  function rawOnBytes(value) {
    if (!raw.running) return;
    for (const x of value) raw.buf.push(x);
    clearTimeout(raw.timer);
    raw.timer = setTimeout(rawFlush, 35);
  }

  async function rawStop() {
    raw.poll = false;
    clearTimeout(raw.timer);
    raw.timer = null;
    rawFlush();
    raw.running = false;
    raw.pendingTx = [];
    raw.port = null;
    try { await App.serial.disconnect(); } catch (e) { }
    const st = $id('rawState');
    if (st) st.textContent = 'ยังไม่ได้เชื่อมต่อ';
  }

  async function rawStart() {
    if (raw.running && App.serial && App.serial.open && App.serial.port && App.serial.curBaud === raw.baud) {
      App.serial.onBytes = rawOnBytes;
      raw.port = App.serial.port;
      return true;
    }
    autoTried = true;
    try {
      let port = (App.serial && (App.serial.port || App.serial.lastPort)) || await App.serial.knownPort();
      if (!port) port = await App.serial.requestPort('usb');
      if (link && mode === 'real') {
        try { await link.close(); } catch (e) { }
        link = null;
        mode = 'demo';
        const fm = $id('flashMode'); if (fm) fm.textContent = 'โหมดจำลอง';
      }
      await App.serial.openPort(port, raw.baud, 'usb', null);
      App.serial.onBytes = rawOnBytes;
      raw.port = App.serial.port;
      raw.running = true;
      try { await raw.port.setSignals({ dataTerminalReady: raw.dtr, requestToSend: raw.rts }); } catch (e) { }
      const st = $id('rawState');
      if (st) st.textContent = 'เชื่อมต่อแล้ว · ' + raw.baud + ' baud';
      rawLine('SYS', null, 'เปิดพอร์ต ' + raw.baud + ' 8N1 (เปิดระบบตัด Echo)');
      return true;
    } catch (e) {
      rawLine('SYS', null, 'เปิดไม่ได้: ' + (e && e.message ? e.message : e));
      const msg = App.serial && App.serial.friendly ? App.serial.friendly(e) : '';
      if (msg) App.toast('เปิดพอร์ตไม่ได้: ' + msg, 'bad');
      return false;
    }
  }

  function csum(bytes, csumMode) {
    const s = bytes.reduce((a, b) => (a + b) & 0xFF, 0);
    if (csumMode === 'sum') return bytes.concat([s]);
    if (csumMode === 'twos') return bytes.concat([(0x100 - s) & 0xFF]);
    return bytes;
  }

  async function rawTx(bytes, gap, quiet) {
    raw.pendingTx.push(Array.from(bytes));
    if (gap > 0) {
      for (const b of bytes) {
        await App.serial.writeBytes([b]);
        await sleep(gap);
      }
    } else {
      await App.serial.writeBytes(bytes);
    }
    if (!quiet) rawLine('TX', bytes);
    await sleep(30);
    rawStripEchoes();
  }

  async function rawSend() {
    const inp = $id('rawHex');
    const hex = (inp.value || '').replace(/0x/gi, '').replace(/[^0-9a-f]/gi, '');
    if (!hex || hex.length % 2) { App.toast('ใส่ hex เป็นคู่ เช่น 72 05 71 17', 'bad'); return; }
    let bytes = [];
    for (let i = 0; i < hex.length; i += 2) bytes.push(parseInt(hex.substr(i, 2), 16));
    bytes = csum(bytes, $id('rawSum').value);
    if (!(await rawStart())) return;
    await rawTx(bytes, parseInt($id('rawGap').value, 10) || 0);
  }

  async function rawHonda(kind) {
    if (!(await rawStart())) return;
    try {
      if (kind === 'id') {
        rawLine('SYS', null, 'ปลุกกล่อง: ต่ำ 70 ms → สูง 130 ms');
        await App.serial.port.setSignals({ break: true });
        await sleep(70);
        await App.serial.port.setSignals({ break: false });
        await sleep(130);
        await rawTx([0xFE, 0x04, 0x72, 0x8C], 0);
        await sleep(250);
        await rawTx(csum([0x72, 0x05, 0x00, 0xF0], 'twos'), 0);
      } else {
        await rawTx(csum([0x72, 0x05, 0x71, 0x17], 'twos'), 0);
      }
    } catch (e) {
      App.toast('ส่งไม่สำเร็จ: ' + e.message, 'bad');
    }
  }

  async function rawPollToggle() {
    const btn = $id('rawPoll');
    if (raw.poll) {
      raw.poll = false;
      if (btn) btn.textContent = 'อ่านต่อเนื่อง';
      return;
    }
    if (!(await rawStart())) return;
    raw.poll = true;
    if (btn) btn.textContent = 'หยุดอ่าน';
    rawLine('SYS', null, 'อ่านตาราง 17 ต่อเนื่อง (ตัด Echo และแสดงเฉพาะ DAT)');
    const req = csum([0x72, 0x05, 0x71, 0x17], 'twos');
    while (raw.poll && raw.running) {
      try { await rawTx(req, 0, true); } catch (e) { break; }
      await sleep(250);
    }
    raw.poll = false;
    if ($id('rawPoll')) $id('rawPoll').textContent = 'อ่านต่อเนื่อง';
  }

  async function rawCopy() {
    const t = $id('rawLog').innerText;
    try {
      await navigator.clipboard.writeText(t);
      App.toast('คัดลอกบันทึกแล้ว', 'good');
    } catch (e) {
      App.toast('คัดลอกไม่ได้', 'bad');
    }
  }

  async function rawBreak() {
    if (!(await rawStart())) return;
    const ms = parseInt($id('rawBreakMs').value, 10) || 70;
    try {
      await App.serial.port.setSignals({ break: true });
      await sleep(ms);
      await App.serial.port.setSignals({ break: false });
      rawLine('SYS', null, 'BREAK (ลากสายต่ำ) ' + ms + ' ms');
    } catch (e) {
      App.toast('สายนี้ไม่รองรับ BREAK: ' + e.message, 'bad');
    }
  }

  async function rawSignals() {
    raw.dtr = $id('rawDtr').checked;
    raw.rts = $id('rawRts').checked;
    if (!App.serial.port) return;
    try {
      await App.serial.port.setSignals({ dataTerminalReady: raw.dtr, requestToSend: raw.rts });
      rawLine('SYS', null, 'DTR=' + (raw.dtr ? 1 : 0) + ' RTS=' + (raw.rts ? 1 : 0));
    } catch (e) { }
  }

  function rawSheet() {
    const bauds = [10400, 9600, 4800, 38400, 57600, 115200];
    App.sheet(
      '<div class="sh-head"><b>เครื่องมือ K-line (110cc–160cc)</b><button class="x" id="rawX">✕</button></div>' +
      '<div class="sh-sub" id="rawState">ยังไม่ได้เชื่อมต่อ</div>' +
      '<div class="lbl">บอดเรต</div><div class="row" style="flex-wrap:wrap;gap:6px" id="rawBauds">' +
      bauds.map(b => '<button class="btn sm" data-b="' + b + '">' + b + '</button>').join('') + '</div>' +
      '<div class="lbl">กระตุกสาย (BREAK)</div>' +
      '<div class="row" style="gap:6px"><input id="rawBreakMs" type="number" value="70" style="width:80px"> ms ' +
      '<button class="btn sm" id="rawBrk">ส่ง BREAK</button></div>' +
      '<div class="lbl">ทดสอบอ่านจากกล่อง Honda (อ่านอย่างเดียว)</div>' +
      '<div class="row" style="gap:6px;flex-wrap:wrap"><button class="btn sm" id="rawH1">ปลุก + อ่านรหัส</button>' +
      '<button class="btn sm" id="rawH2">อ่านตาราง 17 (ค่าสด)</button>' +
      '<button class="btn sm" id="rawPoll">อ่านต่อเนื่อง</button></div>' +
      '<div class="lbl">ส่งไบต์ (hex)</div>' +
      '<input id="rawHex" placeholder="เช่น 72 05 71 17" style="width:100%;box-sizing:border-box">' +
      '<div class="row" style="gap:10px;margin-top:6px;flex-wrap:wrap;align-items:center">' +
      '<label>checksum <select id="rawSum"><option value="">ไม่ต่อ</option><option value="sum">ผลรวม 8 บิต</option><option value="twos" selected>ส่วนเติมเต็มสอง (Honda)</option></select></label>' +
      '<label>เว้นระหว่างไบต์ <input id="rawGap" type="number" value="0" style="width:56px"> ms</label></div>' +
      '<div class="row" style="gap:6px;margin-top:6px"><button class="btn sm" id="rawSend">ส่ง</button>' +
      '<button class="btn sm" id="rawConn">เชื่อมต่อ/ฟัง</button><button class="btn sm" id="rawClr">ล้างจอ</button><button class="btn sm" id="rawCp">คัดลอก</button></div>' +
      '<div class="row" style="gap:12px;margin-top:6px"><label><input type="checkbox" id="rawDtr" checked> DTR</label>' +
      '<label><input type="checkbox" id="rawRts"> RTS</label></div>' +
      '<div class="lbl">บันทึกส่ง/รับ (ระบบตัด Echo ของคำสั่งที่ส่งออกให้อัตโนมัติ)</div>' +
      '<div id="rawLog" style="font:12px monospace;height:190px;overflow:auto;background:rgba(0,0,0,.35);padding:8px;border-radius:8px"></div>'
    );

    const paint = () => document.querySelectorAll('#rawBauds [data-b]').forEach(el => {
      const on = parseInt(el.dataset.b, 10) === raw.baud;
      el.style.outline = on ? '2px solid var(--red, #ff5a44)' : '';
      el.style.fontWeight = on ? '700' : '';
    });

    document.querySelectorAll('#rawBauds [data-b]').forEach(el => {
      el.onclick = async () => {
        raw.baud = parseInt(el.dataset.b, 10);
        paint();
        if (raw.running) await rawStart();
      };
    });

    paint();
    $id('rawX').onclick = () => {
      raw.poll = false;
      clearTimeout(raw.timer);
      raw.timer = null;
      App.closeSheet();
      autoTried = false;
    };
    $id('rawConn').onclick = rawStart;
    $id('rawH1').onclick = () => rawHonda('id');
    $id('rawH2').onclick = () => rawHonda('live');
    $id('rawCp').onclick = rawCopy;
    $id('rawPoll').onclick = rawPollToggle;
    $id('rawSend').onclick = rawSend;
    $id('rawBrk').onclick = rawBreak;
    $id('rawClr').onclick = () => { $id('rawLog').innerHTML = ''; };
    $id('rawDtr').onchange = rawSignals;
    $id('rawRts').onchange = rawSignals;
    if (raw.running) $id('rawState').textContent = 'เชื่อมต่อแล้ว · ' + raw.baud + ' baud';
  }

  function protocolSheet() {
    App.sheet(
      '<div class="sh-head"><b>โปรโตคอล & การทำงาน K-Line</b><button class="x" onclick="App.closeSheet()">✕</button></div>' +
      '<div class="sh-sub">โหมดอัดไฟปรับเป็น K-Line 10400 8N1 และตัด Echo ที่สะท้อนจากวงจรสาย K-Line ออกก่อนตรวจคำตอบ:</div>' +
      '<div class="note blue mono" style="font-size:10px;line-height:1.8">BAUD: 10400 8N1 · ECHO FILTER: ON\n' +
      'WAKE: BREAK 70ms -> HIGH 130ms -> FE 04 72 8C / 2C 54 4E 23\n' +
      'INIT: 72 05 00 F0 99 · CSUM: Two\'s Complement ((0x100 - sum) & 0xFF)</div>' +
      '<div class="sh-sub" style="margin-top:9px">ควรยืนยันคำสั่งเฉพาะรุ่นกล่องและทดสอบบนม้านั่งไฟเลี้ยงนิ่งก่อนใช้งานจริง</div>'
    );
  }

  /* ---------------- Hold to Flash ---------------- */
  function bindHold() {
    const btn = $id('btnFlash');
    const fill = $id('flashHold');
    if (!btn) return;
    const stop = () => {
      clearInterval(holdTimer);
      holdTimer = 0;
      if (fill) fill.style.width = '0%';
    };
    const start = () => {
      if (running || !App.state.bin) return;
      if (mode === 'real' && !link) {
        App.toast('ยังไม่ได้เชื่อมต่อสาย — กด "เชื่อมต่อสาย" หรือใช้โหมดจำลอง', 'bad');
        return;
      }
      holdStart = Date.now();
      if (fill) fill.style.width = '0%';
      holdTimer = setInterval(() => {
        const p = Math.min(1, (Date.now() - holdStart) / 1200);
        if (fill) fill.style.width = (p * 100) + '%';
        if (p >= 1) {
          stop();
          if (mode === 'real') confirmSheet();
          else flash();
        }
      }, 30);
    };
    btn.style.touchAction = 'none';
    btn.style.userSelect = 'none';
    btn.style.webkitUserSelect = 'none';
    btn.style.webkitTouchCallout = 'none';
    btn.addEventListener('contextmenu', e => e.preventDefault());
    btn.addEventListener('pointerdown', e => {
      e.preventDefault();
      try { btn.setPointerCapture(e.pointerId); } catch (err) { }
      start();
    });
    btn.addEventListener('pointerup', stop);
    btn.addEventListener('pointercancel', stop);
    btn.addEventListener('lostpointercapture', stop);
  }

  /* ---------------- Event Binding ---------------- */
  function bindOnce() {
    if (built) return;
    built = true;

    if ($id('btnBackup')) $id('btnBackup').onclick = () => {
      const s = App.state;
      if (!s.orig) return;
      const base = (s.binName || 'ecu').replace(/\.[^.]+$/, '');
      App.download(base + '-backup.bin', s.orig);
      App.toast('สำรองไฟล์เดิมแล้ว', 'good');
      log('ดาวน์โหลดไฟล์สำรอง ' + base + '-backup.bin', 'ok');
    };

    if ($id('btnExport')) $id('btnExport').onclick = () => {
      const s = App.state;
      if (!s.bin) return;
      const base = (s.binName || 'ecu').replace(/\.[^.]+$/, '');
      App.download(base + '-tuned.bin', s.bin);
      App.toast('บันทึกไฟล์ที่จูนแล้ว', 'good');
      log('บันทึก ' + base + '-tuned.bin', 'ok');
    };

    if ($id('btnFlashLoadBin')) $id('btnFlashLoadBin').onclick = () => App.pick('bin');
    if ($id('btnFlashLoadXdf')) $id('btnFlashLoadXdf').onclick = () => App.pick('xdf');

    if ($id('btnConnect')) $id('btnConnect').onclick = startConnectReal;
    if ($id('btnSim')) $id('btnSim').onclick = useDemo;
    if ($id('flashMode')) {
      $id('flashMode').style.cursor = 'pointer';
      $id('flashMode').onclick = protocolSheet;
    }
    if ($id('ckDefRow')) $id('ckDefRow').onclick = protocolSheet;
    const proto = $id('btnProto');
    if (proto) proto.onclick = protocolSheet;
    const rawBtn = $id('btnRaw');
    if (rawBtn) rawBtn.onclick = rawSheet;

    bindHold();

    App.on('binchange', render);
    App.on('binload', render);
    App.on('xdfchange', render);
  }

  App.registerView('flash', { render });
  App.on('binchange', () => {
    if (!built) return;
    const t = $id('flashMod');
    if (t) render();
  });
})();
