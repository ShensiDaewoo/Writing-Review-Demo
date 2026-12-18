(function (root) {
  "use strict";

  const TICK_MS = 250;
  const FRAME_EVERY_MS = 500;
  const FPS = 2;
  const PREROLL_FRAMES = 2;
  const STABLE_MS = 1500;
  const MAX_SEGMENT_MS = 20000;
  const ANALYSIS_WIDTH = 80;
  const MAX_FRAME_WIDTH = 1280;
  const PIXEL_DELTA = 30;
  const MOVE_FRACTION = 0.004;
  const INK_FRACTION = 0.0015;

  function difference(a, b) {
    if (!a || !b || a.length !== b.length) return 1;
    let count = 0;
    for (let i = 0; i < a.length; i++) if (Math.abs(a[i] - b[i]) > PIXEL_DELTA) count++;
    return count / a.length;
  }

  // Watches the camera frame. Frames outside a changed segment are
  // overwritten within about one second and never leave memory.
  function createCapture(options) {
    const source = options.source;
    const getCrop = options.getCrop;
    const store = options.store;
    const onSegment = options.onSegment || function () {};
    const onActivity = options.onActivity || function () {};
    const onFrame = options.onFrame || function () {};
    const now = options.now || (() => performance.now());
    const work = document.createElement("canvas");
    const small = document.createElement("canvas");
    let timer = null;
    let previous = null;
    let stable = null;
    let active = false;
    let segmentFrames = [];
    let segmentStart = 0;
    let lastMove = 0;
    let lastFrameAt = -Infinity;
    let preroll = [];
    let ticks = 0;

    function grab() {
      const crop = getCrop();
      const scale = Math.min(1, MAX_FRAME_WIDTH / crop.width);
      work.width = Math.max(1, Math.round(crop.width * scale));
      work.height = Math.max(1, Math.round(crop.height * scale));
      work.getContext("2d").drawImage(source, crop.x, crop.y, crop.width, crop.height, 0, 0, work.width, work.height);
      small.width = ANALYSIS_WIDTH;
      small.height = Math.max(1, Math.round(ANALYSIS_WIDTH * work.height / work.width));
      const context = small.getContext("2d", { willReadFrequently: true });
      context.drawImage(work, 0, 0, small.width, small.height);
      const data = context.getImageData(0, 0, small.width, small.height).data;
      const gray = new Uint8Array(data.length / 4);
      for (let i = 0; i < gray.length; i++) gray[i] = (data[4 * i] * 299 + data[4 * i + 1] * 587 + data[4 * i + 2] * 114) / 1000;
      return gray;
    }

    function snapshot(time) {
      return { abs: time, url: work.toDataURL("image/jpeg", 0.8) };
    }

    function save(frames, prefix) {
      if (!frames.length) return null;
      const first = frames[0].abs;
      const segment = store.add({
        prefix,
        frames: frames.map(frame => ({ t: (frame.abs - first) / 1000, url: frame.url })),
        width: work.width,
        height: work.height,
        fps: FPS
      });
      return segment;
    }

    function close(gray, time, continuing) {
      const frames = segmentFrames;
      segmentFrames = [];
      const changed = difference(gray, stable) > INK_FRACTION;
      if (continuing) {
        segmentStart = time;
      } else {
        active = false;
        stable = gray;
      }
      if (!changed && !continuing) return;
      const segment = save(frames, "segment");
      if (segment) onSegment(segment);
    }

    function tick() {
      const time = now();
      const gray = grab();
      ticks++;
      const moving = previous ? difference(gray, previous) > MOVE_FRACTION : false;
      previous = gray;
      if (!stable) stable = gray;
      if (moving) {
        lastMove = time;
        onActivity();
      }
      const takeFrame = time - lastFrameAt >= FRAME_EVERY_MS - 5;
      if (!active) {
        if (takeFrame) {
          preroll.push(snapshot(time));
          if (preroll.length > PREROLL_FRAMES) preroll.shift();
          lastFrameAt = time;
        }
        if (moving) {
          active = true;
          segmentFrames = preroll;
          preroll = [];
          segmentStart = segmentFrames.length ? segmentFrames[0].abs : time;
        }
      } else {
        if (takeFrame) {
          segmentFrames.push(snapshot(time));
          lastFrameAt = time;
        }
        const quiet = time - lastMove >= STABLE_MS;
        const tooLong = time - segmentStart >= MAX_SEGMENT_MS;
        if (quiet || tooLong) close(gray, time, !quiet && tooLong);
      }
      onFrame(work);
    }

    function reset() {
      previous = null;
      stable = null;
      active = false;
      segmentFrames = [];
      preroll = [];
      lastFrameAt = -Infinity;
    }

    return {
      start() {
        if (timer) return;
        reset();
        timer = setInterval(() => {
          try { tick(); } catch (error) { /* a dropped camera frame must not stop capture */ }
        }, TICK_MS);
      },
      stop() {
        if (timer) clearInterval(timer);
        timer = null;
        reset();
      },
      finalSegment() {
        grab();
        return save([snapshot(now())], "final");
      },
      get running() { return Boolean(timer); },
      get ticks() { return ticks; }
    };
  }

  // Draws a stored frame with the crop and size the model asked for.
  function renderFrame(frame, crop, size) {
    if (!crop && !size) return Promise.resolve(frame.url);
    return new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => {
        const area = crop || { x: 0, y: 0, width: image.naturalWidth, height: image.naturalHeight };
        const target = size || { width: area.width, height: area.height };
        const canvas = document.createElement("canvas");
        canvas.width = Math.round(target.width);
        canvas.height = Math.round(target.height);
        canvas.getContext("2d").drawImage(image, area.x, area.y, area.width, area.height, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL("image/jpeg", 0.85));
      };
      image.onerror = () => reject(new Error("프레임을 불러오지 못했어요."));
      image.src = frame.url;
    });
  }

  root.PaperCapture = { createCapture, renderFrame, TICK_MS, FPS };
})(window);
