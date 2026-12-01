const btn = document.getElementById('btn');
const statusEl = document.getElementById('status');

function buildName(title) {
  const t = (title || 'page').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 60);
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${t}_${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.png`;
}

btn.addEventListener('click', async () => {
  btn.disabled = true;
  statusEl.textContent = '正在截取，长页面可能需要几秒…';
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !tab.id) throw new Error('未找到当前标签页。');

    const res = await chrome.runtime.sendMessage({
      type: 'CAPTURE_FULL_PAGE',
      tabId: tab.id,
      filename: buildName(tab.title)
    });

    if (!res || !res.ok) throw new Error((res && res.error) || '截图失败。');
    statusEl.textContent = `已生成 ${res.width}×${res.height} 的长图，请查看浏览器下载。`;
  } catch (e) {
    statusEl.textContent = '失败：' + (e && e.message ? e.message : String(e));
  } finally {
    btn.disabled = false;
  }
});