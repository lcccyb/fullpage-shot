/* 一键整页长截图 —— 后台逻辑 v1.4
   v1.4 关键修复：
   - 不再向目标页面注入脚本做拼接与保存，改为全部在扩展后台用 OffscreenCanvas 完成，
     通过 downloads 接口落盘，彻底规避 "Cannot access contents of the page" 权限报错。
   - 每次截图之间加入间隔与失败重试，规避截图频率配额报错。
   - 页面类型校验，内置页/扩展页/商店页直接给出中文提示，不抛英文异常。 */

const MAX_CHUNK_H = 6000;    // 分块模式单块最大高度
const MAX_SINGLE_H = 15000;  // 单图模式高度上限
const MAX_CANVAS_H = 30000;  // 画布高度上限，超出等比缩放
const MAX_TOP_BAR_H = 600;   // 顶部补截区域最大高度
const SHOT_GAP = 320;        // 两次截图之间的间隔毫秒
const RETRY_GAP = 800;       // 截图失败重试间隔

let keepAliveTimer = null;
function startKeepAlive() {
  if (keepAliveTimer) return;
  keepAliveTimer = setInterval(() => chrome.runtime.getPlatformInfo(() => {}), 20000);
}
function stopKeepAlive() {
  if (keepAliveTimer) {
    clearInterval(keepAliveTimer);
    keepAliveTimer = null;
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function b64ToBytes(b64) {
  const bin = atob(b64);
  const len = bin.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function bytesToBase64(bytes) {
  let bin = '';
  const CH = 0x8000;
  for (let i = 0; i < bytes.length; i += CH) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
  }
  return btoa(bin);
}

function buildName(title) {
  const t = (title || 'page').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 60);
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${t}_${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.png`;
}

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== 'capture-full-page') return;
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !tab.id) return;
    const res = await captureFullPage(tab.id, buildName(tab.title));
    if (res && res.ok) {
      chrome.action.setBadgeText({ tabId: tab.id, text: 'OK' });
      chrome.action.setBadgeBackgroundColor({ tabId: tab.id, color: '#2563eb' });
      setTimeout(() => {
        try { chrome.action.setBadgeText({ tabId: tab.id, text: '' }); } catch (e) {}
      }, 4000);
    }
  } catch (e) {}
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && msg.type === 'CAPTURE_FULL_PAGE') {
    captureFullPage(msg.tabId, msg.filename)
      .then(sendResponse)
      .catch((err) => {
        sendResponse({ ok: false, error: err && err.message ? err.message : String(err) });
      });
    return true;
  }
});

async function cdp(tabId, method, params) {
  return await chrome.debugger.sendCommand({ tabId }, method, params || {});
}

async function shotOnce(tabId, params) {
  try {
    return await cdp(tabId, 'Page.captureScreenshot', params);
  } catch (e) {
    await sleep(RETRY_GAP);
    return await cdp(tabId, 'Page.captureScreenshot', params);
  }
}

async function captureFullPage(tabId, filename) {
  startKeepAlive();
  let attached = false;
  let emulationOn = false;
  try {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    const url = (tab && tab.url) || '';
    if (!/^(https?|file):/i.test(url)) {
      throw new Error('当前页面类型不支持截图（例如浏览器设置页、扩展管理页、应用商店页），请切换到普通网页后再试。');
    }

    try {
      await chrome.debugger.attach({ tabId }, '1.3');
      attached = true;
    } catch (e) {
      const m = String((e && e.message) || e);
      if (!/already attached/i.test(m)) {
        throw new Error('无法连接该页面：' + m + '。若反复出现，请在扩展管理页重新加载本扩展后刷新网页再试。');
      }
    }

    await cdp(tabId, 'Page.enable');

    await preScroll(tabId);

    const info = await getPageInfo(tabId);
    if (!info.sw || !info.sh) throw new Error('未能获取页面尺寸，请刷新页面后重试。');

    const topH = await detectTopBar(tabId);
    const bottomH = await detectBottomBar(tabId);

    const chunks = [];
    if (info.sh <= MAX_SINGLE_H) {
      emulationOn = true;
      await cdp(tabId, 'Emulation.setDeviceMetricsOverride', {
        width: info.vw,
        height: info.sh,
        deviceScaleFactor: 1,
        mobile: false
      });
      await sleep(500);
      const shot = await shotOnce(tabId, { format: 'png', fromSurface: true });
      chunks.push(shot.data);
      await cdp(tabId, 'Emulation.clearDeviceMetricsOverride');
      emulationOn = false;
      await sleep(400);
    } else {
      await relocateBottomFixed(tabId);
      for (let y = 0; y < info.sh; y += MAX_CHUNK_H) {
        const h = Math.min(MAX_CHUNK_H, info.sh - y);
        const shot = await shotOnce(tabId, {
          format: 'png',
          fromSurface: true,
          captureBeyondViewport: true,
          clip: { x: 0, y: y, width: info.sw, height: h, scale: 1 }
        });
        chunks.push(shot.data);
        await sleep(SHOT_GAP);
      }
      await restoreBottomFixed(tabId);
    }

    let topData = null;
    if (topH > 0) {
      try {
        await cdp(tabId, 'Runtime.evaluate', { expression: 'window.scrollTo(0, 0)', returnByValue: true });
        await sleep(450);
        const tshot = await shotOnce(tabId, { format: 'png', fromSurface: true });
        topData = tshot.data;
        await sleep(SHOT_GAP);
      } catch (e) {}
    }

    let viewData = null;
    if (bottomH > 0) {
      try {
        await cdp(tabId, 'Runtime.evaluate', {
          expression: 'window.scrollTo(0, Math.max(document.body.scrollHeight, document.documentElement.scrollHeight))',
          returnByValue: true
        });
        await sleep(450);
        const vshot = await shotOnce(tabId, { format: 'png', fromSurface: true });
        viewData = vshot.data;
        await cdp(tabId, 'Runtime.evaluate', { expression: 'window.scrollTo(0, 0)', returnByValue: true }).catch(() => {});
      } catch (e) {}
    }

    const blob = await buildImage({
      chunks: chunks,
      w: info.sw,
      h: info.sh,
      topData: topData,
      topH: topH,
      viewData: viewData,
      bottomH: bottomH
    });

    const bytes = new Uint8Array(await blob.arrayBuffer());
    const dataUrl = 'data:image/png;base64,' + bytesToBase64(bytes);
    await chrome.downloads.download({ url: dataUrl, filename: filename, saveAs: false });

    return { ok: true, width: info.sw, height: info.sh, topBar: topH, bottomBar: bottomH, file: filename };
  } finally {
    if (emulationOn) {
      try { await cdp(tabId, 'Emulation.clearDeviceMetricsOverride'); } catch (e) {}
    }
    if (attached) {
      try { await chrome.debugger.detach({ tabId }); } catch (e) {}
    }
    stopKeepAlive();
  }
}

async function preScroll(tabId) {
  await cdp(tabId, 'Runtime.evaluate', {
    expression: `(async () => {
      const step = Math.max(300, window.innerHeight * 0.85);
      const total = Math.max(document.body.scrollHeight, document.documentElement.scrollHeight);
      for (let y = 0; y < total; y += step) {
        window.scrollTo(0, y);
        await new Promise(r => setTimeout(r, 80));
      }
      window.scrollTo(0, 0);
      await new Promise(r => setTimeout(r, 300));
      return true;
    })()`,
    awaitPromise: true,
    returnByValue: true
  }).catch(() => {});
}

async function getPageInfo(tabId) {
  const res = await cdp(tabId, 'Runtime.evaluate', {
    expression: `(() => {
      const de = document.documentElement;
      const b = document.body;
      return {
        vw: window.innerWidth,
        vh: window.innerHeight,
        sw: Math.max(de.scrollWidth, b ? b.scrollWidth : 0),
        sh: Math.max(de.scrollHeight, b ? b.scrollHeight : 0)
      };
    })()`,
    returnByValue: true
  });
  return (res && res.result && res.result.value) || {};
}

async function detectTopBar(tabId) {
  const res = await cdp(tabId, 'Runtime.evaluate', {
    expression: `(() => {
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      let best = 0;
      for (const el of document.querySelectorAll('body *')) {
        const cs = getComputedStyle(el);
        if (cs.position !== 'fixed' && cs.position !== 'sticky') continue;
        const r = el.getBoundingClientRect();
        if (r.width < vw * 0.6 || r.height < 10) continue;
        if (r.top > 12) continue;
        if (r.height > vh * 0.4) continue;
        if (r.height > best) best = r.height;
      }
      return Math.round(best);
    })()`,
    returnByValue: true
  }).catch(() => null);
  const v = res && res.result && res.result.value;
  if (typeof v !== 'number' || v <= 0) return 0;
  return Math.min(v, MAX_TOP_BAR_H);
}

async function detectBottomBar(tabId) {
  const res = await cdp(tabId, 'Runtime.evaluate', {
    expression: `(() => {
      const vh = window.innerHeight;
      const vw = window.innerWidth;
      let best = 0;
      for (const el of document.querySelectorAll('body *')) {
        const cs = getComputedStyle(el);
        if (cs.position !== 'fixed' && cs.position !== 'sticky') continue;
        const r = el.getBoundingClientRect();
        if (r.width < vw * 0.5 || r.height < 8) continue;
        if (Math.abs(r.bottom - vh) > 10) continue;
        if (r.height > vh * 0.6) continue;
        if (r.height > best) best = r.height;
      }
      return Math.round(best);
    })()`,
    returnByValue: true
  }).catch(() => null);
  const v = res && res.result && res.result.value;
  return typeof v === 'number' && v > 0 ? v : 0;
}

async function relocateBottomFixed(tabId) {
  await cdp(tabId, 'Runtime.evaluate', {
    expression: `(() => {
      window.__fpBackup = window.__fpBackup || [];
      window.__fpBackup.length = 0;
      const de = document.documentElement;
      const docH = Math.max(de.scrollHeight, document.body ? document.body.scrollHeight : 0);
      const vh = window.innerHeight;
      const vw = window.innerWidth;
      for (const el of document.querySelectorAll('body *')) {
        const cs = getComputedStyle(el);
        if (cs.position !== 'fixed' && cs.position !== 'sticky') continue;
        const r = el.getBoundingClientRect();
        if (r.width < vw * 0.5 || r.height < 8) continue;
        if (Math.abs(r.bottom - vh) > 60) continue;
        window.__fpBackup.push({
          el: el,
          position: el.style.position,
          top: el.style.top,
          left: el.style.left,
          right: el.style.right,
          bottom: el.style.bottom,
          width: el.style.width,
          zIndex: el.style.zIndex
        });
        el.style.position = 'absolute';
        el.style.top = Math.max(0, docH - r.height) + 'px';
        el.style.bottom = 'auto';
        el.style.left = r.left + 'px';
        el.style.right = 'auto';
        el.style.width = r.width + 'px';
        el.style.zIndex = '2147483647';
      }
      return window.__fpBackup.length;
    })()`,
    returnByValue: true
  }).catch(() => {});
}

async function restoreBottomFixed(tabId) {
  await cdp(tabId, 'Runtime.evaluate', {
    expression: `(() => {
      if (!window.__fpBackup) return 0;
      for (const it of window.__fpBackup) {
        try {
          it.el.style.position = it.position;
          it.el.style.top = it.top;
          it.el.style.left = it.left;
          it.el.style.right = it.right;
          it.el.style.bottom = it.bottom;
          it.el.style.width = it.width;
          it.el.style.zIndex = it.zIndex;
        } catch (e) {}
      }
      const n = window.__fpBackup.length;
      window.__fpBackup.length = 0;
      return n;
    })()`,
    returnByValue: true
  }).catch(() => {});
}

async function buildImage(opt) {
  const scale = opt.h > MAX_CANVAS_H ? MAX_CANVAS_H / opt.h : 1;
  const cw = Math.max(1, Math.round(opt.w * scale));
  const ch = Math.max(1, Math.round(opt.h * scale));

  const canvas = new OffscreenCanvas(cw, ch);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, cw, ch);

  let y = 0;
  for (const d of opt.chunks) {
    const bmp = await createImageBitmap(new Blob([b64ToBytes(d)], { type: 'image/png' }));
    const dh = bmp.height * scale;
    ctx.drawImage(bmp, 0, 0, bmp.width, bmp.height, 0, y, cw, dh);
    y += dh;
    if (bmp.close) bmp.close();
  }

  if (opt.topData && opt.topH > 0) {
    const bmp = await createImageBitmap(new Blob([b64ToBytes(opt.topData)], { type: 'image/png' }));
    const srcH = Math.min(opt.topH, bmp.height);
    ctx.drawImage(bmp, 0, 0, bmp.width, srcH, 0, 0, cw, Math.max(1, Math.round(srcH * scale)));
    if (bmp.close) bmp.close();
  }

  if (opt.viewData && opt.bottomH > 0) {
    const bmp = await createImageBitmap(new Blob([b64ToBytes(opt.viewData)], { type: 'image/png' }));
    const srcH = Math.min(opt.bottomH, bmp.height);
    const dstH = Math.max(1, Math.round(srcH * scale));
    ctx.drawImage(bmp, 0, bmp.height - srcH, bmp.width, srcH, 0, ch - dstH, cw, dstH);
    if (bmp.close) bmp.close();
  }

  return await canvas.convertToBlob({ type: 'image/png' });
}