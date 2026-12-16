import { parseScannerResponse } from './api-response.js';

const form = document.querySelector('#scan-form');
const input = document.querySelector('#url-input');
const scanButton = document.querySelector('#scan-button');
const scanButtonLabel = scanButton.querySelector('.scan-button-label');
const urlEntry = document.querySelector('#url-entry');
const progressSection = document.querySelector('#progress-section');
const scanInlineStatus = document.querySelector('#scan-inline-status');
const scanInlineMessage = document.querySelector('#scan-inline-message');
const resultsSection = document.querySelector('#results-section');
const toast = document.querySelector('#toast');
const previewDialog = document.querySelector('#preview-dialog');
const previewFrame = document.querySelector('#preview-frame');

let packedPage = null;
let progressTimer = null;
let progressIndex = 0;
let toastTimer = null;

const progressCopy = [
  { title: 'Following the page’s trail…', message: 'Connecting to the public website and reading its HTML.' },
  { title: 'Collecting the pieces…', message: 'Trying linked stylesheets, scripts, images, fonts, and media.' },
  { title: 'Fitting everything into one URI…', message: 'Rewriting references and encoding the portable page.' },
];

function normalizeUrl(raw) {
  let value = raw.trim();
  if (!value) throw new Error('Enter a website URL first.');
  if (!/^[a-z][a-z\d+.-]*:/i.test(value)) value = `https://${value}`;
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('That URL does not look right. Try something like https://example.com.');
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new Error('Only public HTTP and HTTPS pages can be scanned.');
  }
  if (url.username || url.password) {
    throw new Error('Remove the username or password from the URL before scanning.');
  }
  url.hash = '';
  return url.href;
}

function formatBytes(value) {
  const bytes = Math.max(0, Number(value) || 0);
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}

function formatCount(value) {
  return new Intl.NumberFormat().format(Number(value) || 0);
}

function formatUriLength(value) {
  const length = Number(value) || 0;
  if (length >= 1_000_000) return `${(length / 1_000_000).toFixed(length < 10_000_000 ? 2 : 1)}M`;
  if (length >= 10_000) return `${(length / 1_000).toFixed(1)}K`;
  return formatCount(length);
}

function showToast(message, isError = false) {
  window.clearTimeout(toastTimer);
  toast.textContent = message;
  toast.classList.toggle('error', isError);
  toast.classList.add('visible');
  toastTimer = window.setTimeout(() => toast.classList.remove('visible'), isError ? 8000 : 3700);
}

function setProgressStage(index) {
  progressIndex = index;
  document.querySelectorAll('.progress-stage').forEach((stage) => {
    const stageIndex = Number(stage.dataset.stage);
    stage.classList.toggle('active', stageIndex === index);
    stage.classList.toggle('done', stageIndex < index);
  });
  const copy = progressCopy[index] || progressCopy[2];
  document.querySelector('#progress-title').textContent = copy.title;
  document.querySelector('#progress-message').textContent = copy.message;
  scanInlineMessage.textContent = copy.message;
}

function startProgress() {
  progressSection.hidden = false;
  resultsSection.hidden = true;
  scanInlineStatus.hidden = false;
  progressIndex = 0;
  setProgressStage(0);
  window.clearInterval(progressTimer);
  progressTimer = window.setInterval(() => {
    if (progressIndex < 2) setProgressStage(progressIndex + 1);
  }, 2400);
  document.querySelector('#progress-kicker').textContent = 'SCANNING THE PAGE';
  document.querySelector('#progress-title').setAttribute('aria-live', 'polite');
  document.querySelector('.site-shell').classList.add('is-scanning');
  scanButton.disabled = true;
  scanButtonLabel.textContent = 'Packing…';
  input.disabled = true;
  urlEntry.classList.remove('has-error');
}

function stopProgress() {
  window.clearInterval(progressTimer);
  progressTimer = null;
  scanInlineStatus.hidden = true;
  document.querySelector('.site-shell').classList.remove('is-scanning');
  scanButton.disabled = false;
  scanButtonLabel.textContent = 'Scan & pack';
  input.disabled = false;
}

function getOptions() {
  const optionValue = (name) => Boolean(form.elements.namedItem(name)?.checked);
  return {
    scripts: optionValue('scripts'),
    styles: optionValue('styles'),
    media: optionValue('media'),
    frames: optionValue('frames'),
  };
}

function makeDataUrl(html) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('The browser could not encode the packed page.'));
    reader.readAsDataURL(new Blob([html], { type: 'text/html;charset=utf-8' }));
  });
}

