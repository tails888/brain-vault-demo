import { spawn } from 'node:child_process';

/**
 * Writes down what is said in a voice note or video, in a process of its own (server/speech.js starts it),
 * so the memory the speech model takes is given back when the work is done, and a crash here cannot take
 * the vault down with it. The model is Whisper (small, or base where memory is short), run on the CPU
 * with ONNX and downloaded once into system/models. ffmpeg turns any recording into plain 16 kHz sound,
 * which is listened to in pieces of up to 30 seconds, each ending at a pause.
 */

const MODEL = process.env.SPEECH_MODEL || 'onnx-community/whisper-small';
const RATE = 16000;
const QUIET = 0.004; // below this loudness a stretch counts as silence (Whisper invents words in silence)

let loading = null;

function load(threads) {
  loading ||= (async () => {
    const T = await import('@huggingface/transformers');
    T.env.cacheDir = process.env.SPEECH_MODELS;
    T.env.allowLocalModels = false;
    const options = {
      dtype: { encoder_model: 'q8', decoder_model_merged: 'q8' },
      session_options: { intraOpNumThreads: threads, interOpNumThreads: 1, enableCpuMemArena: false, enableMemPattern: false },
    };
    const [processor, tokenizer, model] = await Promise.all([
      T.AutoProcessor.from_pretrained(MODEL),
      T.AutoTokenizer.from_pretrained(MODEL),
      T.WhisperForConditionalGeneration.from_pretrained(MODEL, options),
    ]);
    const asr = new T.AutomaticSpeechRecognitionPipeline({ task: 'automatic-speech-recognition', model, tokenizer, processor });
    return { T, processor, model, asr };
  })().catch((err) => {
    loading = null; // try again next time (the download may have failed)
    throw err;
  });
  return loading;
}

const loudness = (samples) => {
  if (!samples.length) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i += 4) sum += samples[i] * samples[i];
  return Math.sqrt(sum / Math.ceil(samples.length / 4));
};

/**
 * Which language a piece is in. Whisper scores every language it knows; the person's main language
 * (from Settings) is used unless the recording is clearly in another one, because Whisper small
 * easily takes Latvian for Lithuanian, while forcing the wrong language gives nonsense.
 */
async function chooseLanguage({ T, processor, model }, samples, main) {
  const { input_features } = await processor(samples.subarray(0, RATE * 30));
  const start = model.generation_config.decoder_start_token_id;
  const out = await model({ input_features, decoder_input_ids: new T.Tensor('int64', BigInt64Array.from([BigInt(start)]), [1, 1]) });
  const size = out.logits.dims.at(-1);
  const logits = out.logits.data;
  const base = logits.length - size;
  const scores = Object.entries(model.generation_config.lang_to_id || {}).map(([token, id]) => ({
    code: token.replace(/^<\|/, '').replace(/\|>$/, ''),
    logit: logits[base + id],
  }));
  if (!scores.length) return main || 'en';
  const top = Math.max(...scores.map((x) => x.logit));
  const sum = scores.reduce((total, x) => total + Math.exp(x.logit - top), 0);
  scores.sort((a, b) => b.logit - a.logit);
  const chance = (code) => {
    const found = scores.find((x) => x.code === code);
    return found ? Math.exp(found.logit - top) / sum : 0;
  };
  if (main && chance(main) >= 0.08) return main;
  return scores[0].code;
}

/** Whisper sometimes gets stuck saying the same words over and over (mostly on noise): keep them once. */
function dropRepeats(text) {
  const words = text.split(/\s+/).filter(Boolean);
  const key = (word) => word.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  const same = (a, b, n) => {
    for (let k = 0; k < n; k += 1) if (key(words[a + k]) !== key(words[b + k])) return false;
    return true;
  };
  const out = [];
  let i = 0;
  while (i < words.length) {
    let jumped = false;
    for (let n = 1; n <= 8 && !jumped; n += 1) {
      let times = 1;
      while (i + (times + 1) * n <= words.length && same(i, i + times * n, n)) times += 1;
      if (times >= 4) {
        out.push(...words.slice(i, i + n));
        i += times * n;
        jumped = true;
      }
    }
    if (!jumped) {
      out.push(words[i]);
      i += 1;
    }
  }
  return out.join(' ');
}

