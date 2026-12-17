const byId = id => document.getElementById(id);
const input = byId('input');
const test = byId('check');
const statusText = byId('status');
const canvas = document.querySelector('canvas');
const pen = canvas.getContext('2d');
let stream, context, frame;

function stop() {
  cancelAnimationFrame(frame);
  stream?.getTracks().forEach(track => track.stop());
  stream = null;
  void context?.close();
  context = null;
  test.textContent = 'Test microphone';
  statusText.textContent = 'Microphone off';
  byId('level').value = '— dBFS';
  pen.clearRect(0, 0, canvas.width, canvas.height);
}

async function check() {
  stop();
  test.disabled = input.disabled = byId('open').disabled = true;
  byId('error').textContent = '';
  try {
    context = new AudioContext();
    await context.resume();
    stream = await navigator.mediaDevices.getUserMedia({ audio: input.value ? { deviceId: { exact: input.value } } : true });
    const [track] = stream.getAudioTracks();
    track.onended = stop;
    const devices = await navigator.mediaDevices.enumerateDevices();
    input.replaceChildren(new Option('System default', ''));
    for (const device of devices.filter(d => d.kind === 'audioinput')) {
      input.add(new Option(device.label || 'Microphone', device.deviceId));
    }
    input.value = track.getSettings().deviceId || '';
    statusText.textContent = 'Listening locally';
    test.textContent = 'Stop test';
    const meter = context.createAnalyser();
    context.createMediaStreamSource(stream).connect(meter);
    const samples = new Float32Array(meter.fftSize);
    const history = [];
    function draw(now) {
      meter.getFloatTimeDomainData(samples);
      let peak = 0;
      for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
      history.push({ now, peak });
      while (history[0].now < now - 5000) history.shift();
      const { width, height } = canvas;
      pen.clearRect(0, 0, width, height);
      for (const point of history) {
        pen.fillStyle = point.peak >= .99 ? '#ff886d' : '#69e6bf';
        const size = Math.max(2, Math.sqrt(point.peak) * height);
        pen.fillRect(width - (now - point.now) * width / 5000 - 3, (height - size) / 2, 3, size);
      }
      byId('level').value = (peak ? Math.round(20 * Math.log10(peak)) : '−∞') + ' dBFS';
      frame = requestAnimationFrame(draw);
    }
    frame = requestAnimationFrame(draw);
  } catch {
    stop();
    byId('error').textContent = 'Microphone unavailable. Check your input and system permissions, or try again in the studio.';
  } finally {
    input.disabled = test.disabled = byId('open').disabled = false;
  }
}

test.onclick = () => stream ? stop() : check();
input.onchange = () => { if (stream) void check(); };
window.addEventListener('pagehide', stop);
byId('open').onclick = async () => {
  stop();
  statusText.textContent = 'Connecting…';
  try {
    await window.__TAURI_INTERNALS__.invoke('open_studio');
    setTimeout(() => { statusText.textContent = 'Still connecting. Check your network or retry.'; }, 10000);
  } catch {
    statusText.textContent = 'Could not open studio. Retry.';
  }
};
