// spectrogram-worker.js
// STFT in a Web Worker: resample -> window -> radix-2 FFT -> magnitude dB -> colorize

// ---- Small utilities ----
function hann(N){
    const w = new Float32Array(N);
    for(let n=0;n<N;n++) w[n] = 0.5*(1 - Math.cos(2*Math.PI*n/(N-1)));
    return w;
  }
  
  // Radix-2 iterative FFT (in-place) for real+imag arrays of length N (power of 2).
  function fft(re, im){
    const N = re.length;
    // bit-reversal
    let j = 0;
    for(let i=1;i<N;i++){
      let bit = N >> 1;
      for(; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if(i < j){
        [re[i], re[j]] = [re[j], re[i]];
        [im[i], im[j]] = [im[j], im[i]];
      }
    }
    // butterflies
    for(let len=2; len<=N; len<<=1){
      const ang = -2*Math.PI/len;
      const wlen_re = Math.cos(ang);
      const wlen_im = Math.sin(ang);
      for(let i=0;i<N;i+=len){
        let w_re=1, w_im=0;
        for(let j=0;j<(len>>1);j++){
          const u_re = re[i+j], u_im = im[i+j];
          const v_re = re[i+j+(len>>1)]*w_re - im[i+j+(len>>1)]*w_im;
          const v_im = re[i+j+(len>>1)]*w_im + im[i+j+(len>>1)]*w_re;
          re[i+j] = u_re + v_re;
          im[i+j] = u_im + v_im;
          re[i+j+(len>>1)] = u_re - v_re;
          im[i+j+(len>>1)] = u_im - v_im;
          const nw_re = w_re*wlen_re - w_im*wlen_im;
          const nw_im = w_re*wlen_im + w_im*wlen_re;
          w_re = nw_re; w_im = nw_im;
        }
      }
    }
  }
  
  // Simple linear resampler by rate factor r > 0 (mono)
  function resampleLinear(src, r){
    if (r <= 0) return src.slice();
    const L = Math.max(1, Math.floor(src.length / r));
    const out = new Float32Array(L);
    for(let i=0;i<L;i++){
      const x = i * r;
      const i0 = Math.floor(x);
      const t = x - i0;
      const a = src[i0] ?? 0;
      const b = src[i0+1] ?? 0;
      out[i] = a + (b - a)*t;
    }
    return out;
  }
  
  // Turbo colormap (approx) for nicer visuals
  function turboRGB(t){
    // clamp
    t = Math.max(0, Math.min(1, t));
    // polynomial approximation (Google Turbo)
    const r = 0.13572138 + 4.61539260*t - 42.66032258*t*t + 132.13108234*t**3 - 152.94239396*t**4 + 59.28637943*t**5;
    const g = 0.09140261 + 2.19418839*t + 4.84296658*t*t - 14.18503333*t**3 + 14.61712456*t**4 - 5.72437652*t**5;
    const b = 0.10667330 + 12.64194608*t - 60.58204836*t*t + 110.36276771*t**3 - 89.97338240*t**4 + 27.86710320*t**5;
    return [
      Math.max(0, Math.min(255, Math.round(255*r))),
      Math.max(0, Math.min(255, Math.round(255*g))),
      Math.max(0, Math.min(255, Math.round(255*b))),
    ];
  }
  
  self.onmessage = (e)=>{
    const { samples, fftSize, maxCols, rate } = e.data; // samples (Float32Array mono)
    // Apply resampling to represent pitch/rate transforms
    const resampled = (rate && rate!==1) ? resampleLinear(samples, rate) : samples;
  
    const hop = Math.max(fftSize>>2, 128);
    let frameCount = Math.max(0, Math.floor((resampled.length - fftSize)/hop) + 1);
  
    // If too many frames, increase hop to cap columns
    if (frameCount > maxCols){
      const scale = frameCount / maxCols;
      const newHop = Math.floor(hop * scale);
      frameCount = Math.max(0, Math.floor((resampled.length - fftSize)/newHop) + 1);
      // guard
      if (frameCount === 0){
        self.postMessage({ error: "Too few frames after hop scaling." });
        return;
      }
      // override hop
      var HOP_OVR = newHop;
    }
  
    const HOP = (typeof HOP_OVR === 'number') ? HOP_OVR : hop;
    const win = hann(fftSize);
  
    const bins = (fftSize>>1);
    const width = frameCount;
    const height = bins;
  
    const magDB = new Float32Array(width*height);
    let globalMax = -Infinity;
    let globalMin = Infinity;
  
    const re = new Float32Array(fftSize);
    const im = new Float32Array(fftSize);
  
    let ptr = 0;
    for(let f=0; f<frameCount; f++){
      // slice window
      for(let n=0; n<fftSize; n++){
        const s = resampled[ptr + n] || 0;
        re[n] = s * win[n];
        im[n] = 0;
      }
      fft(re, im);
      // magnitude (only 0..N/2)
      for(let k=0;k<bins;k++){
        const rr = re[k], ii = im[k];
        const mag = Math.hypot(rr, ii) / (fftSize*0.5);
        const db = 20*Math.log10(mag + 1e-12);
        const idx = (height-1-k)*width + f; // freq up = y decreases
        magDB[idx] = db;
        if (db > globalMax) globalMax = db;
        if (db < globalMin) globalMin = db;
      }
      ptr += HOP;
    }
  
    // Normalize to [0..1], typical audio sits around [-80, 0] dB
    const maxDb = Math.max(globalMax, -10);
    const minDb = Math.min(globalMin, -100);
    const range = (maxDb - minDb) || 1;
  
    const img = new Uint8ClampedArray(width * height * 4);
    for(let i=0;i<magDB.length;i++){
      const t = (magDB[i] - minDb)/range; // 0..1
      const [r,g,b] = turboRGB(t);
      const o = i*4;
      img[o+0]=r; img[o+1]=g; img[o+2]=b; img[o+3]=255;
    }
  
    const durationResampled = resampled.length / 48000; // This value is symbolic; UI will map via original sr/rate
    self.postMessage({
      width, height, imageData: img, minDb, maxDb, hop: HOP, fftSize
    }, [img.buffer]);
  };