// A line of live figures for the device showing the page: frame rate, and the processor and
// graphics time each frame takes.

const EVERY = 500; // ms between updates

/** Times the graphics chip. Where the browser has no timer for it, `rough` is true and the time
 *  runs from handing over a frame until it is finished. */
function timeGraphics(gl, done) {
  const timer = gl.getExtension('EXT_disjoint_timer_query_webgl2');
  if (timer) {
    const waiting = [];
    let running = false;
    return {
      rough: false,
      begin() {
        while (waiting.length && gl.getQueryParameter(waiting[0], gl.QUERY_RESULT_AVAILABLE)) {
          const query = waiting.shift();
          if (!gl.getParameter(timer.GPU_DISJOINT_EXT)) done(gl.getQueryParameter(query, gl.QUERY_RESULT) / 1e6);
          gl.deleteQuery(query);
        }
        running = waiting.length < 8;
        if (!running) return;
        const query = gl.createQuery();
        gl.beginQuery(timer.TIME_ELAPSED_EXT, query);
        waiting.push(query);
      },
      end() { if (running) gl.endQuery(timer.TIME_ELAPSED_EXT); },
      /** End without counting this frame. */
      drop() { if (running) { gl.endQuery(timer.TIME_ELAPSED_EXT); gl.deleteQuery(waiting.pop()); } },
    };
  }
  const { port1, port2 } = new MessageChannel();
  let fence = null, from = 0, frames = 0;
  port1.onmessage = () => {
    if (!fence) return;
    const finished = gl.getSyncParameter(fence, gl.SYNC_STATUS) === gl.SIGNALED, took = performance.now() - from;
    if (!finished && took < 250) { port2.postMessage(0); return; }
    gl.deleteSync(fence);
    fence = null;
    done(took);
  };
  return {
    rough: true,
    begin() {},
    drop() {},
    end(drew) {
      if (!drew) { if (!fence) done(0); return; }
      if (fence || ++frames % 6) return; // waiting for it is work too, so only now and then
      fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      gl.flush();
      from = performance.now();
      port2.postMessage(0);
    },
  };
}

/** line: an empty element to write in. Call begin() and end() around everything a frame does. */
export function createStats(renderer, line) {
  renderer.info.autoReset = false; // a frame is many passes, so count them together
  const none = () => ({ frames: 0, time: 0, cpu: 0, gpu: 0, timed: 0 });
  let sums = none();
  let usual = 1000 / 60; // ms between frames lately
  const graphics = timeGraphics(renderer.getContext(), (took) => {
    // Frames overlap on a busy chip, and each then times part of its neighbours too. It can't
    // keep the chip to itself for longer than the time between frames.
    sums.gpu += Math.min(took, usual);
    sums.timed++;
  });
  let before = 0, began = 0, early = 0, updated = 0, gpu = '–';

  function update(now) {
    const { frames, time, cpu, timed } = sums;
    if (timed) gpu = `${graphics.rough ? '~' : ''}${(sums.gpu / timed).toFixed(1)}`;
    line.textContent = `${Math.round(1000 * frames / time)} fps  cpu ${(cpu / frames).toFixed(1)}  gpu ${gpu} ms`;
    sums = none();
    updated = now;
  }

  return {
    begin() {
      began = performance.now();
      renderer.info.reset();
      graphics.begin();
    },
    /** beside: ms of work done for this frame on another core.
     *  waiting: nothing was drawn, as the next picture is not ready. It then counts toward the next frame. */
    end(beside = 0, waiting = false) {
      if (waiting) { graphics.drop(); early += performance.now() - began; return; }
      graphics.end(renderer.info.render.calls > 0);
      const now = performance.now(), gap = began - before, work = now - began + early + beside;
      before = began;
      early = 0;
      if (gap > 1000) return; // the tab was hidden
      usual += (gap - usual) * 0.1;
      sums.frames++;
      sums.time += gap;
      sums.cpu += work;
      if (now - updated > EVERY) update(now);
    },
  };
}
