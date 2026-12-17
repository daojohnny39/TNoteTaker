'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const {
  parsePwDumpSinks,
  parsePactlSinks,
  detectLinuxAudioBackend,
  buildLoopbackSpawnSpec,
  alignPcm16Chunk,
  createAudioLoopback,
} = require('../src/audio-loopback.js');

test('parsePwDumpSinks extracts unique Audio/Sink nodes and ignores sources and video', () => {
  const dump = JSON.stringify([
    { type: 'PipeWire:Interface:Link', id: 1 },
    {
      type: 'PipeWire:Interface:Node',
      id: 58,
      info: {
        props: {
          'media.class': 'Audio/Sink',
          'node.name': 'alsa_output.usb-fifine.analog-stereo',
          'node.description': 'fifine Microphone Analog Stereo',
        },
      },
    },
    {
      type: 'PipeWire:Interface:Node',
      id: 59,
      info: {
        props: {
          'media.class': 'Audio/Source',
          'node.name': 'alsa_input.usb-fifine.analog-stereo',
          'node.description': 'fifine Microphone Analog Stereo',
        },
      },
    },
    {
      type: 'PipeWire:Interface:Node',
      id: 58,
      info: {
        props: {
          'media.class': 'Audio/Sink',
          'node.name': 'alsa_output.usb-fifine.analog-stereo',
          'node.description': 'Duplicate',
        },
      },
    },
    {
      type: 'PipeWire:Interface:Node',
      id: 40,
      info: {
        props: {
          'media.class': 'Audio/Sink',
          'node.name': 'alsa_output.hdmi',
          'node.nick': 'HDMI Audio',
        },
      },
    },
  ]);

  assert.deepEqual(parsePwDumpSinks(dump), [
    { id: 'alsa_output.usb-fifine.analog-stereo', label: 'fifine Microphone Analog Stereo' },
    { id: 'alsa_output.hdmi', label: 'HDMI Audio' },
  ]);
  assert.deepEqual(parsePwDumpSinks('not-json'), []);
});

test('parsePactlSinks parses multi-block PulseAudio sink descriptions', () => {
  const text = [
    'Sink #0',
    '\tState: RUNNING',
    '\tName: alsa_output.pci-0000.analog-stereo',
    '\tDescription: Built-in Audio Analog Stereo',
    'Sink #1',
    '\tState: IDLE',
    '\tName: bluez_output.AA_BB.a2dp-sink',
    '\tDescription: Sony Headphones',
  ].join('\n');

  assert.deepEqual(parsePactlSinks(text), [
    { id: 'alsa_output.pci-0000.analog-stereo', label: 'Built-in Audio Analog Stereo' },
    { id: 'bluez_output.AA_BB.a2dp-sink', label: 'Sony Headphones' },
  ]);
});

test('detectLinuxAudioBackend prefers PipeWire, then PulseAudio, then display fallback', () => {
  assert.equal(detectLinuxAudioBackend((c) => c === 'pw-record' || c === 'pw-dump'), 'pipewire');
  assert.equal(detectLinuxAudioBackend((c) => c === 'parec' || c === 'pactl'), 'pulseaudio');
  assert.equal(detectLinuxAudioBackend(() => false), 'display');
});

test('buildLoopbackSpawnSpec produces monitor capture args for PipeWire and PulseAudio', () => {
  const pwDefault = buildLoopbackSpawnSpec('pipewire');
  assert.equal(pwDefault.command, 'pw-record');
  assert.ok(pwDefault.args.includes('--raw'));
  assert.ok(pwDefault.args.includes('{ stream.capture.sink=true }'));
  assert.ok(!pwDefault.args.includes('--target'));

  const pwTarget = buildLoopbackSpawnSpec('pipewire', { deviceId: 'sink.headphones' });
  assert.ok(pwTarget.args.includes('--target'));
  assert.ok(pwTarget.args.includes('sink.headphones'));

  const paDefault = buildLoopbackSpawnSpec('pulseaudio', { defaultSink: 'alsa.out' });
  assert.equal(paDefault.command, 'parec');
  assert.ok(paDefault.args.includes('alsa.out.monitor'));
});

test('alignPcm16Chunk carries odd trailing bytes across chunk boundaries', () => {
  const first = alignPcm16Chunk(Buffer.from([0x01, 0x02, 0x03]), null);
  assert.deepEqual([...first.pcm], [0x01, 0x02]);
  assert.deepEqual([...first.leftover], [0x03]);

  const second = alignPcm16Chunk(Buffer.from([0x04, 0x05, 0x06]), first.leftover);
  assert.deepEqual([...second.pcm], [0x03, 0x04, 0x05, 0x06]);
  assert.equal(second.leftover, null);
});

test('createAudioLoopback streams aligned PCM, stops cleanly, and uses display mode off Linux', async () => {
  const chunks = [];
  const errors = [];
  let spawnedSpec = null;
  let fakeChild = null;

  const linuxCtl = createAudioLoopback({
    platform: 'linux',
    hasCommand: (c) => c === 'pw-record' || c === 'pw-dump',
    execFile: (_cmd, _args, _opts, cb) => cb(null, JSON.stringify([
      {
        type: 'PipeWire:Interface:Node',
        id: 10,
        info: { props: { 'media.class': 'Audio/Sink', 'node.name': 'headphones', 'node.description': 'Headphones' } },
      },
    ])),
    spawn: (command, args) => {
      spawnedSpec = { command, args };
      fakeChild = new EventEmitter();
      fakeChild.stdout = new EventEmitter();
      fakeChild.stderr = new EventEmitter();
      fakeChild.killed = false;
      fakeChild.kill = (sig) => {
        fakeChild.killed = sig || true;
      };
      return fakeChild;
    },
    onData: (pcm) => chunks.push(Buffer.from(pcm)),
    onError: (msg) => errors.push(msg),
  });

  const listed = await linuxCtl.listOutputs();
  assert.equal(listed.perDevice, true);
  assert.deepEqual(listed.outputs, [{ id: 'headphones', label: 'Headphones' }]);

  const started = await linuxCtl.start('headphones');
  assert.deepEqual(started, { ok: true, mode: 'pipewire' });
  assert.equal(spawnedSpec.command, 'pw-record');
  assert.ok(spawnedSpec.args.includes('headphones'));

  fakeChild.stdout.emit('data', Buffer.from([0x10, 0x20, 0x30]));
  fakeChild.stdout.emit('data', Buffer.from([0x40]));
  assert.deepEqual(chunks.map((b) => [...b]), [[0x10, 0x20], [0x30, 0x40]]);

  fakeChild.stderr.emit('data', Buffer.from('target gone'));
  fakeChild.emit('close', 1);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /target gone/);

  linuxCtl.stop();

  const winCtl = createAudioLoopback({ platform: 'win32' });
  assert.equal((await winCtl.listOutputs()).perDevice, false);
  assert.deepEqual(await winCtl.start(''), { ok: true, mode: 'display' });
});
