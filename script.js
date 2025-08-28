// script.js
const fileEl   = document.getElementById('file');
const demoBtn  = document.getElementById('demoBtn');
const spec     = document.getElementById('spec');
const overlay  = document.getElementById('overlay');
const ctx2d    = spec.getContext('2d');
const ov2d     = overlay.getContext('2d');

const playBtn  = document.getElementById('play');
const stopBtn  = document.getElementById('stop');
const gainEl   = document.getElementById('gain');

const rateEl   = document.getElementById('rate');
const rateOut  = document.getElementById('rateOut');
const pitchEl  = document.getElementById('pitch');
const pitchOut = document.getElementById('pitchOut');

const fftEl    = document.getElementById('fft');
const fftOut   = document.getElementById('fftOut');
const colsEl   = document.getElementById('cols');
const colsOut  = document.getElementById('colsOut');
const scaleEl  = document.getElementById('scale');
const rebuild  = document.getElementById('rebuild');
const savePng  = document.getElementById('savePng');

const selStartEl = document.getElementById('selStart');
const selEndEl   = document.getElementById('selEnd');
const selLenEl   = document.getElementById('selLen');
const nowEl      = document.getElementById('now');
const durEl      = document.getElementById('dur');

const worker = new Worker('spectrogram-worker.js', { type: 'module' });

// --- Audio graph ---
const AudioContext_ = window.AudioContext || window.webkitAudioContext;
const AC = new AudioContext_({ latencyHint: 'interactive' });
let source = null;
const gain = AC.createGain(); gain.gain.value = parseFloat(gainEl.value);
gain.connect(AC.destination);

let audioBuffer = null; // decoded stereo for playback
let monoSamples = null; // mono float32 for analysis (original sr)
let sampleRate = 0;
let duration = 0;

// selection (in resampled spectrogram time coordinates)
let sel = { x0:null, x1:null }; // in pixels on spectrogram canvas
let isDragging = false;

// spectrogram metadata
let specMeta = {
  width: 0, height: 0,
  fftSize: 2048, maxCols: 1800, hop: 0,
  // mapping
  rateEff: 1,    // effective rate (rate * semitone factor)
  resampledDuration: 0, // derived from original duration / rateEff
};

// playhead timing
let playState = {
  playing: false,
  startTimeAC: 0,    // AC.currentTime when started
  startOffset: 0,    // in original seconds (loopStart)
  loopStart: 0,      // original seconds
  loopEnd: 0,        // original seconds
};

// --- Helpers ---
function fmt(t){
  if (!isFinite(t)) return '–';
  const ms = Math.max(0, Math.round(t*1000));
  const s = Math.floor(ms/1000);
  const m = Math.floor(s/60);
  const ss = String(s%60).padStart(2,'0');
  const mmm = String(ms%1000).padStart(3,'0');
  return `${String(m).padStart(2,'0')}:${ss}.${mmm}`;
}
function clamp(v,min,max){ return Math.max(min, Math.min(max, v)); }

function effectiveRate(){
  const r = parseFloat(rateEl.value);
  const semis = parseInt(pitchEl.value,10);
  const pitchFactor = Math.pow(2, semis/12);
  return r * pitchFactor;
}

function pxToTimeResampled(px){
  // Canvas width equals specMeta.width columns
  if (specMeta.width===0) return 0;
  const t = (px / specMeta.width) * (duration / specMeta.rateEff);
  return t;
}
function timeResampledToPx(t){
  if (specMeta.width===0) return 0;
  const x = (t / (duration / specMeta.rateEff)) * specMeta.width;
  return x;
}

// selection getters mapped to ORIGINAL time (for playback loop)
function selectionTimesOriginal(){
  if (sel.x0==null || sel.x1==null) return null;
  const x0 = Math.min(sel.x0, sel.x1);
  const x1 = Math.max(sel.x0, sel.x1);
  const t0_r = pxToTimeResampled(x0);
  const t1_r = pxToTimeResampled(x1);
  // map back to original by multiplying by rate
  const r = specMeta.rateEff;
  let t0 = t0_r * r;
  let t1 = t1_r * r;
  t0 = clamp(t0, 0, duration);
  t1 = clamp(t1, 0, duration);
  if (t1 <= t0) return null;
  return { t0, t1 };
}

