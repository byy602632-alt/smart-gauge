/* ============================================================
   ECU TUNE — flash screen (Honda 110cc-160cc K-Line + Echo Filter)
   ============================================================ */
(function () {
  'use strict';

  const BLOCK = 256;
  let link = null;
  let mode = 'demo';
  let running = false;
  let built = false;
  let holdTimer = 0, holdStart = 0;

  /* ---------------- Honda 110cc-160cc K-Line Flash Config ----------------
     ปรับเฟรมและลำดับคำสั่งตามรหัสกล่อง / bootloader ของรถแต่ละรุ่น
     หมายเหตุ: กล่อง PGM-FI แต่ละรหัสมีลำดับปลุก/ปลดล็อก/เขียนต่างกัน
     ควรยืนยันคำสั่งเฉพาะรุ่นก่อนส่งคำสั่งลบหรือเขียนหน่วยความจำจริง */
  const HONDA_FLASH_CFG = {
    baud: 10400,
    wakeLowMs: 70,
    wakeHighMs: 130,
    wakeFrames: [
      [0xFE, 0x04, 0x72, 0x8C],
      [0x2C, 0x54, 0x4E, 0x23],
      [0x2C, 0x41, 0x4E, 0x23]
    ],
    initFrame: [0x72, 0x05, 0x00, 0xF0, 0x99],
    infoCmd: [0x72, 0x05, 0x00, 0xF0, 0x99],
    /* ใส่ฟังก์ชันสร้างเฟรมจริงของรุ่นกล่องเมื่อต้องการเขียนหน่วยความจำจริง:
       - buildEraseFrame(sizeBytes): คืนค่า Array ของไบต์คำสั่งลบช่วงหน่วยความจำ
       - buildWriteFrame(addr, chunkUint8): คืนค่า Array ของไบต์คำสั่งเขียนบล็อก
       - buildReadFrame(addr, len): คืนค่า Array ของไบต์คำสั่งอ่านกลับเพื่อตรวจไบต์
       - buildResetFrame(): คืนค่า Array ของไบต์คำสั่งรีเซ็ตกล่อง
       - isValidAck(respBytes, stage): คืนค่า true เมื่อเป็นคำตอบยืนยันที่ถูกต้องของขั้นนั้น */
    buildEraseFrame: null,
    buildWriteFrame: null,
    buildReadFrame: null,
    buildResetFrame: null,
    isValidAck: null
  };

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
    const total = s.bin ? s.bin.length : 0;
    const fill = $id('flashFill');
    if (fill) fill.style.width = Math.max(0, Math.min(100, pct)) + '%';
    if ($id('flashPct')) $id('flashPct').textContent = Math.round(pct) + '%';
    if ($id('flashBytes')) {
      $id('flashBytes').textContent = Math.round((bytesDone || 0) / 1024) + ' / ' + Math.round(total / 1024) + ' KB';
    }
  }

  function log(msg, cls) {
    const box = $id('flashLog');
    if (!box) return;
    box.innerHTML += (box.dataset.started ? '\n' : '');
    box.dataset.started = '1';
    const t = new Date();
    const stamp = String(t.getHours()).padStart(2, '0') + ':' +
      String(t.getMinutes()).padStart(2, '0') + ':' +
      String(t.getSeconds()).padStart(2, '0');
    const span = document.createElement('span');
    if (cls) span.className = cls;
    span.textContent = stamp + '  ' + msg;
    box.appendChild(span);
    box.scrollTop = box.scrollHeight;
  }

  function clearLog() {
    const box = $id('flashLog');
    if (box) { box.innerHTML = ''; box.dataset.started = ''; }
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
    if (App.state.tab === 'flash') setTimeout(autoFlashConnect, 0);
    const s = App.state;
    const has = !!s.bin;
    const mod = App.changedBytes();

    $id('flashSrc').textContent = has ? 'READY' : 'ไม่มีไฟล์';
    $id('flashName').textContent = has ? s.binName : '—';
    $id('flashSize').textContent = has ? App.kb(s.bin.length) + ' (' + s.bin.length.toLocaleString('en-US') + ' ไบต์)' : '—';
    $id('flashMod').innerHTML = has ? (mod ? '<span style="color:var(--amber)">' + mod + ' ไบต์</span>' : '0 ไบต์ (เดิม)') : '—';
    $id('flashXdf').textContent = s.xdfName || (has ? 'ไม่มี (สแกน)' : '—');

    const chk = $id('flashCheck');
    if (!has) { chk.textContent = '—'; chk.className = 'v'; }
    else if (s.xdf && s.xdf.binSize && s.xdf.binSize !== s.bin.length) {
      chk.innerHTML = 'ขนาดไม่ตรง XDF (' + App.kb(s.xdf.binSize) + ')';
      chk.className = 'v bad';
    } else {
      chk.textContent = 'ผ่าน · ' + App.kb(s.bin.length);
      chk.className = 'v good';
    }

    $id('flashMode').textContent = running ? 'กำลังทำงาน' : (mode === 'demo' ? 'โหมดจำลอง' : 'อุปกรณ์จริง (K-Line)');
    $id('btnFlash').disabled = running || !has;
    $id('btnBackup').disabled = !has;
    $id('btnExport').disabled = !has;
    $id('btnConnect').disabled = running;
    $id('btnSim').disabled = running;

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
    }

    async start() {
      this.open = true;
      this.reader = this.port.readable.getReader();
      this.readLoop();
    }

    async readLoop() {
      try {
        while (this.open) {
          const { value, done } = await this.reader.read();
          if (done) break;
          if (value && value.length) this.feed(value);
        }
      } catch (e) { /* closed */ }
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

    async wakeAndInit() {
      this.echoStrippedBytes = 0;
      this.echoFrames = 0;
      try {
        await this.port.setSignals({ break: true });
        await sleep(HONDA_FLASH_CFG.wakeLowMs);
        await this.port.setSignals({ break: false });
        await sleep(HONDA_FLASH_CFG.wakeHighMs);
      } catch (e) { }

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

    async close() {
      this.open = false;
      try { if (this.reader) await this.reader.cancel(); } catch (e) { }
      try { this.reader && this.reader.releaseLock(); } catch (e) { }
      try { await this.port.close(); } catch (e) { }
      this.port = null;
    }
  }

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

  function startConnectReal() {
    App.chooseTransport(kind => connectReal(kind));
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
      const baud = App.serial.baud() || HONDA_FLASH_CFG.baud;
      if (kind !== 'ble') {
        App.serial.lastPort = port;
        await port.open({ baudRate: baud, dataBits: 8, stopBits: 1, parity: 'none' });
      }
    } catch (e) {
      const msg = App.serial.friendly(e);
      if (msg && kind !== 'auto') App.toast('เปิดพอร์ตไม่ได้: ' + msg, 'bad');
      return;
    }

    if (link && link.close) {
      try { await link.close(); } catch (e) { }
    }

    link = new HondaKlineFlashLink(port);
    await link.start();
    mode = 'real';
    $id('flashMode').textContent = 'อุปกรณ์จริง (K-Line)';
    $id('btnConnect').textContent = 'เปลี่ยนสาย';
    setStep('connect', 'run', 'กำลังปลุกกล่อง K-Line…');
    log('เปิดพอร์ตที่ ' + (App.serial.baud() || HONDA_FLASH_CFG.baud) + ' baud · เริ่มปลุกกล่องและตัด Echo');

    await sleep(400);
    let initResp = [];
    try {
      initResp = await link.wakeAndInit();
    } catch (e) {
      log('การปลุกมีแจ้งเตือน: ' + e.message, 'wn');
    }

    if (initResp.length > 0) {
      const hexOut = hexs(initResp);
      log('กล่องตอบกลับหลังตัด Echo (' + initResp.length + ' ไบต์): ' + hexOut, 'ok');
      setStep('connect', 'done', 'ตอบกลับแล้ว (' + initResp.length + ' B)');
      App.toast('เชื่อมต่อกล่อง K-Line แล้ว', 'good');
    } else if (link.echoFrames > 0) {
      log('ตัดไบต์สะท้อนกลับ (Echo) ออกแล้ว ' + link.echoFrames + ' ชุด (' + link.echoStrippedBytes + ' ไบต์) แต่ยังไม่พบเฟรมคำตอบจาก ECU', 'wn');
      setStep('connect', 'run', 'ตัด Echo แล้ว · รอคำสั่งแฟลช');
      App.toast('ตัด Echo แล้ว — ตรวจไฟเลี้ยง/โหมดกล่อง', 'bad');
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
    $id('flashMode').textContent = 'โหมดจำลอง';
    $id('btnConnect').textContent = 'เชื่อมต่อสาย';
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
    resetSteps();
    clearLog();
    render();

    const img = s.bin;
    const total = img.length;

    try {
      setStep('check', 'run', 'ตรวจไฟล์และขนาด…');
      log('ตรวจไฟล์ ' + s.binName + ' · ' + App.kb(total));
      if (total < 512) throw new Error('ไฟล์เล็กเกินไป');
      if (s.xdf && s.xdf.binSize && s.xdf.binSize !== total) {
        throw new Error('ขนาดไฟล์ไม่ตรงกับ XDF (' + App.kb(s.xdf.binSize) + ')');
      }
      const mod = App.changedBytes();
      if (!mod) log('ไม่มีไบต์ที่ถูกแก้ไข — จะเขียนไฟล์ต้นฉบับทับ', 'wn');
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
        const resp = await link.wakeAndInit();
        log('ปลุกกล่อง K-Line แล้ว (ตัด Echo สะสม ' + link.echoFrames + ' ชุด) · ตอบกลับ ' + resp.length + ' ไบต์', 'ok');
        setStep('connect', 'done', 'พร้อมสื่อสาร K-Line');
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
        if (
          typeof HONDA_FLASH_CFG.buildEraseFrame !== 'function' ||
          typeof HONDA_FLASH_CFG.buildWriteFrame !== 'function' ||
          typeof HONDA_FLASH_CFG.buildReadFrame !== 'function' ||
          typeof HONDA_FLASH_CFG.buildResetFrame !== 'function'
        ) {
          throw new Error(
            'ยังไม่ได้กำหนดเฟรมคำสั่งแฟลชเฉพาะรุ่นกล่องใน HONDA_FLASH_CFG — ' +
            'จึงหยุดเพื่อป้องกันการส่งคำสั่งผิดไปยังกล่อง ECU'
          );
        }

        setStep('erase', 'run', 'ส่งคำสั่งลบหน่วยความจำ…');
        link.clearBuffer();
        await link.sendBytes(HONDA_FLASH_CFG.buildEraseFrame(total), 0);
        const erResp = await link.waitResponse(
          buf => HONDA_FLASH_CFG.isValidAck ? HONDA_FLASH_CFG.isValidAck(buf, 'erase') : (buf.length > 0),
          5000
        );
        log('ลบหน่วยความจำแล้ว · ตอบรับ: ' + hexs(erResp), 'ok');
        setStep('erase', 'done', 'ลบแล้ว');
        progress(15, 0);

        const blocks = Math.ceil(total / BLOCK);
        setStep('write', 'run', 'เขียน 0 / ' + blocks + ' บล็อก');
        for (let i = 0; i < blocks; i++) {
          if (!running) throw new Error('ยกเลิกการทำงาน');
          const addr = i * BLOCK;
          const chunk = img.slice(addr, Math.min(total, addr + BLOCK));
          link.clearBuffer();
          await link.sendBytes(HONDA_FLASH_CFG.buildWriteFrame(addr, chunk), 0);
          await link.waitResponse(
            buf => HONDA_FLASH_CFG.isValidAck ? HONDA_FLASH_CFG.isValidAck(buf, 'write') : (buf.length > 0),
            4000
          );
          const pct = 15 + ((i + 1) / blocks) * 65;
          progress(pct, Math.min(total, addr + BLOCK));
          if (i % 16 === 0 || i === blocks - 1) {
            setStep('write', 'run', 'เขียน ' + (i + 1) + ' / ' + blocks + ' บล็อก');
          }
        }
        setStep('write', 'done', 'เขียนครบ ' + blocks + ' บล็อก');
        log('เขียนข้อมูลครบ ' + blocks + ' บล็อก', 'ok');

        setStep('verify', 'run', 'อ่านกลับเพื่อตรวจไบต์…');
        let bad = 0;
        for (let i = 0; i < blocks; i++) {
          const addr = i * BLOCK;
          const len = Math.min(BLOCK, total - addr);
          link.clearBuffer();
          await link.sendBytes(HONDA_FLASH_CFG.buildReadFrame(addr, len), 0);
          const readBack = await link.waitResponse(
            buf => buf.length >= len ? { matched: true, consume: len, data: buf.slice(0, len) } : null,
            3000
          );
          for (let k = 0; k < len; k++) {
            if (readBack[k] !== img[addr + k]) bad++;
          }
          progress(80 + ((i + 1) / blocks) * 15, total);
        }
        if (bad) throw new Error('ตรวจไบต์ไม่ตรง ' + bad + ' ตำแหน่ง');
        setStep('verify', 'done', 'ไบต์ตรงกันทั้งหมด');
        log('ตรวจสอบไบต์ผ่าน (0 ผิดพลาด)', 'ok');

        setStep('reset', 'run', 'ส่งคำสั่งรีเซ็ตกล่อง…');
        link.clearBuffer();
        await link.sendBytes(HONDA_FLASH_CFG.buildResetFrame(), 0);
        progress(100, total);
        setStep('reset', 'done', 'รีเซ็ตแล้ว');
        log('อัดไฟสำเร็จ — ปิดสวิตช์กุญแจ 3 วินาทีแล้วทดสอบสตาร์ท', 'ok');
        if (window.FlashCount) window.FlashCount.bump(s.binName);
      }

      App.toast('อัดไฟสำเร็จ', 'good');
    } catch (e) {
      running = false;
      const cur = stepNames.find(n => {
        const el = document.querySelector('.step[data-step="' + n + '"]');
        return el && el.classList.contains('run');
      });
      if (cur) setStep(cur, 'fail', 'ล้มเหลว: ' + (e.message || 'ไม่ทราบสาเหตุ'));
      log('ผิดพลาด: ' + (e.message || e), 'er');
      App.toast('อัดไฟไม่สำเร็จ — ดูบันทึก', 'bad');
      render();
      return;
    }

    running = false;
    render();
  }

  function confirmSheet() {
    const s = App.state;
    const mod = App.changedBytes();
    App.sheet(
      '<div class="sh-head"><b>ยืนยันการอัดไฟ (110cc–160cc)</b><button class="x" onclick="App.closeSheet()">✕</button></div>' +
      '<div class="sh-sub">' + App.esc(s.binName) + ' · ' + App.kb(s.bin.length) + ' · แก้ ' + mod + ' ไบต์' +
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
      '<div class="sh-sub" style="margin-top:9px">หากต้องการแฟลชกล่อง Honda 110cc–160cc รุ่นใดเป็นพิเศษ ให้เติมฟังก์ชัน buildEraseFrame / buildWriteFrame / buildReadFrame / buildResetFrame ใน HONDA_FLASH_CFG ให้ตรงกับ bootloader ของรุ่นนั้น</div>'
    );
  }

  /* ---------------- Hold to Flash ---------------- */
  function bindHold() {
    const btn = $id('btnFlash');
    const fill = $id('flashHold');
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

    $id('btnBackup').onclick = () => {
      const s = App.state;
      if (!s.orig) return;
      const base = (s.binName || 'ecu').replace(/\.[^.]+$/, '');
      App.download(base + '-backup.bin', s.orig);
      App.toast('สำรองไฟล์เดิมแล้ว', 'good');
      log('ดาวน์โหลดไฟล์สำรอง ' + base + '-backup.bin', 'ok');
    };

    $id('btnExport').onclick = () => {
      const s = App.state;
      if (!s.bin) return;
      const base = (s.binName || 'ecu').replace(/\.[^.]+$/, '');
      App.download(base + '-tuned.bin', s.bin);
      App.toast('บันทึกไฟล์ที่จูนแล้ว', 'good');
      log('บันทึก ' + base + '-tuned.bin', 'ok');
    };

    $id('btnFlashLoadBin').onclick = () => App.pick('bin');
    $id('btnFlashLoadXdf').onclick = () => App.pick('xdf');
    $id('btnConnect').onclick = startConnectReal;
    $id('btnSim').onclick = useDemo;
    $id('flashMode').style.cursor = 'pointer';
    $id('flashMode').onclick = protocolSheet;
    $id('ckDefRow').onclick = protocolSheet;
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
