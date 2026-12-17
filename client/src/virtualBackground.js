/**
 * Virtual Background Processor for FriendWatch Webcams
 * Uses MediaPipe ImageSegmenter (selfie_segmenter_landscape) lazily on demand
 * so there is zero CPU/network overhead when virtual background is OFF.
 */

const MEDIAPIPE_WASM_URL = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.4.0/wasm';
const SELFIE_MODEL_LANDSCAPE_URL =
  'https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_segmenter_landscape/float16/latest/selfie_segmenter_landscape.tflite';
const SELFIE_MODEL_DEFAULT_URL =
  'https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_segmenter/float16/latest/selfie_segmenter.tflite';

export const VIRTUAL_BG_PRESETS = [
  {
    id: 'off',
    label: 'Off (Original)',
    desc: 'Your real camera background',
    swatch: null
  },
  {
    id: 'plain',
    label: 'Plain Studio',
    desc: 'Clean neutral gray backdrop',
    colors: ['#eef1f6', '#d8dfe9'],
    swatch: '#e2e8f0'
  },
  {
    id: 'white',
    label: 'Soft White',
    desc: 'Bright clean white wall',
    colors: ['#ffffff', '#f1f5f9'],
    swatch: '#ffffff'
  },
  {
    id: 'warm',
    label: 'Light Warm',
    desc: 'Soft warm cream lighting',
    colors: ['#fffaf0', '#f5e6d3'],
    swatch: '#faebd7'
  },
  {
    id: 'warmSand',
    label: 'Warm Sand',
    desc: 'Cozy light peach-beige',
    colors: ['#fdf1e6', '#edd3b8'],
    swatch: '#f3d8bc'
  },
  {
    id: 'blur',
    label: 'Soft Blur',
    desc: 'Gently blur your room',
    swatch: 'blur'
  }
];

let cachedSegmenterPromise = null;
let cachedSegmenterMeta = { personIndex: 1, invertSingleMask: false };

async function getOrCreateSegmenter() {
  if (cachedSegmenterPromise) {
    return cachedSegmenterPromise;
  }

  cachedSegmenterPromise = (async () => {
    const { FilesetResolver, ImageSegmenter } = await import('@mediapipe/tasks-vision');
    const vision = await FilesetResolver.forVisionTasks(MEDIAPIPE_WASM_URL);

    const createWithModel = async (modelAssetPath, delegate) => {
      return ImageSegmenter.createFromOptions(vision, {
        baseOptions: { modelAssetPath, delegate },
        runningMode: 'VIDEO',
        outputCategoryMask: false,
        outputConfidenceMasks: true
      });
    };

    let segmenter;
    try {
      segmenter = await createWithModel(SELFIE_MODEL_LANDSCAPE_URL, 'GPU');
    } catch {
      try {
        segmenter = await createWithModel(SELFIE_MODEL_LANDSCAPE_URL, 'CPU');
      } catch {
        segmenter = await createWithModel(SELFIE_MODEL_DEFAULT_URL, 'CPU');
      }
    }

    const labels = typeof segmenter.getLabels === 'function' ? segmenter.getLabels() : [];
    const personIdx = labels.findIndex(l => /person|selfie|foreground/i.test(l));
    const bgIdx = labels.findIndex(l => /background/i.test(l));
    cachedSegmenterMeta = {
      personIndex: personIdx >= 0 ? personIdx : (bgIdx === 0 ? 1 : 0),
      invertSingleMask: labels.length === 1 && bgIdx === 0
    };

    return segmenter;
  })().catch(err => {
    cachedSegmenterPromise = null;
    throw err;
  });

  return cachedSegmenterPromise;
}

export class VirtualBackgroundProcessor {
  constructor() {
    this.mode = 'off';
    this.active = false;
    this.paused = false;
    this.lastTimestamp = 0;
    this.rafId = null;
    this.timerId = null;
    this.outputTrack = null;

    this.sourceVideo = document.createElement('video');
    this.sourceVideo.muted = true;
    this.sourceVideo.playsInline = true;
    this.sourceVideo.autoplay = true;

    this.outputCanvas = document.createElement('canvas');
    this.outputCtx = this.outputCanvas.getContext('2d');

    this.maskCanvas = document.createElement('canvas');
    this.maskCtx = this.maskCanvas.getContext('2d');
    this.maskImageData = null;

    this.segmenter = null;
  }

  isRunning() {
    return this.active && !!this.outputTrack && this.outputTrack.readyState === 'live';
  }

  setMode(mode) {
    this.mode = mode;
  }

  setPaused(paused) {
    this.paused = !!paused;
  }

  async updateSourceTrack(rawVideoTrack) {
    if (!rawVideoTrack) return;
    this.sourceVideo.srcObject = new MediaStream([rawVideoTrack]);
    await this._waitForVideoReady();
    this._syncCanvasDimensions();
  }

  async start(rawVideoTrack, mode) {
    this.mode = mode;
    if (!rawVideoTrack) {
      throw new Error('No camera video track available.');
    }

    this.segmenter = await getOrCreateSegmenter();
    this.sourceVideo.srcObject = new MediaStream([rawVideoTrack]);
    await this._waitForVideoReady();
    this._syncCanvasDimensions();

    this.active = true;
    this.paused = false;

    // Render initial segmented frame immediately so peers never receive a blank initial frame
    this._renderFrame();

    const stream = this.outputCanvas.captureStream(30);
    const [track] = stream.getVideoTracks();
    this.outputTrack = track;

    this._scheduleLoop();
    return track;
  }