function safeSlug(value) {
  const slug = String(value || 'packed-page')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 50);
  return slug || 'packed-page';
}

function saveBlob(blob, filename) {
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = objectUrl;
  anchor.download = filename;
  anchor.rel = 'noopener';
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1500);
}

function renderWarnings(result) {
  const details = document.querySelector('#warnings-details');
  const list = document.querySelector('#warnings-list');
  const items = [...(result.warnings || [])];
  const assets = result.assets || {};
  if (assets.resourcesFailed > 0) {
    items.push(`${formatCount(assets.resourcesFailed)} asset${assets.resourcesFailed === 1 ? '' : 's'} could not be fetched or processed; the original references were kept where possible.`);
  }
  if (assets.resourcesSkipped > 0) {
    items.push(`${formatCount(assets.resourcesSkipped)} asset${assets.resourcesSkipped === 1 ? '' : 's'} was skipped because of scan or bundle limits, or was intentionally left remote.`);
  }
  if ((result.dataUriCharacters || 0) > 2_000_000) {
    items.push('This is a very long data: URI. Browser address-bar and clipboard limits vary; try the saved HTML file if the URI will not open.');
  }

  list.replaceChildren();
  for (const warning of [...new Set(items)]) {
    const item = document.createElement('li');
    item.textContent = warning;
    list.append(item);
  }
  details.hidden = items.length === 0;
  document.querySelector('#warning-count').textContent = items.length ? `${items.length} note${items.length === 1 ? '' : 's'}` : '';
}

function renderAssets(result) {
  const body = document.querySelector('#asset-table-body');
  const empty = document.querySelector('#asset-empty');
  const entries = result.assets?.entries || [];
  body.replaceChildren();
  empty.hidden = (result.assets?.resourcesFound || 0) !== 0;

  for (const entry of entries) {
    const row = document.createElement('tr');
    const assetCell = document.createElement('td');
    assetCell.textContent = entry.url || 'unknown asset';
    assetCell.title = entry.error || entry.url || '';
    const kindCell = document.createElement('td');
    kindCell.textContent = entry.kind || 'asset';
    const statusCell = document.createElement('td');
    const status = document.createElement('span');
    status.className = `asset-result ${entry.status || 'skipped'}`;
    status.textContent = entry.status === 'inlined' ? 'inlined' : entry.status || 'skipped';
    if (entry.error) status.title = entry.error;
    statusCell.append(status);
    const sizeCell = document.createElement('td');
    sizeCell.textContent = entry.bytes ? formatBytes(entry.bytes) : '—';
    row.append(assetCell, kindCell, statusCell, sizeCell);
    body.append(row);
  }

  const found = result.assets?.resourcesFound || 0;
  document.querySelector('#asset-report-count').textContent = found
    ? `${formatCount(found)} found${entries.length < found ? ` · first ${entries.length}` : ''}`
    : 'none found';
}

function renderResult(result) {
  packedPage = result;
  const assets = result.assets || {};
  const found = Number(assets.resourcesFound) || 0;
  const inlined = Number(assets.resourcesInlined) || 0;
  const percent = found ? Math.max(0, Math.min(100, Math.round((inlined / found) * 100))) : 100;
  let parsedUrl;
  try { parsedUrl = new URL(result.originalUrl); } catch { parsedUrl = null; }

  document.querySelector('#result-domain').textContent = parsedUrl ? `${parsedUrl.host}${parsedUrl.pathname === '/' ? '' : parsedUrl.pathname}` : result.originalUrl;
  document.querySelector('#result-site-title').textContent = result.title || (parsedUrl?.hostname || 'Packed page');
  document.querySelector('#stat-assets').textContent = `${formatCount(inlined)} / ${formatCount(found)}`;
  document.querySelector('#stat-coverage').textContent = found ? `${formatCount(assets.resourcesFailed || 0)} failed · ${formatCount(assets.resourcesSkipped || 0)} skipped` : 'no external assets found';
  document.querySelector('#stat-size').textContent = formatBytes(result.htmlBytes);
  document.querySelector('#stat-uri-size').textContent = `${formatUriLength(result.dataUriCharacters)} chars`;
  document.querySelector('#coverage-label').textContent = `${percent}% · ${formatCount(inlined)} of ${formatCount(found)}`;
  document.querySelector('#coverage-meter').className = `meter-fill meter-p-${percent}`;
  document.querySelector('#uri-preview-text').textContent = `${result.dataUrl.slice(0, 210)} …`;
  document.querySelector('#uri-preview-note').textContent = `${formatCount(result.dataUriCharacters)} characters · truncated here`;
  document.querySelector('#address-limit-note').hidden = (result.dataUriCharacters || 0) <= 2_000_000;
  document.querySelector('#preview-dialog-title').textContent = result.title || 'Packed page';

  renderWarnings(result);
  renderAssets(result);
  progressSection.hidden = true;
  resultsSection.hidden = false;
  resultsSection.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

async function runScan(event) {
  event.preventDefault();
  let url;
  try {
    url = normalizeUrl(input.value);
  } catch (error) {
    urlEntry.classList.add('has-error');
    showToast(error.message, true);
    input.focus();
    return;
  }

  packedPage = null;
  startProgress();
  try {
    const response = await fetch('/api/convert', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, options: getOptions() }),
      cache: 'no-store',
    });
    const payload = await parseScannerResponse(response);
    setProgressStage(2);
    if (!payload.dataUrl) payload.dataUrl = await makeDataUrl(payload.html);
    renderResult(payload);
    showToast('Your packed page is ready. Copy the URI or save the HTML file.');
  } catch (error) {
    progressSection.hidden = true;
    let message = error.name === 'TypeError'
      ? 'Could not reach the scanner. Check your connection and try again.'
      : error.message || 'The scan could not be completed.';
    if (['FETCH_FAILED', 'DNS_FAILED'].includes(error.code)) {
      const hostname = new URL(url).hostname;
      message = `This scanner could not reach ${hostname}. The hosted preview has restricted internet access; run the app locally on a network that can reach the site.`;
    }
    showToast(message, true);
  } finally {
    stopProgress();
  }
}

