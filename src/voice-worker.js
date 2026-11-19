'use strict';

// Runs in an Electron utility process (see startVoiceWorker in main.js). Turns a
// stretch of speech into a voice print, a speaker embedding from NVIDIA's
// TitaNet small model through sherpa-onnx. It runs apart from the main process so
// that native code that crashes or stalls can't take the app down with it.
//
// Messages in: { id, pcm } with pcm a 16 kHz mono Int16Array.
// Messages out: { type: 'ready' } once, then { id, embedding } or { id, error }.

const path = require('node:path');

const SAMPLE_RATE = 16000;
const [modelPath] = process.argv.slice(2);

function loadSherpa() {
  if (process.platform === 'win32') {
    // Windows 11 ships an older onnxruntime.dll in System32, and Windows picks it
    // over the copy sherpa-onnx brings. That version can't run the model and ends
    // the process. Loading sherpa-onnx's copy by full path first makes it the one
    // every later load gets.
    const sherpaDir = path.dirname(require.resolve('sherpa-onnx-node/package.json'));
    const nativeDir = path.dirname(
      require.resolve(`sherpa-onnx-win-${process.arch}/package.json`, { paths: [sherpaDir] }),
    );
    require('koffi').load(path.join(nativeDir, 'onnxruntime.dll'));
  }
  return require('sherpa-onnx-node');
}

let extractor = null;
try {
  const sherpa = loadSherpa();
  extractor = new sherpa.SpeakerEmbeddingExtractor({ model: modelPath, numThreads: 1, debug: 0 });
  process.parentPort.postMessage({ type: 'ready' });
} catch (err) {
  process.parentPort.postMessage({ type: 'error', message: err.message });
}

process.parentPort.on('message', ({ data }) => {
  const { id, pcm } = data || {};
  try {
    if (!extractor) throw new Error('The voice model is not loaded.');
    const samples = new Float32Array(pcm.length);
    for (let i = 0; i < pcm.length; i++) samples[i] = pcm[i] / 32768;
    const stream = extractor.createStream();
    stream.acceptWaveform({ sampleRate: SAMPLE_RATE, samples });
    stream.inputFinished();
    // false: Electron doesn't allow native code to hand JavaScript its own memory.
    const embedding = extractor.compute(stream, false);
    process.parentPort.postMessage({ id, embedding: Float32Array.from(embedding) });
  } catch (err) {
    process.parentPort.postMessage({ id, error: err.message });
  }
});
