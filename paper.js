(function (root) {
  "use strict";

  const TICK_MS = 250;
  const FRAME_EVERY_MS = 500;
  const FPS = 2;
  const PREROLL_FRAMES = 2;
  const STABLE_MS = 1500;
  const MAX_SEGMENT_MS = 20000;
  const MAX_FRAME_WIDTH = 1280;
  // Ink is compared on a 320 px wide copy so a few small handwritten letters
  // in a wide camera view still count. Movement uses 4x4 block averages of it.
  const DETAIL_WIDTH = 320;
  const BLOCK = 4;
  const PIXEL_DELTA = 30;
  const MOVE_FRACTION = 0.004;
  const INK_DELTA = 24;
  const INK_MIN_POINTS = 12;

  function difference(a, b) {
    if (!a || !b || a.length !== b.length) return 1;
    let count = 0;
    for (let i = 0; i < a.length; i++) if (Math.abs(a[i] - b[i]) > PIXEL_DELTA) count++;
    return count / a.length;
  }

  function blocks(gray, width, height) {
    if (width < BLOCK || height < BLOCK) return gray;
    const columns = Math.floor(width / BLOCK);
    const rows = Math.floor(height / BLOCK);
    const out = new Uint8Array(columns * rows);
    for (let by = 0; by < rows; by++) {
      for (let bx = 0; bx < columns; bx++) {
        let sum = 0;
        for (let y = 0; y < BLOCK; y++) {
          const start = (by * BLOCK + y) * width + bx * BLOCK;
          for (let x = 0; x < BLOCK; x++) sum += gray[start + x];
        }
        out[by * columns + bx] = sum / (BLOCK * BLOCK);
      }
    }
    return out;
  }

  // Counts changed points that touch another changed point, after removing an
  // overall brightness shift, so camera noise and exposure changes are ignored.
  function inkPoints(before, after) {
    if (!before || !after || before.width !== after.width || before.height !== after.height) return Infinity;
    const a = before.gray;
    const b = after.gray;
    const width = after.width;
    const height = after.height;
    let sum = 0;
    for (let i = 0; i < a.length; i++) sum += b[i] - a[i];
    const shift = sum / a.length;
    const changed = new Uint8Array(a.length);
    for (let i = 0; i < a.length; i++) if (Math.abs(b[i] - a[i] - shift) > INK_DELTA) changed[i] = 1;
    let points = 0;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        if (!changed[y * width + x]) continue;
        let touching = false;
        for (let dy = -1; dy <= 1 && !touching; dy++) {
          const yy = y + dy;
          if (yy < 0 || yy >= height) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const xx = x + dx;
            if ((dx || dy) && xx >= 0 && xx < width && changed[yy * width + xx]) { touching = true; break; }
          }
        }
        if (touching) points++;
      }
    }
    return points;
  }

  // Watches the camera frame. Frames outside a changed segment are
  // overwritten within about one second and never leave memory.
  // With rotate set (front camera facing the writer), every frame is turned
  // 180 degrees before it is compared, kept or sent, so the writing is upright.
  function createCapture(options) {
    const source = options.source;
    const getCrop = options.getCrop;
    const store = options.store;
    const rotate = Boolean(options.rotate);
    const onSegment = options.onSegment || function () {};
    const onActivity = options.onActivity || function () {};
    const onFrame = options.onFrame || function () {};
    const now = options.now || (() => performance.now());
    const work = document.createElement("canvas");
    const detail = document.createElement("canvas");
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
      const workContext = work.getContext("2d");
      if (rotate) workContext.setTransform(-1, 0, 0, -1, work.width, work.height);
      workContext.drawImage(source, crop.x, crop.y, crop.width, crop.height, 0, 0, work.width, work.height);
      workContext.setTransform(1, 0, 0, 1, 0, 0);
      detail.width = Math.min(DETAIL_WIDTH, work.width);
      detail.height = Math.max(1, Math.round(detail.width * work.height / work.width));
      const context = detail.getContext("2d", { willReadFrequently: true });
      context.imageSmoothingEnabled = true;
      context.imageSmoothingQuality = "high";
      context.drawImage(work, 0, 0, detail.width, detail.height);
      const data = context.getImageData(0, 0, detail.width, detail.height).data;
      const gray = new Uint8Array(data.length / 4);
      for (let i = 0; i < gray.length; i++) gray[i] = (data[4 * i] * 299 + data[4 * i + 1] * 587 + data[4 * i + 2] * 114) / 1000;
      return { gray, width: detail.width, height: detail.height, coarse: blocks(gray, detail.width, detail.height) };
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

    // The comparison point moves only when a segment is kept, so a word
    // written in several short bouts still adds up to a kept change.
    function close(frame, time, continuing) {
      const frames = segmentFrames;
      segmentFrames = [];
      const changed = inkPoints(stable, frame) >= INK_MIN_POINTS;
      if (continuing) {
        segmentStart = time;
      } else {
        active = false;
        if (changed) stable = frame;
      }
      if (!changed && !continuing) return;
      const segment = save(frames, "segment");
      if (segment) onSegment(segment);
    }

    function tick() {
      const time = now();
      const frame = grab();
      ticks++;
      const moving = previous ? difference(frame.coarse, previous.coarse) > MOVE_FRACTION : false;
      previous = frame;
      if (!stable) stable = frame;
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
        if (quiet || tooLong) close(frame, time, !quiet && tooLong);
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
      get rotated() { return rotate; },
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