function drawOverlay(){
  ov2d.clearRect(0,0,overlay.width, overlay.height);
  // selection rect
  if (sel.x0!=null && sel.x1!=null){
    const x = Math.min(sel.x0, sel.x1);
    const w = Math.abs(sel.x1 - sel.x0);
    ov2d.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--sel');
    ov2d.strokeStyle = getComputedStyle(document.documentElement).getPropertyValue('--selBorder');
    ov2d.lineWidth = 2;
    ov2d.fillRect(x, 0, w, overlay.height);
    ov2d.strokeRect(x+0.5, 0.5, w-1, overlay.height-1);
  }

  // playhead
  if (playState.playing && source){
    // current original time pos (wrapped in loop)
    const elapsed = AC.currentTime - playState.startTimeAC;
    const effRate = specMeta.rateEff;
    const loopLen = playState.loopEnd - playState.loopStart;
    let posOrig = playState.startOffset + elapsed * effRate;
    if (loopLen > 0){
      // wrap
      const laps = Math.floor((posOrig - playState.loopStart)/loopLen);
      if (posOrig > playState.loopEnd) posOrig -= laps*loopLen;
    }
    // map to resampled time
    const posRes = posOrig / effRate;
    // to x
    const x = Math.round(timeResampledToPx(posRes)) + 0.5;
    ov2d.strokeStyle = '#56ccf2';
    ov2d.lineWidth = 2;
    ov2d.beginPath();
    ov2d.moveTo(x, 0);
    ov2d.lineTo(x, overlay.height);
    ov2d.stroke();
    nowEl.textContent = fmt(posOrig);
  }
  requestAnimationFrame(drawOverlay);
}

function setButtons(enabled){
  playBtn.disabled = !enabled;
  stopBtn.disabled = !enabled;
  rebuild.disabled = !enabled;
  savePng.disabled = !enabled;
}

// --- Audio load/decode ---
async function decodeFile(file){
  const arr = await file.arrayBuffer();
  const buf = await AC.decodeAudioData(arr.slice(0));
  return buf;
}

function toMono(buffer){
  const ch = buffer.numberOfChannels;
  if (ch === 1) return buffer.getChannelData(0).slice(0);
  const L = buffer.length;
  const out = new Float32Array(L);
  for(let i=0;i<L;i++){
    let s = 0;
    for(let c=0;c<ch;c++) s += buffer.getChannelData(c)[i];
    out[i] = s / ch;
  }
  return out;
}

// --- Spectrogram build (off-main via Worker) ---
let pendingBuild = null; // Abort-last style
let buildTimer = null;

function scheduleBuild(){
  clearTimeout(buildTimer);
  buildTimer = setTimeout(buildSpectrogram, 250);
}

function buildSpectrogram(){
    if (!monoSamples) return;
  
    const fftSize = parseInt(fftEl.value, 10);
    const maxCols = parseInt(colsEl.value, 10);
    const rEff = effectiveRate();
  
    specMeta.rateEff = rEff;
    specMeta.fftSize = fftSize;
    specMeta.maxCols = maxCols;
  
    // ✅ Clone the samples; transfer the clone (keeps monoSamples intact)
    const samplesForWorker = monoSamples.slice(); // copies Float32Array
  
    worker.postMessage({ samples: monoSamples.slice(), fftSize, maxCols, rate: rEff });
// (no second argument)
  
    setButtons(false);
    rebuild.textContent = 'Building…';
  }

worker.onmessage = (e)=>{
  if (e.data?.error){
    rebuild.textContent = '🔁 Rebuild Spectrogram';
    setButtons(true);
    alert(e.data.error);
    return;
  }
  const { width, height, imageData, minDb, maxDb, hop, fftSize } = e.data;
  spec.width = width; spec.height = height;
  overlay.width = width; overlay.height = height;

  // putImageData maps 1:1 pixels
  const img = new ImageData(new Uint8ClampedArray(imageData), width, height);
  ctx2d.putImageData(img, 0, 0);

  specMeta.width = width;
  specMeta.height = height;
  specMeta.hop = hop;
  specMeta.fftSize = fftSize;

  // Reset selection & playhead overlays
  sel.x0 = sel.x1 = null;
  drawOverlayOnce();

  durEl.textContent = fmt(duration);
  rebuild.textContent = '🔁 Rebuild Spectrogram';
  setButtons(true);
};

function drawOverlayOnce(){
  ov2d.clearRect(0,0,overlay.width, overlay.height);
}

// --- Selection interactions ---
function setupSelection(){
  // Pointer events over spec canvas
  let dragging = false;

  spec.addEventListener('pointerdown', (ev)=>{
    spec.setPointerCapture(ev.pointerId);
    dragging = true;
    const rect = spec.getBoundingClientRect();
    const x = Math.round((ev.clientX - rect.left) * (spec.width/rect.width));
    sel.x0 = sel.x1 = clamp(x, 0, spec.width);
    updateSelectionLabels();
    drawOverlay();
  });

  spec.addEventListener('pointermove', (ev)=>{
    if (!dragging) return;
    const rect = spec.getBoundingClientRect();
    const x = Math.round((ev.clientX - rect.left) * (spec.width/rect.width));
    sel.x1 = clamp(x, 0, spec.width);
    updateSelectionLabels();
  });

  window.addEventListener('pointerup', (ev)=>{
    if (!dragging) return;
    dragging = false;
    updateSelectionLabels();
  });

  spec.addEventListener('dblclick', ()=>{
    sel.x0 = sel.x1 = null;
    updateSelectionLabels();
  });
}