async function copyUri() {
  if (!packedPage?.dataUrl) return;
  const button = document.querySelector('#copy-button');
  const label = button.querySelector('span');
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(packedPage.dataUrl);
    } else {
      const temporary = document.createElement('textarea');
      temporary.value = packedPage.dataUrl;
      temporary.setAttribute('readonly', '');
      temporary.className = 'clipboard-fallback';
      document.body.append(temporary);
      temporary.select();
      const ok = document.execCommand('copy');
      temporary.remove();
      if (!ok) throw new Error('Clipboard access was denied.');
    }
    const previous = label.textContent;
    label.textContent = 'Copied';
    window.setTimeout(() => { label.textContent = previous; }, 1500);
    showToast('Copied. Paste the full data: URI into your browser address bar.');
  } catch {
    showToast('Could not copy the full URI. Use “Save URI text file” instead.', true);
  }
}

function openPreview() {
  if (!packedPage?.dataUrl) return;
  previewFrame.src = packedPage.dataUrl;
  if (typeof previewDialog.showModal === 'function') previewDialog.showModal();
  else previewDialog.setAttribute('open', '');
}

function closePreview() {
  if (previewDialog.open) previewDialog.close();
  previewFrame.removeAttribute('src');
}

form.addEventListener('submit', runScan);
input.addEventListener('input', () => urlEntry.classList.remove('has-error'));
document.querySelector('#new-scan-button').addEventListener('click', () => {
  resultsSection.hidden = true;
  progressSection.hidden = true;
  packedPage = null;
  input.focus();
  document.querySelector('#top').scrollIntoView({ behavior: 'smooth', block: 'start' });
});
document.querySelector('#copy-button').addEventListener('click', copyUri);
document.querySelector('#preview-button').addEventListener('click', openPreview);
document.querySelector('#download-html-button').addEventListener('click', () => {
  if (!packedPage?.html) return;
  saveBlob(new Blob([packedPage.html], { type: 'text/html;charset=utf-8' }), `${safeSlug(packedPage.title)}.html`);
  showToast('Saved the packaged HTML file.');
});
document.querySelector('#download-uri-button').addEventListener('click', () => {
  if (!packedPage?.dataUrl) return;
  saveBlob(new Blob([packedPage.dataUrl], { type: 'text/plain;charset=utf-8' }), `${safeSlug(packedPage.title)}-data-uri.txt`);
  showToast('Saved the full data: URI as a text file.');
});
document.querySelector('#preview-close').addEventListener('click', closePreview);
previewDialog.addEventListener('click', (event) => {
  if (event.target === previewDialog) closePreview();
});
previewDialog.addEventListener('close', () => previewFrame.removeAttribute('src'));

document.querySelectorAll('.option-toggle input').forEach((checkbox) => {
  checkbox.addEventListener('change', () => {
    const checked = document.querySelectorAll('.option-toggle input:checked').length;
    document.querySelector('.options-state').innerHTML = `${checked} options <span class="chevron">⌄</span>`;
  });
});