const clock = (seconds) => {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rest = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${rest}` : `${m}:${rest}`;
};

/** Short recordings read as one paragraph; long ones get a time mark every minute or so. */
function layout(segments, seconds) {
  const clean = segments.map((s) => ({ ...s, text: s.text.replace(/\s+/g, ' ').trim() })).filter((s) => s.text);
  if (!clean.length) return '';
  if (seconds <= 90) return clean.map((s) => s.text).join(' ');
  const paragraphs = [];
  for (const seg of clean) {
    const last = paragraphs.at(-1);
    if (last && seg.start - last.start < 60) last.text += ` ${seg.text}`;
    else paragraphs.push({ start: seg.start, text: seg.text });
  }
  return paragraphs.map((p) => `[${clock(p.start)}] ${p.text}`).join('\n\n');
}

const WINDOW = 30 * RATE; // Whisper hears 30 seconds at a time
const EARLIEST_CUT = 18 * RATE;
const FRAME = RATE / 10; // 100 ms

const frameLoudness = (samples, at) => loudness(samples.subarray(at, at + FRAME));

/** Where to end a piece: the quietest 100 ms between 18 and 30 seconds in, so words are not cut in half. */
function cutPoint(samples) {
  let best = WINDOW;
  let quietest = Infinity;
  for (let at = EARLIEST_CUT; at + FRAME <= WINDOW; at += FRAME / 2) {
    const level = frameLoudness(samples, at);
    if (level < quietest) {
      quietest = level;
      best = at + FRAME / 2;
    }
  }
  return best;
}

/** At least a third of a second of sound above the silence line: worth listening to. */
function hasSound(samples) {
  let loud = 0;
  for (let at = 0; at + FRAME <= samples.length; at += FRAME) {
    if (frameLoudness(samples, at) >= QUIET * 2 && ++loud >= 3) return true;
  }
  return false;
}

async function transcribe({ file, ffmpeg, language, maxSeconds, threads }, progress) {
  const engine = await load(threads);
  progress({ stage: 'listening' });
  const args = ['-nostdin', '-loglevel', 'error', '-i', file, '-vn', '-sn', '-dn', '-ac', '1', '-ar', String(RATE), '-t', String(maxSeconds), '-f', 'f32le', 'pipe:1'];
  const ff = spawn(ffmpeg, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let errors = '';
  ff.stderr.on('data', (chunk) => {
    if (errors.length < 4000) errors += chunk;
  });
  const exited = new Promise((resolve) => ff.on('close', (code) => resolve(code)));
  ff.on('error', (err) => {
    errors += err.message;
  });

  let raw = Buffer.alloc(0); // sound not yet listened to, 4 bytes a sample
  let offset = 0; // seconds listened to so far
  const main = language && language !== 'auto' ? language : null;
  let lang = null; // chosen from the first piece with sound in it
  const segments = [];

  // The recording goes in pieces of up to 30 seconds, each cut at a pause and written down on its own.
  const listen = async (piece) => {
    if (hasSound(piece)) {
      lang ||= await chooseLanguage(engine, piece, main);
      // 30 seconds of fast speech is about 150 tokens; a stuck model is stopped well before the default 448.
      const out = await engine.asr(piece, { language: lang, task: 'transcribe', max_new_tokens: 224 });
      segments.push({ start: offset, text: dropRepeats(String(out?.text || '')) });
    }
    offset += piece.length / RATE;
    progress({ stage: 'listening', seconds: Math.round(offset) });
  };
  const floats = (count) => {
    const out = new Float32Array(count);
    Buffer.from(out.buffer).set(raw.subarray(0, count * 4));
    return out;
  };
  const nextPiece = async (last) => {
    const available = Math.floor(raw.length / 4);
    const peek = floats(Math.min(available, WINDOW + FRAME));
    const cut = peek.length > WINDOW ? cutPoint(peek) : last ? peek.length : 0;
    if (!cut) return false;
    raw = raw.subarray(cut * 4);
    await listen(peek.subarray(0, cut));
    return true;
  };

  for await (const chunk of ff.stdout) {
    raw = raw.length ? Buffer.concat([raw, chunk]) : chunk;
    while (raw.length >= (WINDOW + FRAME) * 4) await nextPiece(false);
  }
  const code = await exited;
  while (raw.length >= 4 * RATE * 0.3 && (await nextPiece(true)));
  if (raw.length >= 4) offset += Math.floor(raw.length / 4) / RATE;

  if (code !== 0 && offset === 0) {
    if (/does not contain any stream|matches no streams|no audio|Invalid data found|could not find codec/i.test(errors)) return { text: '', language: lang, seconds: 0 };
    throw new Error(`ffmpeg could not read the recording: ${errors.trim().split('\n').pop() || `exit ${code}`}`);
  }
  let text = layout(segments, offset);
  if (text && offset >= maxSeconds - 1) text += `\n\n[… only the first ${Math.round(maxSeconds / 60)} minutes were written down]`;
  return { text, language: lang, seconds: Math.round(offset) };
}

process.on('message', async (job) => {
  if (job?.type === 'exit') process.exit(0);
  if (job?.type !== 'transcribe') return;
  try {
    const result = await transcribe(job, (info) => process.send({ id: job.id, type: 'progress', ...info }));
    process.send({ id: job.id, type: 'done', ...result });
  } catch (err) {
    process.send({ id: job.id, type: 'error', message: String(err?.message || err) });
  }
});

process.on('disconnect', () => process.exit(0));
process.send?.({ type: 'up' });