  stop() {
    this.active = false;
    this.paused = false;
    this.mode = 'off';

    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.timerId !== null) {
      clearTimeout(this.timerId);
      this.timerId = null;
    }

    if (this.outputTrack) {
      try { this.outputTrack.stop(); } catch (_) {}
      this.outputTrack = null;
    }

    this.sourceVideo.srcObject = null;
  }

  async _waitForVideoReady() {
    if (this.sourceVideo.readyState >= 2 && this.sourceVideo.videoWidth > 0) {
      await this.sourceVideo.play().catch(() => {});
      return;
    }
    await new Promise((resolve) => {
      const done = () => {
        this.sourceVideo.removeEventListener('loadeddata', done);
        this.sourceVideo.removeEventListener('canplay', done);
        resolve();
      };
      this.sourceVideo.addEventListener('loadeddata', done);
      this.sourceVideo.addEventListener('canplay', done);
      this.sourceVideo.play().catch(() => {});
      setTimeout(done, 1500);
    });
  }

  _syncCanvasDimensions() {
    const w = this.sourceVideo.videoWidth || 640;
    const h = this.sourceVideo.videoHeight || 480;
    if (this.outputCanvas.width !== w || this.outputCanvas.height !== h) {
      this.outputCanvas.width = w;
      this.outputCanvas.height = h;
    }
  }

  _scheduleLoop() {
    if (!this.active) return;

    const tick = () => {
      this.rafId = null;
      this.timerId = null;
      if (!this.active) return;

      if (!this.paused) {
        this._renderFrame();
      }
      this._scheduleLoop();
    };

    // Keep webcam frames flowing at ~24fps even when user switches tabs to watch/share a video
    if (document.hidden) {
      this.timerId = setTimeout(tick, 42);
    } else {
      this.rafId = requestAnimationFrame(tick);
    }
  }

  _renderFrame() {
    if (!this.segmenter || this.sourceVideo.readyState < 2 || this.sourceVideo.videoWidth === 0) {
      return;
    }
    this._syncCanvasDimensions();

    // MediaPipe VIDEO mode strictly requires monotonically increasing timestamps
    let now = Math.round(performance.now());
    if (now <= this.lastTimestamp) {
      now = this.lastTimestamp + 1;
    }
    this.lastTimestamp = now;

    try {
      this.segmenter.segmentForVideo(this.sourceVideo, now, (result) => {
        const masks = result?.confidenceMasks;
        if (!masks || masks.length === 0) return;

        const { personIndex, invertSingleMask } = cachedSegmenterMeta;
        const mask = masks.length >= 2 ? (masks[personIndex] || masks[1]) : masks[0];
        const mw = mask.width;
        const mh = mask.height;
        const floatMask = mask.getAsFloat32Array();
        const invert = masks.length === 1 && invertSingleMask;

        if (this.maskCanvas.width !== mw || this.maskCanvas.height !== mh || !this.maskImageData) {
          this.maskCanvas.width = mw;
          this.maskCanvas.height = mh;
          this.maskImageData = this.maskCtx.createImageData(mw, mh);
        }

        const data = this.maskImageData.data;
        for (let i = 0; i < floatMask.length; i++) {
          const p = invert ? 1 - floatMask[i] : floatMask[i];
          // Soft ramp suppresses background bleed while preserving smooth hair/shoulder edges
          const alpha = p <= 0.18 ? 0 : p >= 0.72 ? 255 : ((p - 0.18) / 0.54) * 255;
          const offset = i * 4;
          data[offset] = 255;
          data[offset + 1] = 255;
          data[offset + 2] = 255;
          data[offset + 3] = alpha;
        }
        this.maskCtx.putImageData(this.maskImageData, 0, 0);

        const w = this.outputCanvas.width;
        const h = this.outputCanvas.height;
        const ctx = this.outputCtx;

        ctx.save();
        ctx.clearRect(0, 0, w, h);

        // 1. Paint feathered alpha silhouette mask
        ctx.filter = 'blur(2px)';
        ctx.drawImage(this.maskCanvas, 0, 0, w, h);

        // 2. Cut out the foreground person cleanly
        ctx.filter = 'none';
        ctx.globalCompositeOperation = 'source-in';
        ctx.drawImage(this.sourceVideo, 0, 0, w, h);

        // 3. Draw selected plain/white/warm/blur backdrop behind the person
        ctx.globalCompositeOperation = 'destination-over';
        this._drawBackground(ctx, w, h);
        ctx.restore();
      });
    } catch (err) {
      console.warn('Virtual background frame notice:', err);
    }
  }

  _drawBackground(ctx, w, h) {
    if (this.mode === 'blur') {
      ctx.filter = 'blur(16px)';
      // Scale slightly so blurred edges don't darken near frame borders
      ctx.drawImage(this.sourceVideo, -12, -12, w + 24, h + 24);
      ctx.filter = 'none';
      return;
    }

    const preset = VIRTUAL_BG_PRESETS.find(p => p.id === this.mode);
    if (preset?.colors) {
      const grad = ctx.createLinearGradient(0, 0, 0, h);
      grad.addColorStop(0, preset.colors[0]);
      grad.addColorStop(1, preset.colors[1]);
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, w, h);
      return;
    }

    ctx.fillStyle = '#f1f5f9';
    ctx.fillRect(0, 0, w, h);
  }
}