function updateSelectionLabels(){
  const times = selectionTimesOriginal();
  if (!times){
    selStartEl.textContent = '–';
    selEndEl.textContent   = '–';
    selLenEl.textContent   = '–';
    return;
  }
  const len = times.t1 - times.t0;
  selStartEl.textContent = fmt(times.t0);
  selEndEl.textContent   = fmt(times.t1);
  selLenEl.textContent   = fmt(len);
}

// --- Playback ---
function stopPlayback(){
  if (source){
    try { source.stop(); } catch(e){}
    source.disconnect();
    source = null;
  }
  playState.playing = false;
  playBtn.textContent = '▶ Play Loop';
}

function startPlayback(){
  if (!audioBuffer) return;
  const times = selectionTimesOriginal();
  let loopStart = 0, loopEnd = duration;
  if (times){
    loopStart = times.t0;
    loopEnd   = times.t1;
  }
  if (loopEnd <= loopStart + 0.005) return;

  stopPlayback(); // clear any previous

  source = AC.createBufferSource();
  source.buffer = audioBuffer;
  source.loop = true;
  source.loopStart = loopStart;
  source.loopEnd   = loopEnd;
  source.playbackRate.value = specMeta.rateEff;
  source.connect(gain);

  playState.loopStart = loopStart;
  playState.loopEnd   = loopEnd;
  playState.startOffset = loopStart;
  playState.startTimeAC = AC.currentTime;
  source.start(0, loopStart);

  playState.playing = true;
  playBtn.textContent = '⏸ Restart';
}

// --- UI bindings ---
gainEl.addEventListener('input', ()=> gain.gain.value = parseFloat(gainEl.value));

function updateRatePitchLabels(){
  rateOut.textContent = `${parseFloat(rateEl.value).toFixed(2)}×`;
  const st = parseInt(pitchEl.value,10);
  pitchOut.textContent = `${st} st`;
}
rateEl.addEventListener('input', ()=>{
  updateRatePitchLabels();
  scheduleBuild();
  if (source) source.playbackRate.value = specMeta.rateEff = effectiveRate();
});
pitchEl.addEventListener('input', ()=>{
  updateRatePitchLabels();
  scheduleBuild();
  if (source) source.playbackRate.value = specMeta.rateEff = effectiveRate();
});

fftEl.addEventListener('input', ()=>{
  fftOut.textContent = fftEl.value;
  scheduleBuild();
});
colsEl.addEventListener('input', ()=>{
  colsOut.textContent = colsEl.value;
  scheduleBuild();
});
scaleEl.addEventListener('change', ()=>{
  // (Visual log scale could be added; for now we rebuild linear.)
  scheduleBuild();
});

rebuild.addEventListener('click', ()=> buildSpectrogram());
savePng.addEventListener('click', ()=>{
  const a = document.createElement('a');
  a.download = 'spectrogram.png';
  a.href = spec.toDataURL('image/png');
  a.click();
});

playBtn.addEventListener('click', async ()=>{
  if (AC.state === 'suspended') await AC.resume();
  startPlayback();
});
stopBtn.addEventListener('click', ()=> stopPlayback());

// keyboard shortcuts
window.addEventListener('keydown', (e)=>{
  if (e.code === 'Space'){
    e.preventDefault();
    if (playState.playing) stopPlayback(); else startPlayback();
  }
});

// --- File / Demo loading ---
fileEl.addEventListener('change', async ()=>{
  const f = fileEl.files?.[0];
  if (!f) return;
  await loadAudioFile(f);
});

demoBtn.addEventListener('click', async ()=>{
  // Generate a short stereo demo: descending chirp + click
  const sr = 48000, sec = 4;
  const buf = AC.createBuffer(2, sr*sec, sr);
  for(let ch=0; ch<2; ch++){
    const d = buf.getChannelData(ch);
    for(let n=0;n<d.length;n++){
      const t = n/sr;
      const f0 = 2000, f1 = 100;
      const f = f0 * Math.pow(f1/f0, t/sec); // exponential chirp
      d[n] = 0.3*Math.sin(2*Math.PI*f*t) * (0.5+0.5*Math.cos(Math.PI*(t/sec)));
    }
    // little click at 2s
    buf.getChannelData(ch)[Math.floor(sr*2)] += 0.9;
  }
  onDecoded(buf);
});

async function loadAudioFile(file){
  try{
    const buf = await decodeFile(file);
    onDecoded(buf);
  }catch(err){
    console.error(err);
    alert('Could not decode that audio file.');
  }
}

function onDecoded(buf){
  audioBuffer = buf;
  sampleRate = buf.sampleRate;
  duration = buf.duration;
  durEl.textContent = fmt(duration);

  monoSamples = toMono(buf); // Float32Array
  updateRatePitchLabels();
  fftOut.textContent = fftEl.value;
  colsOut.textContent = colsEl.value;
  setButtons(true);
  playBtn.disabled = false;
  rebuild.disabled = false;
  savePng.disabled = false;
  scheduleBuild();
}

// Start overlay animation loop
requestAnimationFrame(drawOverlay);

// Initialize
setupSelection();
setButtons(false);
